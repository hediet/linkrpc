import {
    type ChannelTransport,
    defineInterface,
    ErrorCode,
    type LinkRpcConnection,
    type IMessageTransport,
    isRequest,
    requestType,
    type RequestId,
    RpcError,
} from '@hediet/linkrpc';
import { hubServiceIdRegistryInterface } from '@hediet/linkrpc/hub/common';
import { int, object, optional, string } from 'zod/mini';
import { validatePrefix } from './routing/forwardingTable';
import type { Hub, PrefixLease } from './routing/routingHub';

/** Separate from permanent registration so neither its hash nor its grants change. */
export const hubServiceIdLeaseInterface = defineInterface(
    {
        id: 'hubServiceIdLease',
        description: 'Hold a service prefix on the calling link until cancellation, disconnect or expiry.',
    },
    {
        hold: requestType(object({ requestedPrefix: string() }), object({})).withStream({
            client: object({ expiresAtMs: int() }),
            // The first, empty message invites the deadline after authorization.
            // Subsequent messages acknowledge the actual installed deadline.
            server: object({ expiresAtMs: optional(int()) }),
        }),
    },
);

/**
 * Out-of-band, per-call context produced by {@link withRequestIdContext}. A
 * typed handler only ever sees the zod-stripped params (the `$hubrpc` envelope
 * and the wire id are gone), so the originating request's wire id is smuggled
 * alongside the message via the channel's `context` slot — never over a wire.
 *
 * The register handler uses it to resolve the link a forwarded claim arrived on
 * via {@link Hub.getSourceTransport}.
 */
export interface RegisterCallContext {
    /**
     * The hub-rewritten wire id of the inbound request, or `undefined` for
     * responses / notifications. Keyed lookups into
     * {@link Hub.getSourceTransport} use exactly this id.
     */
    readonly requestId: RequestId | undefined;
}

/**
 * Annotate an inbound transport so every request carries its wire id in a
 * {@link RegisterCallContext}. Synchronous and signature-agnostic: it neither
 * verifies signatures nor checks capabilities (that has already happened on the
 * forwarded path — see {@link registerHubServiceIdRegistry}). It exists only so
 * a hub-hosted handler can recover the request id the typed channel would
 * otherwise strip.
 */
export function withRequestIdContext(
    link: IMessageTransport,
): ChannelTransport<RegisterCallContext> {
    return {
        send: (message) => link.send(message),
        setListener: (listener) => {
            if (listener === undefined) {
                link.setListener(undefined);
                return;
            }
            link.setListener((message) => {
                const requestId = isRequest(message) ? message.id : undefined;
                const contextual = { ...message, context: { requestId } };
                Object.defineProperty(contextual, 'context', { enumerable: false, writable: false });
                listener(contextual);
            });
        },
        dispose: () => link.dispose(),
    };
}

export interface HubRegisterOptions {
    /** The central hub whose forwarding-table claims are written. */
    readonly hub: Hub;
    /** ServiceId the register endpoint (and the rest of the hub services) is mounted under. */
    readonly hubServiceId: string;
}

/**
 * Install the hub's privileged **claim front door** — the typed
 * `hubServiceIdRegistry::registerServiceId` handler — onto the hub services
 * `connection` (mounted under `hubServiceId`).
 *
 * Unlike the per-overlay `registerHubServices` front door — which only lets a
 * participant claim *within its provenance-granted namespace* — this endpoint
 * is the path for claiming a prefix **outside** that namespace.
 *
 * The handler is a **pure side effect**. Authentication (signature) and
 * authorization (an admin-rooted capability that permits
 * `hub::hubServiceIdRegistry::registerServiceId` for the requested
 * `requestedPrefix`) are enforced *before* the call ever reaches here, by the
 * {@link import('./forwardedCallGate').withForwardedCallGate forwarded-call
 * gate} every untrusted participant sits behind. By the time the request lands,
 * it is already known to be authentic and authorized, so the handler only:
 *
 * 1. validates the prefix is well-formed;
 * 2. resolves the link the request was forwarded from via
 *    {@link Hub.getSourceTransport} (keyed by {@link RegisterCallContext.requestId});
 *    and
 * 3. binds the prefix to that link via {@link Hub.claimPrefix}.
 *
 * The source transport answers only *where* to route the prefix, never
 * *whether* the claim is allowed.
 */
export function registerHubServiceIdRegistry(
    connection: LinkRpcConnection<RegisterCallContext>,
    options: HubRegisterOptions,
): void {
    const { hub, hubServiceId } = options;

    const sourceForClaim = (prefix: string, ctx: RegisterCallContext): IMessageTransport => {
        const error = validatePrefix(prefix);
        if (error) throw new RpcError(error, ErrorCode.invalidParams);
        const origin = ctx.requestId !== undefined ? hub.getSourceTransport(ctx.requestId) : undefined;
        if (!origin) throw new RpcError('no source link for claim', ErrorCode.invalidRequest);
        return origin;
    };

    connection.register(hubServiceIdRegistryInterface, {
        registerServiceId: async ({ requestedPrefix }, ctx) => {
            const origin = sourceForClaim(requestedPrefix, ctx);
            try {
                hub.claimPrefix(origin, requestedPrefix);
            } catch (e) {
                throw new RpcError(
                    e instanceof Error ? e.message : String(e),
                    ErrorCode.invalidRequest,
                    { prefix: requestedPrefix },
                );
            }

            return {};
        },
    }, { serviceId: hubServiceId });

    connection.register(hubServiceIdLeaseInterface, {
        hold: async ({ requestedPrefix }, ctx, stream) => {
            const origin = sourceForClaim(requestedPrefix, ctx);
            stream.signal.throwIfAborted();
            let lease: PrefixLease | undefined;
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
                await new Promise<void>((resolve, reject) => {
                    timeout = setTimeout(() => reject(new RpcError('Missing lease deadline', ErrorCode.requestTimeout)), 10_000);
                    stream.signal.addEventListener('abort', () => resolve(), { once: true });
                    stream.onMessage(({ expiresAtMs }) => {
                        if (stream.signal.aborted) return;
                        try {
                            if (lease) {
                                lease.extend(expiresAtMs);
                            } else {
                                clearTimeout(timeout);
                                lease = hub.leasePrefix(origin, requestedPrefix, expiresAtMs);
                                void lease.closed.then(resolve);
                            }
                        } catch (error) {
                            reject(new RpcError(error instanceof Error ? error.message : String(error), ErrorCode.invalidRequest));
                            return;
                        }
                        void stream.send({ expiresAtMs }).catch(reject);
                    });
                    void stream.send({}).catch(reject);
                });
                return {};
            } finally {
                clearTimeout(timeout);
                lease?.dispose();
            }
        },
    }, { serviceId: hubServiceId });
}
