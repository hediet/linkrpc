import {
    capabilityFreshAt,
    jcsCanonicalize,
    type Permission,
    permissionMatchesTarget,
    type PrincipalWithStore,
    type SignedCapability,
} from '@hediet/linkrpc';

interface StreamApi {
    send(value: unknown): void;
    readonly signal: AbortSignal;
}

type Duration = 'once' | 'shortLived' | 'longLived' | 'persistent';

interface Consumer {
    readonly name: string;
    readonly principal: string;
    readonly origin?: string;
    readonly purpose?: string;
}

interface DiscoverRequest {
    readonly kind: 'discover';
    readonly consumer: Consumer;
    readonly interfaces: { id: string; hash?: string }[];
    readonly members: { interfaceId: string; member: { exact: string } }[];
    readonly reason?: string;
    readonly duration?: Duration;
    readonly acceptableRootIds?: string[];
}

interface DirectRequest {
    readonly kind: 'direct';
    readonly consumer: Consumer;
    readonly permissions: Permission[];
    readonly reason?: string;
    readonly duration?: Duration;
    readonly acceptableRootIds?: string[];
}

type ManifestRequest = DiscoverRequest | DirectRequest;

interface GrantedDiscover {
    readonly kind: 'discover';
    readonly serviceId: string;
    readonly satisfiedInterfaces: string[];
    readonly capabilities: SignedCapability[];
}

interface GrantedDirect {
    readonly kind: 'direct';
    readonly capabilities: SignedCapability[];
}

type GrantedEntry = GrantedDiscover | GrantedDirect;

type CurrentEntry =
    | { readonly status: 'granted'; readonly granted: GrantedEntry }
    | { readonly status: 'denied'; readonly reason?: string };

export type ResolvedSlots = Record<string, { serviceId: string; satisfiedInterfaces: readonly string[] }>;

interface PendingPatch {
    readonly op: 'set' | 'remove';
    readonly path: string;
    readonly value?: unknown;
}

interface Waiter {
    readonly ids: readonly string[];
    resolve(): void;
}

export class ManifestController {
    private readonly _consumer = { name: '', purpose: '', principal: '' };
    private _requested: Record<string, ManifestRequest> = {};
    private _granted: Record<string, GrantedEntry> = {};
    private _desiredRev = 0;
    private _currentRev = 0;
    private readonly _desiredWatchers = new Set<() => void>();
    private readonly _currentWatchers = new Set<() => void>();
    private _waiters: Waiter[] = [];

    constructor(private readonly _principal: PrincipalWithStore) {
        this._consumer.principal = _principal.identity.principal;
    }

    declareDiscover(
        consumer: { name: string; purpose: string },
        dependencies: Readonly<
            Record<
                string,
                {
                    interfaces: readonly { id: string; hash?: string }[];
                    members: readonly { interfaceId: string; member: string }[];
                    acceptableRootIds?: readonly string[];
                }
            >
        >,
        duration?: Duration,
    ): Promise<ResolvedSlots> {
        this._consumer.name = consumer.name;
        this._consumer.purpose = consumer.purpose;

        const entryConsumer: Consumer = {
            name: this._consumer.name,
            principal: this._consumer.principal,
            ...(this._consumer.purpose ? { purpose: this._consumer.purpose } : {}),
        };

        const ids: string[] = [];
        for (const [id, dep] of Object.entries(dependencies)) {
            this._requested[id] = {
                kind: 'discover',
                consumer: entryConsumer,
                interfaces: [...dep.interfaces],
                members: dep.members.map((m) => ({
                    interfaceId: m.interfaceId,
                    member: { exact: m.member },
                })),
                ...(duration !== undefined ? { duration } : {}),
                ...(dep.acceptableRootIds !== undefined ? { acceptableRootIds: [...dep.acceptableRootIds] } : {}),
            };
            ids.push(id);
        }
        this._desiredRev++;
        this._tick(this._desiredWatchers);
        return this._whenGranted(ids).then(() => this._buildSlots(ids));
    }

    async declareDirect(
        consumer: { name: string; purpose: string },
        id: string,
        permissions: readonly Permission[],
        duration?: Duration,
        acceptableRootIds?: readonly string[],
    ): Promise<void> {
        this._consumer.name = consumer.name;
        this._consumer.purpose = consumer.purpose;
        this._requested[id] = {
            kind: 'direct',
            consumer: {
                name: this._consumer.name,
                principal: this._consumer.principal,
                ...(this._consumer.purpose ? { purpose: this._consumer.purpose } : {}),
            },
            permissions: [...permissions],
            ...(duration !== undefined ? { duration } : {}),
            ...(acceptableRootIds !== undefined ? { acceptableRootIds: [...acceptableRootIds] } : {}),
        };
        this._desiredRev++;
        this._tick(this._desiredWatchers);
        await this._whenGranted([id]);
    }

