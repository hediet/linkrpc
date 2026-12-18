import {
    ChannelConnector, type ChannelResult, directoryInterface, ErrorCode, type IRequestHandler, type JsonValue,
    LinkRpcConnection, parseMethodName, RpcError, SigningSender, type SocketEndpoint, type WsEndpoint,
} from '@hediet/linkrpc';
import {
    createAutoNegotiatingCapProvider, hubGrantedServiceIdInterface, hubServiceIdRegistryInterface,
    intersectServiceIdScopes, isServiceIdUnder,
} from '@hediet/linkrpc/hub/common';
import { nodeInterface } from '@hediet/linkrpc/inspection';
import { type HubChannel, openHubChannel } from '@hediet/linkrpc/node';
import type { RunningHub } from '@hediet/linkrpc-hub';
import { safeParse } from 'zod/v4/core';
import type { ServiceStatus, SharingAction } from './managementInterface';

const HOUR_MS = 60 * 60_000;

interface Sharing {
    readonly controller: AbortController;
    expiresAtMs: number;
    state: 'connecting' | 'registering' | 'active';
}

/** The remote registration lives exactly as long as its own connection. */
export class UplinkSharing {
    private _sharing: Sharing | undefined;
    private _timer: ReturnType<typeof setTimeout> | undefined;
    private _error: string | undefined;

    constructor(
        private readonly _hub: RunningHub,
        private readonly _prefix: string,
        private readonly _remote: string,
        private readonly _endpoint: SocketEndpoint | WsEndpoint,
        private readonly _changed: () => void,
        private readonly _log: (text: string) => void,
    ) {}

    get status(): NonNullable<ServiceStatus['sharing']> {
        const sharing = this._current();
        return {
            prefix: this._prefix,
            state: !sharing ? 'off' : sharing.state === 'active' ? 'active' : 'pending',
            expiresAtMs: sharing?.expiresAtMs,
            error: this._error,
        };
    }

    get connected(): boolean {
        return this._sharing !== undefined && this._sharing.state !== 'connecting';
    }

    set(action: SharingAction): void {
        const current = this._current();
        if (action === 'stop') return this.stop();
        if (action === 'extend') {
            if (current?.state !== 'active') throw new Error('Sharing is not active');
            current.expiresAtMs += HOUR_MS;
        } else {
            if (current) throw new Error('Sharing already requested');
            this._error = undefined;
            const sharing: Sharing = { controller: new AbortController(), expiresAtMs: Date.now() + HOUR_MS, state: 'connecting' };
            this._sharing = sharing;
            void this._run(sharing).catch(error => {
                if (this._sharing !== sharing) return;
                this._error = error instanceof Error ? error.message : String(error);
                this._log(`Sharing failed: ${this._error}`);
                this.stop();
            });
        }
        this._scheduleExpiry();
        this._changed();
    }

    stop(): void {
        clearTimeout(this._timer);
        const sharing = this._sharing;
        this._sharing = undefined;
        sharing?.controller.abort();
        this._changed();
    }

    // Timers can run after queued network events when the machine wakes up.
    private _current(): Sharing | undefined {
        if (this._sharing && Date.now() >= this._sharing.expiresAtMs) this.stop();
        return this._sharing;
    }

    private _scheduleExpiry(): void {
        clearTimeout(this._timer);
        const sharing = this._current();
        if (sharing) {
            this._timer = setTimeout(() => this._scheduleExpiry(), Math.min(sharing.expiresAtMs - Date.now(), 0x7fffffff));
        }
    }

    private async _run(sharing: Sharing): Promise<void> {
        const { signal } = sharing.controller;
        const live = () => this._current() === sharing;
        const socket = await this._hub.openParticipantSocket({
            provision: { managedIdentity: { slot: `uplink-sharing:${this._remote}:${this._prefix}` } },
        });
        try {
            const connector = ChannelConnector.expBackoff(async () => {
                if (!live()) throw signal.reason;
                try {
                    return await openHubChannel({
                        endpoint: this._endpoint.kind === 'ws' ? this._endpoint.url : this._endpoint.path,
                        token: this._endpoint.token ?? '',
                        deferRequests: true,
                    });
                } catch (error) {
                    if (live()) this._log(`Sharing connection failed, retrying: ${error}`);
                    throw error;
                }
            });
            await connector.keepConnected(async ({ channel: remote }) => {
                if (!live()) return;
                sharing.state = 'registering';
                this._changed();
                const local = await openHubChannel({ endpoint: socket.path, token: socket.token });
                remote.onClose(() => {
                    local.close();
                    sharing.state = 'connecting';
                    this._changed();
                });
                local.onClose(() => remote.close());
                const { hubServiceId } = await new LinkRpcConnection(remote.sender).get(hubGrantedServiceIdInterface).getHubServiceId({});
                if (hubServiceId !== this._remote) throw new Error(`Expected Hub '${this._remote}', got '${hubServiceId}'`);
                if (!live()) return;
                remote.setRequestHandler(sharingHandler(local, this._prefix, live, this._log));
                remote.resumeRequests([`${nodeInterface.info.id}::getNodeId`]);
                await this._register(local, remote, live);
                if (!live()) return;
                sharing.state = 'active';
                remote.resumeRequests();
                this._changed();
            }, { signal }).done;
        } finally {
            socket.dispose();
        }
    }

    private async _register(local: HubChannel, remote: HubChannel, live: () => boolean): Promise<void> {
        // Negotiate locally, but send the signed claim directly on the export link.
        // Routing it through the local Hub would register the permanent import link.
        const { principal, channel } = await SigningSender.fromChannelWithManagedPrincipal(local);
        const negotiate = createAutoNegotiatingCapProvider({
            sender: channel.sender, principal,
            consumer: { name: 'LinkRPC Hub daemon', purpose: `Share ${this._prefix} with ${this._remote} temporarily` },
        });
        const sender = new SigningSender(remote.sender, {
            principal,
            capProvider: async request => {
                const grant = await negotiate(request);
                if (!live() || !grant.capabilities?.length) throw new Error('Sharing permission was not granted');
                return grant;
            },
        });
        await new LinkRpcConnection(sender).service(this._remote).get(hubServiceIdRegistryInterface)
            .registerServiceId({ requestedPrefix: this._prefix });
    }
}

/** Relay the caller's original envelope, never the daemon's identity or its root services. */
function sharingHandler(local: HubChannel, prefix: string, live: () => boolean, log: (text: string) => void): IRequestHandler {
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
                void local.sender.sendNotification(call.method, call.params).catch(error => log(`Sharing notification failed: ${error}`));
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
