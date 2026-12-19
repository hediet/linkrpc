import {
    ChannelConnector, type ChannelResult, directoryInterface, ErrorCode, type IRequestHandler, type JsonValue,
    LinkRpcConnection, parseMethodName, RpcError, SigningSender,
} from '@hediet/linkrpc';
import {
    createAutoNegotiatingCapProvider, hubGrantedServiceIdInterface, hubServiceIdRegistryInterface,
    intersectServiceIdScopes, isServiceIdUnder,
} from '@hediet/linkrpc/hub/common';
import { nodeInterface } from '@hediet/linkrpc/inspection';
import { type HubChannel, openHubChannel, parseEndpointUri } from '@hediet/linkrpc/node';
import { decodeConsoleData } from '@hediet/linkrpc-infra/console';
import { safeParse } from 'zod/v4/core';
import { connectToHubManagement, type DaemonStatus, type EndpointAddress, type HubManagementConnection, type ServiceStatus } from './client';
import { parseDaemonConfigText } from './config';
import { LogBuffer } from './logBuffer';
import type { HubHome } from './paths';

export function shareablePrefix(status: DaemonStatus, service: ServiceStatus): string | undefined {
    return status.hub.requiresSignedCapabilities && service.source === 'config'
        && (service.endpointKind === 'socket' || service.endpointKind === 'ws')
        && status.hub.serviceId !== service.serviceId ? status.hub.serviceId : undefined;
}

/** `hub share` runs as an ordinary timed process. Only its participant socket relays calls. */
export async function shareHub(name: string, home?: HubHome): Promise<void> {
    if (!process.env.LINKRPC_ENDPOINT) throw new Error('Run hub share with services run --ttl <duration>');
    const control = await connectToHubManagement(home);
    const controller = new AbortController();
    let local: HubChannel | undefined;
    try {
        const [status, document] = await Promise.all([control.management.getStatus({}), control.management.getConfig({})]);
        if (document.revision !== status.config.revision) throw new Error('The Hub configuration has not been applied');
        const service = status.services.find(s => s.source === 'config' && s.name === name);
        const prefix = service && shareablePrefix(status, service);
        const uri = parseDaemonConfigText(document.text).services[name]?.endpoint;
        if (!service || !prefix || !uri) throw new Error('Sharing requires a configured Hub connection with signature and capability checks');
        if (service.state !== 'running') throw new Error(`'${name}' is not connected`);
        const endpoint = parseEndpointUri(uri);
        if (endpoint.kind !== 'socket' && endpoint.kind !== 'ws') throw new Error('Expected a socket or WebSocket');

        local = await openHubChannel();
        const facts = new LinkRpcConnection(local.sender).get(hubGrantedServiceIdInterface);
        const { grantedServiceIdNamespace } = await facts.get({});
        const self = status.services.find(s => s.managed && s.serviceId === grantedServiceIdNamespace)?.managed;
        if (!self?.instanceId || self.persistent || !self.expiresAtMs || (await facts.getHubServiceId({})).hubServiceId !== prefix) {
            throw new Error('Run hub share as a temporary local service with services run --ttl <duration>');
        }
        let deadline = self.expiresAtMs;
        const live = () => {
            // After sleep, a queued call can arrive before the supervisor's expiry timer fires.
            if (Date.now() >= deadline) controller.abort();
            return !controller.signal.aborted;
        };
        const watch = control.management.watchStatus({}, { onMessage: update => {
            const worker = update.services.find(s => s.managed?.instanceId === self.instanceId);
            const uplink = update.services.find(s => s.source === 'config' && s.name === name);
            if (!worker?.managed?.expiresAtMs || !worker.enabled || worker.state === 'stopping' || worker.managed.persistent
                || !uplink?.enabled || uplink.serviceId !== service.serviceId || shareablePrefix(update, uplink) !== prefix
                || uplink.state === 'stopped' || uplink.state === 'failed') {
                controller.abort();
            } else {
                deadline = worker.managed.expiresAtMs;
            }
        } });
        const connector = ChannelConnector.expBackoff(async () => {
            if (!live()) throw controller.signal.reason;
            try {
                return await openHubChannel({
                    endpoint: endpoint.kind === 'ws' ? endpoint.url : endpoint.path,
                    token: endpoint.token ?? '',
                    deferRequests: true,
                });
            } catch (error) {
                if (live()) console.error(`Sharing connection failed, retrying: ${error}`);
                throw error;
            }
        });
        console.log('pending');
        const relay = connector.keepConnected(async ({ channel: remote }) => {
            if (!live()) return;
            const participant = local ??= await openHubChannel();
            remote.onClose(() => {
                local = undefined;
                participant.close();
                if (live()) console.log('pending');
            });
            participant.onClose(() => { if (local === participant) controller.abort(); });
            const { hubServiceId } = await new LinkRpcConnection(remote.sender).get(hubGrantedServiceIdInterface).getHubServiceId({});
            if (hubServiceId !== service.serviceId) throw new Error(`Expected Hub '${service.serviceId}', got '${hubServiceId}'`);
            if (!live()) return;
            remote.setRequestHandler(sharingHandler(participant, prefix, live));
            remote.resumeRequests([`${nodeInterface.info.id}::getNodeId`]);
            await register(participant, remote, prefix, hubServiceId, live);
            if (!live()) return;
            remote.resumeRequests();
            console.log('active');
        }, { signal: controller.signal });
        await Promise.race([relay.done, watch]);
    } finally {
        controller.abort();
        local?.close();
        control.close();
    }
}