    private _whenGranted(ids: readonly string[]): Promise<void> {
        if (this._allGranted(ids)) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            this._waiters.push({ ids, resolve });
        });
    }

    private _allGranted(ids: readonly string[]): boolean {
        return ids.every((id) => {
            const granted = this._granted[id];
            const requested = this._requested[id];
            if (!granted || !requested || granted.kind !== requested.kind) return false;

            const capabilities = granted.capabilities.filter(
                (capability) =>
                    capability.audience === this._principal.identity.principal
                    && capabilityFreshAt(capability, Date.now()),
            );
            if (capabilities.length === 0) return false;
            if (requested.kind === 'direct') {
                if (granted.kind !== 'direct') return false;
                return requested.permissions.every((requestedPermission) =>
                    capabilities.some((capability) =>
                        capability.permissions.some(
                            (grantedPermission) => jcsCanonicalize(grantedPermission) === jcsCanonicalize(requestedPermission),
                        ),
                    ),
                );
            }
            if (granted.kind !== 'discover') return false;

            if (requested.interfaces.some((iface) => !granted.satisfiedInterfaces.includes(iface.id))) return false;
            return requested.members.every((member) => {
                const interfaceHash = requested.interfaces.find((iface) => iface.id === member.interfaceId)?.hash;
                return capabilities.some((capability) =>
                    capability.permissions.some(
                        (permission) =>
                            permission.canInvoke === true
                            && permissionMatchesTarget(
                                {
                                    serviceId: granted.serviceId,
                                    interfaceId: member.interfaceId,
                                    ...(interfaceHash === undefined ? {} : { interfaceHash }),
                                    member: member.member.exact,
                                },
                                permission,
                            ),
                    ),
                );
            });
        });
    }

    private _buildSlots(ids: readonly string[]): ResolvedSlots {
        const out: ResolvedSlots = {};
        for (const id of ids) {
            const g = this._granted[id] as GrantedDiscover;
            out[id] = { serviceId: g.serviceId, satisfiedInterfaces: g.satisfiedInterfaces };
        }
        return out;
    }

    getDesired(): {
        requested: Record<string, ManifestRequest>;
        revision: number;
    } {
        return {
            requested: this._requested,
            revision: this._desiredRev,
        };
    }

    getCurrent(): { current: Record<string, CurrentEntry>; revision: number } {
        const current: Record<string, CurrentEntry> = {};
        for (const [id, granted] of Object.entries(this._granted)) {
            current[id] = { status: 'granted', granted };
        }
        return { current, revision: this._currentRev };
    }

    async setCurrent(params: { patches: readonly PendingPatch[] }): Promise<{ revision: number }> {
        const newCaps: SignedCapability[] = [];
        for (const patch of params.patches) {
            for (const entry of this._applyPatch(patch)) {
                newCaps.push(...entry.capabilities);
            }
        }
        if (newCaps.length > 0) {
            await this._principal.capBag.add(...newCaps);
        }
        for (const id of Object.keys(this._granted)) {
            if (!this._allGranted([id])) delete this._granted[id];
        }
        this._currentRev++;
        this._tick(this._currentWatchers);
        this._resolveWaiters();
        return { revision: this._currentRev };
    }

    async watchDesired(stream: StreamApi): Promise<Record<string, never>> {
        return this._watch(this._desiredWatchers, stream);
    }

    async watchCurrent(stream: StreamApi): Promise<Record<string, never>> {
        return this._watch(this._currentWatchers, stream);
    }

    private _applyPatch(patch: PendingPatch): GrantedEntry[] {
        if (patch.op === 'remove') {
            const id = matchCurrentId(patch.path);
            if (id !== undefined) delete this._granted[id];
            return [];
        }
        if (patch.path === '') {
            const doc = (patch.value ?? {}) as { current?: Record<string, CurrentEntry> };
            this._granted = {};
            const granted: GrantedEntry[] = [];
            for (const [id, entry] of Object.entries(doc.current ?? {})) {
                if (entry.status === 'granted') {
                    this._granted[id] = entry.granted;
                    granted.push(entry.granted);
                }
            }
            return granted;
        }
        const id = matchCurrentId(patch.path);
        if (id !== undefined) {
            const entry = patch.value as CurrentEntry;
            if (entry.status === 'granted') {
                this._granted[id] = entry.granted;
                return [entry.granted];
            }
            delete this._granted[id];
            return [];
        }
        return [];
    }

    private _resolveWaiters(): void {
        this._waiters = this._waiters.filter((w) => {
            if (this._allGranted(w.ids)) {
                w.resolve();
                return false;
            }
            return true;
        });
    }

    private _tick(watchers: ReadonlySet<() => void>): void {
        for (const w of watchers) w();
    }

    private async _watch(watchers: Set<() => void>, stream: StreamApi): Promise<Record<string, never>> {
        const send = (): void => stream.send({});
        watchers.add(send);
        send();
        try {
            await waitForAbort(stream.signal);
        } finally {
            watchers.delete(send);
        }
        return {};
    }
}

function matchCurrentId(path: string): string | undefined {
    const m = /^\/current\/(.+)$/.exec(path);
    if (!m) return undefined;
    return m[1].replace(/~1/g, '/').replace(/~0/g, '~');
}

function waitForAbort(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
    });
}
