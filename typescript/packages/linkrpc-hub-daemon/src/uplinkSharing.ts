import { directoryInterface, ErrorCode, isRequest, isResponse, LinkRpcConnection, parseMethodName, type JsonRpcMessage, type RequestId } from '@hediet/linkrpc';
import { createManagedSigningChannel, intersectServiceIdScopes, isServiceIdUnder } from '@hediet/linkrpc/hub/common';
import { openHubChannel } from '@hediet/linkrpc/node';
import type { RunningHub } from '@hediet/linkrpc-hub';
import { hubServiceIdLeaseInterface } from '@hediet/linkrpc-hub/hub/server';
import { safeParse } from 'zod/v4/core';
import type { ServiceStatus, SharingAction } from './managementInterface';

const HOUR_MS = 60 * 60_000;

/** One user-selected deadline across successive connections to the same Hub. */
export class UplinkSharing {
    private _expiresAtMs: number | undefined;
    private _confirmedUntil: number | undefined;
    private _timer: ReturnType<typeof setTimeout> | undefined;
    private _attempt: AbortController | undefined;
    private _sendDeadline: (() => void) | undefined;
    private _error: string | undefined;
    private readonly _directoryQueries = new Set<RequestId>();

    constructor(
        private readonly _hub: RunningHub,
        private readonly _prefix: string,
        private readonly _remote: string,
        private readonly _changed: () => void,
        private readonly _log: (text: string) => void,
    ) {}

    get status(): NonNullable<ServiceStatus['sharing']> {
        return {
            prefix: this._prefix,
            state: this._expiresAtMs === undefined ? 'off' : this._confirmedUntil === this._expiresAtMs ? 'active' : 'pending',
            expiresAtMs: this._expiresAtMs,
            error: this._error,
        };
    }

    set(action: SharingAction): void {
        this._checkExpiry();
        switch (action) {
            case 'start':
                if (this._expiresAtMs !== undefined) throw new Error('Sharing already requested');
                this._error = undefined;
                this._expiresAtMs = Date.now() + HOUR_MS;
                this._scheduleExpiry();
                this.connect();
                break;
            case 'extend':
                if (this._expiresAtMs === undefined || this._confirmedUntil !== this._expiresAtMs || !this._sendDeadline) {
                    throw new Error('Sharing is not active');
                }
                this._expiresAtMs += HOUR_MS;
                this._scheduleExpiry();
                this._sendDeadline();
                break;
            case 'stop':
                this.stop();
                return;
        }
        this._changed();
    }

    connect(): void {
        this._checkExpiry();
        if (this._expiresAtMs === undefined || this._attempt) return;
        const attempt = new AbortController();
        this._attempt = attempt;
        void this._hold(attempt.signal).then(() => {
            if (attempt.signal.aborted) return;
            this._checkExpiry();
            if (!attempt.signal.aborted) this._fail(new Error('The remote Hub ended sharing'));
        }, error => {
            if (!attempt.signal.aborted) this._fail(error);
        });
    }

    disconnect(): void {
        this._endAttempt();
        this._directoryQueries.clear();
    }

    stop(): void {
        clearTimeout(this._timer);
        this._expiresAtMs = undefined;
        // A directory reply already in flight still needs scoping until the physical link closes.
        this._endAttempt();
        this._changed();
    }

    private _endAttempt(): void {
        this._attempt?.abort();
        this._attempt = undefined;
        this._confirmedUntil = undefined;
        this._sendDeadline = undefined;
    }

    private _fail(error: unknown): void {
        this._error = error instanceof Error ? error.message : String(error);
        this._log(`Sharing failed: ${this._error}`);
        this.stop();
    }

    private _checkExpiry(): void {
        if (this._expiresAtMs !== undefined && Date.now() >= this._expiresAtMs) this.stop();
    }

    private _scheduleExpiry(): void {
        clearTimeout(this._timer);
        this._checkExpiry();
        if (this._expiresAtMs !== undefined) {
            this._timer = setTimeout(() => this._scheduleExpiry(), Math.min(this._expiresAtMs - Date.now(), 0x7fffffff));
        }
    }

    private async _hold(signal: AbortSignal): Promise<void> {
        // This identity is private to the daemon, not the identity provisioned to the peer.
        // Its signed call leaves via the ordinary route, on the existing uplink.
        const socket = await this._hub.openParticipantSocket({
            provision: { managedIdentity: { slot: `uplink-sharing:${this._remote}` } },
        });
        try {
            signal.throwIfAborted();
            const channel = await openHubChannel({ endpoint: socket.path, token: socket.token });
            const close = () => channel.close();
            try {
                signal.throwIfAborted();
                signal.addEventListener('abort', close, { once: true });
                const signed = await createManagedSigningChannel(channel, {
                    autoNegotiateCaps: true,
                    consumer: { name: 'LinkRPC Hub daemon', purpose: `Share ${this._prefix} with ${this._remote} temporarily` },
                });
                signal.throwIfAborted();
                const connection = new LinkRpcConnection(signed.channel);
                const sendDeadline = () => {
                    this._checkExpiry();
                    if (signal.aborted || this._expiresAtMs === undefined) return;
                    void call.send({ expiresAtMs: this._expiresAtMs }).catch(error => {
                        if (!signal.aborted) this._fail(error);
                    });
                };
                const call = connection.service(this._remote).get(hubServiceIdLeaseInterface).hold(
                    { requestedPrefix: this._prefix },
                    { onMessage: ({ expiresAtMs }) => {
                        if (signal.aborted) return;
                        if (expiresAtMs === undefined) {
                            this._sendDeadline = sendDeadline;
                            sendDeadline();
                        } else if (expiresAtMs === this._expiresAtMs) {
                            this._confirmedUntil = expiresAtMs;
                            this._changed();
                        } else {
                            this._fail(new Error('The remote Hub acknowledged a different sharing deadline'));
                        }
                    } },
                );
                await call;
            } finally {
                signal.removeEventListener('abort', close);
                close();
            }
        } finally {
            socket.dispose();
        }
    }

    /** Keep peer referrals out of both the connection root and addressed directory pages. */
    observeIncoming(message: JsonRpcMessage): void {
        this._checkExpiry();
        if (!this._sendDeadline || !isRequest(message)) return;
        const method = parseMethodName(message.method);
        if (method && method.kind !== 'bare' && method.interfaceId === directoryInterface.info.id && method.member === 'list') {
            this._directoryQueries.add(message.id);
        }
    }

    outgoing(message: JsonRpcMessage): JsonRpcMessage {
        if (!isResponse(message) || message.id === null || !this._directoryQueries.delete(message.id) || !('result' in message)) return message;
        this._checkExpiry();
        if (!this._sendDeadline) {
            return { jsonrpc: '2.0', id: message.id, error: { code: ErrorCode.peerDisconnected, message: 'Service sharing ended' } };
        }
        const page = safeParse(directoryInterface.members.list.resultSchema, message.result);
        if (!page.success) {
            return { jsonrpc: '2.0', id: message.id, error: { code: ErrorCode.internalError, message: 'Invalid directory response' } };
        }
        const items = page.data.items
            .filter(item => item.serviceId === '' || isServiceIdUnder(item.serviceId, this._prefix))
            .map(item => item.interfaceId !== directoryInterface.info.id ? item : {
                ...item,
                reachableServiceIds: intersectServiceIdScopes(
                    item.reachableServiceIds ?? [{ prefix: item.serviceId }], [{ prefix: this._prefix }],
                ),
            });
        return { ...message, result: { ...page.data, items } };
    }
}
