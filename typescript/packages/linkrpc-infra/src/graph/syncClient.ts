import { defaultInterfaceTarget, type InterfaceClient, type LinkRpcConnection } from '@hediet/linkrpc';
import { derived, keepObserved, observableFromEvent, transaction, waitForState, type IObservable } from '@vscode/observables';
import { applyJsonDocumentEdits } from '../json-document';
import { GraphCollection, type GraphCollectionOptions } from './collection';
import {
    appendGraphText, freezeJson, graphAddressKey, graphAddressSchema, graphRoot, graphSnapshotHash, graphSnapshotSchema, graphSyncInterface, mapGraphLinks,
    readGraphPage, sealedGraphAddress,
    type GraphAddress, type GraphChange, type GraphFrame, type GraphFull, type GraphPageSnapshot, type GraphSnapshot, type GraphSyncMessage, type GraphUpdate,
} from './sync';

export type GraphState =
    | { kind: 'loading' }
    | { kind: 'ready'; snapshot: GraphSnapshot }
    | { kind: 'stale'; snapshot: GraphSnapshot; message?: string }
    | { kind: 'error'; message: string };

export interface GraphSyncOptions {
    readonly serviceId?: string;
    readonly defaultInterface?: boolean;
    readonly maxBatchObjects?: number;
    readonly maxBatchBytes?: number;
    readonly maxCachedObjects?: number;
    readonly maxCachedBytes?: number;
    /** Disable intra-stream JSON deltas to compare against snapshot traffic. */
    readonly patchJson?: boolean;
    /** Observe the sync request, outgoing changes and incoming frames, without transport or signing metadata. */
    readonly trace?: (payload: Readonly<GraphSyncMessage>) => void;
}

interface Entry {
    readonly ref: GraphAddress;
    readonly listeners: Set<() => void>;
    state: GraphState;
    current?: GraphFull;
    seq?: number;
    slot?: number;
}

type Call = ReturnType<InterfaceClient<typeof graphSyncInterface>['sync']>;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const loading: GraphState = { kind: 'loading' };

async function readReady(cell: IObservable<GraphState>, stop: AbortSignal) {
    stop.throwIfAborted();
    const cancelled = observableFromEvent<boolean, Event>(notify => {
        stop.addEventListener('abort', notify);
        return { dispose: () => stop.removeEventListener('abort', notify) };
    }, () => stop.aborted);
    const current = derived(reader => cancelled.read(reader) ? undefined : cell.read(reader));
    const state = await waitForState(current, s => s?.kind === 'ready',
        s => !s ? stop.reason || new Error('Graph read cancelled')
            : s.kind === 'error' || (s.kind === 'stale' && s.message) ? new Error(s.message) : false);
    stop.throwIfAborted();
    if (state?.kind !== 'ready') throw new Error('Graph value unavailable');
    return state;
}

function apply(item: GraphUpdate, entry: Entry, patchJson: boolean): GraphFull | string {
    const old = entry.current;
    if (old?.sealed && entry.seq !== undefined) throw new Error('Update after graph seal');
    if (typeof item === 'number') {
        if (!old || (entry.seq !== undefined && !old.append)) throw new Error('Unverified graph cache confirmation');
        return old.sealed ? { slot: item, snapshot: old.snapshot } : old;
    }
    if (Array.isArray(item)) {
        if (!old) throw new Error('Missing graph append base');
        const next = appendGraphText(old, item);
        freezeJson(next.snapshot);
        return next;
    }
    if ('error' in item) return item.detail ? `${item.error}: ${item.detail}` : item.error;
    if ('patch' in item) {
        if (!patchJson || !old || entry.ref.mode !== 'live' || item.base !== entry.seq) {
            throw new Error('Invalid graph JSON patch base');
        }
        const snapshot = graphSnapshotSchema.parse(applyJsonDocumentEdits(old.snapshot, item.patch));
        if (new TextEncoder().encode(JSON.stringify(snapshot)).length > 1024 * 1024) throw new Error('Oversized graph JSON patch result');
        item = { slot: item.slot, snapshot, append: item.append, sealed: item.sealed };
    }
    if (item.sealed) {
        sealedGraphAddress(entry.ref);
        if (item.append) throw new Error('Sealed graph value cannot be appendable');
    }
    const { data } = item.snapshot;
    if (item.append) {
        const { field, n } = item.append;
        if (entry.ref.mode !== 'live' || item.snapshot.pageKeys || !data || typeof data !== 'object' || Array.isArray(data)
            || typeof data[field] !== 'string' || data[field].length !== n) throw new Error('Invalid graph append snapshot');
    }
    mapGraphLinks(item.snapshot, ref => {
        if (ref.params !== undefined) graphAddressKey(ref);
        return null;
    });
    if (item.snapshot.pageKeys) readGraphPage(item.snapshot);
    freezeJson(item.snapshot);
    return item;
}