/** Replay and follow the worker's state lines. Process readiness alone doesn't imply approval. */
export async function watchSharing(
    endpoints: HubManagementConnection['endpoints'], address: EndpointAddress, onState: (state: 'pending' | 'active') => void,
): Promise<void> {
    const lines = new LogBuffer(1);
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    let failure: string | undefined;
    let state: 'pending' | 'active' = 'pending';
    let live = false;
    const { exit } = await endpoints.consoles.attach({ params: address, interactive: false }, {
        onMessage: event => {
            if (event.t === 'live') {
                live = true;
                onState(state);
            }
            if (event.t === 'started' || event.t === 'exit') {
                state = 'pending';
                onState(state);
            }
            if (event.t !== 'output' || event.stream === 'tty') return;
            const text = decoders[event.stream].decode(decodeConsoleData(event.data), { stream: true });
            for (const line of lines.append(event.stream, text)) {
                if (event.stream === 'stderr') failure = line;
                else if (line === 'pending' || line === 'active') {
                    state = line;
                    if (live) onState(state);
                }
            }
        },
    });
    if (exit?.code) throw new Error(failure ?? `Sharing process exited with code ${exit.code}`);
}

async function register(local: HubChannel, remote: HubChannel, prefix: string, hub: string, live: () => boolean): Promise<void> {
    // Negotiate locally, but send the signed claim directly on the export link.
    // Routing it through the local Hub would register the permanent import link.
    const { principal, channel } = await SigningSender.fromChannelWithManagedPrincipal(local);
    const negotiate = createAutoNegotiatingCapProvider({
        sender: channel.sender, principal,
        consumer: { name: 'LinkRPC Hub sharing', purpose: `Share ${prefix} with ${hub} temporarily` },
    });
    const sender = new SigningSender(remote.sender, {
        principal,
        capProvider: async request => {
            const grant = await negotiate(request);
            if (!live() || !grant.capabilities?.length) throw new Error('Sharing permission was not granted');
            return grant;
        },
    });
    await new LinkRpcConnection(sender).service(hub).get(hubServiceIdRegistryInterface).registerServiceId({ requestedPrefix: prefix });
}

/** Relay the caller's original envelope, never the worker's identity or its root services. */
function sharingHandler(local: HubChannel, prefix: string, live: () => boolean): IRequestHandler {
    const sharedTarget = (method: string) => {
        const target = parseMethodName(method);
        if (target?.kind === 'full' && isServiceIdUnder(target.serviceId, prefix)) return target;
        if (target?.kind === 'interface' && (target.interfaceId === directoryInterface.info.id || target.interfaceId === nodeInterface.info.id)) {
            return target;
        }
        return undefined;
    };
    return {
        handleNotification: call => {
            if (live() && sharedTarget(call.method)) {
                void local.sender.sendNotification(call.method, call.params).catch(error => console.error(`Sharing notification failed: ${error}`));
            }
        },
        handleRequest: async call => {
            const target = sharedTarget(call.method);
            if (!live() || !target) {
                return { error: { code: ErrorCode.methodNotFound, message: 'Outside the shared namespace' } };
            }
            const forwarded = local.sender.sendRequestWithStream(call.method, call.params, {
                onStreamMessage: message => { if (live()) void call.stream.send(message); },
            });
            call.stream.onMessage(message => { if (live()) void forwarded.send(message); });
            call.signal.addEventListener('abort', () => void forwarded.cancel(call.signal.reason?.message), { once: true });
            try {
                const result = await forwarded.result;
                if (!live()) return { error: { code: ErrorCode.peerDisconnected, message: 'Sharing ended' } };
                return target.interfaceId === directoryInterface.info.id && target.member === 'list'
                    ? scopedDirectory(result, prefix) : { result };
            } catch (error) {
                if (!(error instanceof RpcError)) throw error;
                return { error: { code: error.code, message: error.message, data: error.data } };
            }
        },
    };
}

function scopedDirectory(result: JsonValue, prefix: string): ChannelResult {
    const page = safeParse(directoryInterface.members.list.resultSchema, result);
    if (!page.success) return { error: { code: ErrorCode.internalError, message: 'Invalid directory response' } };
    const items = page.data.items.filter(item => isServiceIdUnder(item.serviceId, prefix)).map(item =>
        item.interfaceId !== directoryInterface.info.id ? item : {
            ...item,
            reachableServiceIds: intersectServiceIdScopes(
                item.reachableServiceIds ?? [{ prefix: item.serviceId }], [{ prefix }],
            ),
        });
    return { result: { ...page.data, items } };
}
