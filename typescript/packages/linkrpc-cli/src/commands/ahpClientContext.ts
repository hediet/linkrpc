import type { JsonValue } from '@hediet/linkrpc';
import type { JsonRpcTransport } from '@hediet/linkrpc-infra/json-rpc';

type Fields = { [key: string]: JsonValue | undefined };

/** One policy per WebSocket. AHP can also be exposed under an arbitrary service alias. */
export function restrictAhpClientContext(remote: JsonRpcTransport, serviceId: string): JsonRpcTransport {
    let ahp = serviceId.split('/').some(segment => segment === 'ahp' || segment.startsWith('ahp.'));
    const listeners = new Set<(frame: JsonValue) => void>();
    return {
        get closed() { return remote.closed; },
        close: reason => remote.close(reason),
        onClose: listener => remote.onClose(listener),
        onMessage(listener) {
            listeners.add(listener);
            const subscription = remote.onMessage(frame => {
                if (!ahp) return listener(frame);
                // Never ask the client to serve local resources or handle a reverse RPC.
                const allowed = filterFrame(frame, item => {
                    if (!object(item) || typeof item.method !== 'string') return item;
                    if (hasId(item)) {
                        void remote.send(denied(item.id)).catch(() => remote.close('AHP response failed'));
                        return undefined;
                    }
                    return item.method === 'auth/required' ? undefined : item;
                });
                if (allowed !== undefined) listener(allowed);
            });
            return { dispose() { listeners.delete(listener); subscription.dispose(); } };
        },
        async send(frame) {
            ahp ||= Array.isArray(frame) ? frame.some(isHandshake) : isHandshake(frame);
            if (!ahp) return remote.send(frame);
            const allowed = filterFrame(frame, item => {
                if (!object(item) || typeof item.method !== 'string') return undefined;
                const params = projectParams(item.method, object(item.params) ? item.params : {});
                if (!params) {
                    if (hasId(item)) for (const listener of listeners) listener(denied(item.id));
                    return undefined;
                }
                const message = pick(item, 'jsonrpc', 'id', 'method');
                if (item.params !== undefined) message.params = params;
                return message;
            });
            if (allowed !== undefined) await remote.send(allowed);
        },
    };
}

function isHandshake(frame: JsonValue): boolean {
    return object(frame) && (frame.method === 'initialize' || frame.method === 'reconnect')
        && object(frame.params) && (frame.params.channel === 'ahp-root://'
            || (typeof frame.params.clientId === 'string' && (Array.isArray(frame.params.protocolVersions)
                || typeof frame.params.lastSeenServerSeq === 'number')));
}

function filterFrame(frame: JsonValue, project: (item: JsonValue) => JsonValue | undefined): JsonValue | undefined {
    if (!Array.isArray(frame)) return project(frame);
    const items = frame.map(project).filter(item => item !== undefined);
    return items.length ? items : undefined;
}

function hasId(item: Fields): item is Fields & { id: string | number } {
    return typeof item.id === 'string' || typeof item.id === 'number';
}

function denied(id: string | number): JsonValue {
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Disabled by AHP client context policy' } };
}

// Project known protocol fields rather than trying to recognize every kind of credential or extension.
// Request ordinary snapshots, not byte-counted windows: filtering changes frame lengths.
function projectParams(method: string, params: Fields): Fields | undefined {
    switch (method) {
        case 'initialize': return pick(params, 'channel', 'protocolVersions', 'clientId', 'initialSubscriptions');
        case 'reconnect': return pick(params, 'channel', 'clientId', 'lastSeenServerSeq', 'subscriptions');
        case 'ping':
        case 'unsubscribe':
        case 'disposeChat':
        case 'disposeSession': return pick(params, 'channel');
        case 'subscribe': return { ...pick(params, 'channel'), view: pick(params.view, 'turns') };
        case 'listSessions':
        case 'fetchTurns': return pick(params, 'channel', 'cursor', 'limit');
        case 'createSession': return pick(params, 'channel', 'provider', 'workingDirectories', 'workingDirectory', 'progressToken');
        case 'createChat': return {
            ...pick(params, 'channel', 'chat', 'workingDirectories', 'title', 'provider'),
            initialMessage: message(params.initialMessage),
            source: pick(params.source, 'kind', 'chat', 'turnId'),
        };
        case 'moveChat': return { ...pick(params, 'channel'), destination: pick(params.destination, 'kind', 'session', 'after') };
        case 'resolveSessionConfig': return pick(params, 'channel', 'provider', 'workingDirectory');
        case 'dispatchAction': {
            const action = object(params.action) && projectAction(params.action);
            return action ? { ...pick(params, 'channel', 'clientSeq'), action } : undefined;
        }
        default: return undefined;
    }
}

function projectAction(action: Fields): Fields | undefined {
    switch (action.type) {
        case 'chat/turnStarted':
        case 'chat/pendingMessageSet': return {
            ...pick(action, 'type', 'turnId', 'startedAt', 'queuedMessageId', 'kind', 'id'),
            message: message(action.message),
        };
        case 'chat/pendingMessageRemoved': return pick(action, 'type', 'kind', 'id');
        case 'chat/queuedMessagesReordered': return pick(action, 'type', 'order');
        case 'chat/turnCancelled':
        case 'chat/turnResume':
        case 'chat/truncated': return pick(action, 'type', 'turnId', 'duration');
        case 'chat/toolCallConfirmed':
        case 'chat/toolCallResultConfirmed': return {
            ...pick(action, 'type', 'turnId', 'toolCallId', 'approved', 'confirmed', 'reason', 'editedToolInput', 'selectedOptionId'),
            userSuggestion: message(action.userSuggestion),
        };
        case 'chat/inputCompleted': return {
            ...pick(action, 'type', 'requestId', 'response'),
            answers: object(action.answers)
                ? Object.fromEntries(Object.entries(action.answers).map(([key, answer]) => [key, projectAnswer(answer)]))
                : undefined,
        };
        case 'session/titleChanged': return pick(action, 'type', 'title');
        case 'chat/isReadChanged':
        case 'session/isReadChanged': return pick(action, 'type', 'isRead');
        case 'chat/isArchivedChanged':
        case 'session/isArchivedChanged': return pick(action, 'type', 'isArchived');
        case 'chat/workingDirectorySet':
        case 'chat/workingDirectoryRemoved':
        case 'session/workingDirectorySet':
        case 'session/workingDirectoryRemoved':
        case 'session/workingDirectoryReplaced': return pick(action, 'type', 'directory', 'replacement');
        default: return undefined;
    }
}

function projectAnswer(answer: JsonValue | undefined): Fields | undefined {
    if (!object(answer)) return undefined;
    return { ...pick(answer, 'state', 'freeformValues'), value: pick(answer.value, 'kind', 'value', 'freeformValues') };
}

function message(value: JsonValue | undefined): Fields | undefined {
    if (!object(value)) return undefined;
    return { ...pick(value, 'text'), origin: pick(value.origin, 'kind'), model: pick(value.model, 'id') };
}

function object(value: JsonValue | undefined): value is Fields {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pick(value: Fields, ...keys: string[]): Fields;
function pick(value: JsonValue | undefined, ...keys: string[]): Fields | undefined;
function pick(value: JsonValue | undefined, ...keys: string[]): Fields | undefined {
    if (!object(value)) return undefined;
    const result: Fields = {};
    for (const key of keys) {
        const field = value[key];
        if (field !== undefined && !object(field) && (!Array.isArray(field) || field.every(item => typeof item === 'string'))) {
            result[key] = field;
        }
    }
    return result;
}