/** One ordered stream for all tracked reads. Keep one client per authority and authorization scope. */
export class GraphSyncClient {
    private readonly _active = new Map<string, Entry>();
    private readonly _idle = new Map<string, { value: GraphFull; bytes: number }>();
    private _idleBytes = 0;
    private readonly _slots = new Map<number, Entry>();
    private readonly _add = new Set<Entry>();
    private readonly _drop: number[] = [];
    private _connection?: LinkRpcConnection;
    private _close?: { dispose(): void };
    private _call?: Call;
    private _through = 0;
    private _lastSlot = 0;
    private _scheduled = false;
    private readonly _lifetime = new AbortController();
    private _scope = new AbortController();
    private _serviceId?: string;
    private _failure?: string;

    public constructor(connection?: LinkRpcConnection, private readonly _options: GraphSyncOptions = {}) {
        for (const limit of [_options.maxBatchBytes, _options.maxBatchObjects, _options.maxCachedBytes, _options.maxCachedObjects]) {
            if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
                throw new Error('Graph client limits must be positive integers');
            }
        }
        this._serviceId = _options.serviceId;
        if (connection) this.setConnection(connection);
    }

    public observe(address: GraphAddress = graphRoot): IObservable<GraphState> {
        const ref = graphAddressSchema.parse(address);
        const key = graphAddressKey(ref);
        return observableFromEvent<GraphState, void>(notify => {
            if (this._lifetime.signal.aborted) throw new Error('Graph reader disposed');
            let entry = this._active.get(key);
            if (!entry) {
                const idle = this._idle.get(key);
                if (idle) {
                    this._idleBytes -= idle.bytes;
                    this._idle.delete(key);
                }
                entry = { ref, listeners: new Set(), current: idle?.value, state: this._waiting(idle?.value) };
                this._active.set(key, entry);
                this._add.add(entry);
                this._schedule();
            }
            const target = entry;
            target.listeners.add(notify);
            return { dispose: () => {
                target.listeners.delete(notify);
                if (target.listeners.size || this._lifetime.signal.aborted) return;
                this._active.delete(key);
                this._add.delete(target);
                if (target.slot !== undefined) {
                    this._slots.delete(target.slot);
                    this._drop.push(target.slot);
                    this._schedule();
                }
                if (target.current && (ref.mode === 'fixed' || target.current.append)) this._cache(key, target.current);
            } };
        }, () => this._active.get(key)?.state ?? this._waiting(this._idle.get(key)?.value));
    }

    /** Share existing demand, otherwise release the slot as soon as one verified value arrives. */
    public async readOnce(ref: GraphAddress, signal?: AbortSignal): Promise<GraphSnapshot> {
        const stop = signal ? AbortSignal.any([signal, this._scope.signal]) : this._scope.signal;
        return (await readReady(this.observe(ref), stop)).snapshot;
    }

    public collection(ref: GraphAddress, options?: GraphCollectionOptions): GraphCollection {
        return new GraphCollection(this, ref, this._scope.signal, options);
    }

    /** Walk a collection without exposing page boundaries or fetching linked values. */
    public async *items(start: GraphAddress, signal?: AbortSignal) {
        for await (const page of this.pages(start, signal)) {
            for (const item of page.items) {
                signal?.throwIfAborted();
                yield item;
            }
        }
    }

    /** Pull one page per iteration. Never follow item links, and keep the producer alive through the walk. */
    public async *pages(start: GraphAddress, signal?: AbortSignal): AsyncIterableIterator<GraphPageSnapshot> {
        const stop = signal ? AbortSignal.any([signal, this._scope.signal]) : this._scope.signal;
        const seen = new Set<string>();
        const keys = new Set<string>();
        const pins = new Set<{ dispose(): void }>();
        const head = this.observe(start);
        let first: GraphState | undefined;
        let collection: GraphPageSnapshot['collection'];
        let previous: { dispose(): void } | undefined;
        try {
            for (let ref: GraphAddress | undefined = start; ref;) {
                stop.throwIfAborted();
                const key = graphAddressKey(ref);
                if (seen.has(key)) throw new Error('Repeated graph page continuation');
                seen.add(key);
                const cell = first ? this.observe(ref) : head;
                const pin = keepObserved(cell);
                pins.add(pin);
                const state = await readReady(cell, stop);
                if (previous) {
                    previous.dispose();
                    pins.delete(previous);
                }
                const page = readGraphPage(state.snapshot);
                if (!page) throw new Error('Expected a graph page');
                if (!first) {
                    first = state;
                    collection = page.collection;
                }
                if (collection ? collection.kind !== page.collection?.kind || collection.revision !== page.collection.revision
                    : head.get() !== first) throw new Error('Graph collection changed during pagination');
                if (seen.size > 1) {
                    if (collection) {
                        pin.dispose();
                        pins.delete(pin);
                    } else previous = pin;
                }
                for (const item of page.items) {
                    if (keys.has(item.key)) throw new Error('Repeated graph item key during pagination');
                    keys.add(item.key);
                }
                yield page;
                stop.throwIfAborted();
                if (!collection && head.get() !== first) throw new Error('Graph collection changed during pagination');
                ref = page.next;
            }
        } finally {
            for (const pin of pins) pin.dispose();
        }
    }

    private _waiting(value?: GraphFull): GraphState {
        // A seal is a cache offer, not permission to display the fixed address.
        if (value && !value.sealed) return { kind: 'stale', snapshot: value.snapshot, message: this._failure };
        return this._failure ? { kind: 'error', message: this._failure } : loading;
    }

    private _cache(key: string, value: GraphFull) {
        const previous = this._idle.get(key);
        if (previous) {
            this._idleBytes -= previous.bytes;
            this._idle.delete(key);
        }
        const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
        this._idle.set(key, { value, bytes });
        this._idleBytes += bytes;
        while (this._idle.size > (this._options.maxCachedObjects ?? 2048)
            || this._idleBytes > (this._options.maxCachedBytes ?? 16 * 1024 * 1024)) {
            const [oldest, stale] = this._idle.entries().next().value!;
            this._idleBytes -= stale.bytes;
            this._idle.delete(oldest);
        }
    }

    public setConnection(connection: LinkRpcConnection | undefined, options?: { serviceId?: string }): void {
        if (this._lifetime.signal.aborted) throw new Error('Graph reader disposed');
        const different = options !== undefined && this._serviceId !== options.serviceId;
        if (options !== undefined) this._serviceId = options.serviceId;
        this._stop();
        this._connection = connection;
        this._failure = connection ? undefined : 'Graph connection closed';
        if (different) {
            this._scope.abort(new Error('Graph service changed'));
            this._scope = new AbortController();
            this._idle.clear();
            this._idleBytes = 0;
        }
        this._close = connection?.onDidClose(() => this._fail(new Error('Graph connection closed')));
        this._publish(() => {
            for (const entry of this._active.values()) {
                if (different) entry.current = undefined;
                entry.state = this._waiting(entry.current);
                this._add.add(entry);
                for (const notify of entry.listeners) notify();
            }
        });
        this._schedule();
    }

    private _schedule() {
        if (this._scheduled || !this._connection) return;
        this._scheduled = true;
        queueMicrotask(() => {
            this._scheduled = false;
            if (!this._connection || (!this._call && !this._add.size)) return;
            try {
                const call = this._call ?? this._open(this._connection);
                const add: NonNullable<GraphChange['add']> = [];
                for (const entry of this._add) {
                    const slot = entry.slot = ++this._lastSlot;
                    this._slots.set(slot, entry);
                    const current = entry.current;
                    const have = !current ? undefined : entry.ref.mode === 'fixed' ? true : {
                        hash: graphSnapshotHash(current.snapshot, current.append?.field), n: current.append?.n,
                    };
                    add.push({ slot, ref: entry.ref, have });
                }
                this._add.clear();
                do {
                    const change: GraphChange = { through: this._through };
                    if (this._drop.length) change.drop = this._drop.splice(0, 256);
                    if (add.length) change.add = add.splice(0, 256);
                    this._options.trace?.(change);
                    void call.send(change).catch(error => { if (call === this._call) this._fail(error); });
                } while (add.length || this._drop.length);
            } catch (error) { this._fail(error); }
        });
    }

    private _open(connection: LinkRpcConnection): Call {
        const proxy = this._options.defaultInterface ? connection.get(defaultInterfaceTarget(graphSyncInterface))
            : connection.get(graphSyncInterface, { serviceId: this._serviceId });
        const { maxBatchBytes, maxBatchObjects } = this._options;
        // The Hub builds exact permission matchers before JSON drops undefined fields.
        const params = {
            appendText: true,
            ...(this._options.patchJson === false ? {} : { patchJson: true }),
            ...(maxBatchBytes !== undefined ? { maxBytes: maxBatchBytes } : {}),
            ...(maxBatchObjects !== undefined ? { maxObjects: maxBatchObjects } : {}),
        };
        this._options.trace?.(params);
        const call = proxy.sync(params, { onMessage: frame => {
            if (this._call !== call) return;
            try {
                this._options.trace?.(frame);
                this._receive(frame);
            }
            catch (error) { this._fail(error); }
        } });
        this._call = call;
        void call.then(() => {
            if (call === this._call) this._fail(new Error('Graph stream ended'));
        }, error => { if (call === this._call) this._fail(error); });
        return call;
    }

    private _receive(frame: GraphFrame) {
        if (frame.seq !== this._through + 1) throw new Error('Missing graph frame');
        const writes = new Map<Entry, GraphFull | string>();
        for (const item of frame.updates) {
            const slot = typeof item === 'number' ? item : Array.isArray(item) ? item[0] : item.slot;
            if (slot > this._lastSlot) throw new Error('Unknown graph slot');
            const entry = this._slots.get(slot);
            if (!entry) continue; // Retired while the frame was in flight.
            if (writes.has(entry)) throw new Error('Duplicate graph slot');
            writes.set(entry, apply(item, entry, this._options.patchJson !== false));
        }
        this._through = frame.seq;
        this._publish(() => {
            // Seed only after validating the whole frame and before a parent can switch its link.
            for (const [entry, value] of writes) {
                if (typeof value !== 'string' && value.sealed) {
                    const key = graphAddressKey(sealedGraphAddress(entry.ref));
                    if (!this._active.has(key)) this._cache(key, value);
                }
            }
            for (const [entry, value] of writes) {
                entry.current = typeof value === 'string' ? undefined : value;
                entry.seq = frame.seq;
                entry.state = typeof value === 'string'
                    ? { kind: 'error', message: value } : { kind: 'ready', snapshot: value.snapshot };
                for (const notify of entry.listeners) notify();
            }
        });
        this._schedule();
    }

    private _publish(update: () => void) {
        transaction(tx => observableFromEvent.batchEventsGlobally(tx, update));
    }

    private _fail(error: unknown) {
        this._failure = message(error);
        this._stop();
        this._publish(() => {
            for (const entry of this._active.values()) {
                entry.state = this._waiting(entry.current);
                for (const notify of entry.listeners) notify();
            }
        });
    }

    private _stop() {
        const call = this._call;
        this._call = undefined;
        this._connection = undefined;
        this._close?.dispose();
        this._close = undefined;
        this._through = this._lastSlot = 0;
        for (const entry of this._slots.values()) {
            entry.slot = undefined;
            entry.seq = undefined;
        }
        this._slots.clear();
        this._add.clear();
        this._drop.length = 0;
        if (call) void call.cancel().then(() => call.dispose?.(), error => call.dispose?.(message(error)));
    }

    public dispose(): void {
        if (this._lifetime.signal.aborted) return;
        this._lifetime.abort(new Error('Graph reader disposed'));
        this._scope.abort(this._lifetime.signal.reason);
        this._stop();
        this._active.clear();
        this._idle.clear();
        this._idleBytes = 0;
    }
}
