import type { LinkRpcConnection, StreamApi } from '@hediet/linkrpc';
import { derived, type IObserver, type IReader } from '@vscode/observables';
import { z } from 'zod';
import { diffJsonDocument } from '../json-document';
import { graphPresentationInterface, graphPresentationSchema, type GraphPresentation } from './presentation';
import {
    GraphLink, GraphPage, graphAddressKey, graphSnapshot, graphSnapshotHash, graphSyncInterface, maxGraphEdits, sealedGraphAddress,
    type GraphAddress, type GraphChange, type GraphContent, type GraphFrame, type GraphFull, type GraphNodeContent, type GraphSyncParams, type GraphUpdate,
} from './sync';

export interface GraphLease {
    dispose(): void | Promise<void>;
}

export type GraphReading =
    | { value: GraphNodeContent; append?: { field: string; epoch: string }; sealed?: true; lease?: GraphLease }
    | Omit<Extract<GraphUpdate, { error: string }>, 'slot'>;

export type GraphCell =
    | { mode: 'live'; read(reader: IReader): GraphReading | Promise<GraphReading> }
    | { mode: 'fixed'; load(signal: AbortSignal, cached: boolean): GraphReading | Promise<GraphReading> };

export interface ObservableGraphSource {
    /** Resolve and authorize an address independently of its parents, even on a cache hit. */
    resolve(ref: GraphAddress): GraphCell | undefined;
}

/** Share the query definition between producer and consumer. No registry of past parameter sets is needed. */
export class GraphQuery<P extends NonNullable<GraphAddress['params']>> {
    public constructor(public readonly id: string, private readonly _schema: z.ZodType<P>) {}

    public ref(params: P): GraphAddress {
        return { mode: 'live', id: this.id, params: this._schema.parse(params) };
    }

    public resolve(ref: GraphAddress, project: (reader: IReader, params: P) => GraphNodeContent): GraphCell | undefined {
        if (ref.mode !== 'live' || ref.kind !== undefined || ref.id !== this.id || ref.params === undefined) return;
        const parsed = this._schema.safeParse(ref.params);
        if (!parsed.success) {
            const detail = `Invalid parameters for ${this.id}: ${z.prettifyError(parsed.error)}`;
            return { mode: 'live', read: () => ({ error: 'failed', detail }) };
        }
        return { mode: 'live', read: reader => ({ value: project(reader, parsed.data) }) };
    }
}

function transform(value: GraphContent, link: (value: GraphContent) => GraphLink | undefined): GraphContent {
    const edge = link(value);
    if (edge) return edge;
    if (Array.isArray(value)) return value.map(item => transform(item, link));
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, v === undefined ? v : transform(v, link)]));
}

type GraphMounts = Readonly<Record<string, ObservableGraphSource>>;

/** Mount stable child names, not snapshots of their moving roots. Mount names are part of cache identity. */
export function composeObservableGraphs(sources: GraphMounts | ((reader: IReader) => GraphMounts)): ObservableGraphSource {
    if (typeof sources === 'function') {
        const directory = derived(reader => composeObservableGraphs(sources(reader)));
        return {
            resolve(ref) {
                if (ref.mode === 'fixed') return directory.get().resolve(ref);
                const target = derived(reader => directory.read(reader).resolve(ref));
                return { mode: 'live', read(reader) {
                    const cell = target.read(reader);
                    return cell?.mode === 'live' ? cell.read(reader) : { error: 'missing' };
                } };
            },
        };
    }
    const mounts = new Map(Object.entries(sources).map(([name, source]) => [encodeURIComponent(name), source]));
    const qualify = (mount: string, ref: GraphAddress) => new GraphLink({ ...ref, id: `${mount}/${ref.id}` });
    const root = Object.fromEntries(Object.keys(sources).map(name =>
        [name, qualify(encodeURIComponent(name), { mode: 'live', id: 'root' })]));
    const graph = new ObservableGraph(ref => {
        const slash = ref.id.indexOf('/');
        if (slash === -1) return;
        const mount = ref.id.slice(0, slash);
        const child = mounts.get(mount)?.resolve({ ...ref, id: ref.id.slice(slash + 1) });
        if (!child) return;
        const scopedValue = (value: GraphContent) => transform(value, v => v instanceof GraphLink ? qualify(mount, v.ref) : undefined);
        const scope = (reading: GraphReading): GraphReading => {
            if (!('value' in reading)) return reading;
            const { value } = reading;
            if (!(value instanceof GraphPage)) return { ...reading, value: scopedValue(value) };
            const { next, total, collection } = value.options;
            return { ...reading, value: new GraphPage(value.entries.map(([key, item]) => [key, scopedValue(item)]),
                { next: next && qualify(mount, next.ref), total, collection }) };
        };
        const scoped = (result: GraphReading | Promise<GraphReading>) =>
            result instanceof Promise ? result.then(scope) : scope(result);
        return child.mode === 'live'
            ? { mode: 'live', read: reader => scoped(child.read(reader)) }
            : { mode: 'fixed', load: (signal, cached) => scoped(child.load(signal, cached)) };
    });
    graph.live('root', () => root);
    return graph;
}

export class ObservableGraph implements ObservableGraphSource {
    private readonly _cells = new Map<string, GraphCell>();

    public constructor(private readonly _lookup?: ObservableGraphSource['resolve']) {}

    public resolve(ref: GraphAddress): GraphCell | undefined {
        return this._cells.get(graphAddressKey(ref)) ?? this._lookup?.(ref);
    }

    /** Until epoch changes the only permitted change is a suffix on field. */
    public live(id: string, project: (reader: IReader) => GraphNodeContent,
        append?: { field: string; epoch(reader: IReader): string }): GraphLink {
        const value = derived(reader => ({
            value: project(reader),
            append: append && { field: append.field, epoch: append.epoch(reader) },
        }));
        return this._add(id, { mode: 'live', read: reader => value.read(reader) });
    }

    public fixed(id: string, load: (signal: AbortSignal) => GraphNodeContent | Promise<GraphNodeContent>): GraphLink {
        return this._add(id, { mode: 'fixed', load: async (signal, cached) => ({
            value: cached ? null : await load(signal),
        }) });
    }

    private _add(id: string, cell: GraphCell): GraphLink {
        const link = new GraphLink({ mode: cell.mode, id });
        const key = graphAddressKey(link.ref);
        if (this._cells.has(key)) throw new Error(`Duplicate graph address: ${key}`);
        this._cells.set(key, cell);
        return link;
    }
}

type Interest = NonNullable<GraphChange['add']>[number];
interface Subscription extends Interest {
    generation: number;
    sent?: boolean;
    pending?: GraphReading;
    append?: { field: string; epoch: string; n: number };
    lease?: GraphLease;
    base?: { seq: number; full: GraphFull; bytes: number };
    refresh?(): void;
    dispose(): void;
}

const bytes = new TextEncoder();
const maxFrameBytes = 1024 * 1024;
const maxBaseBytes = 8 * maxFrameBytes;
const maxInFlight = 4;
const maxSlots = 1024;

function encode(sub: Subscription, reading: GraphReading, appendText: boolean, allowDelta = true): GraphUpdate {
    const { slot, have } = sub;
    if ('error' in reading) return { slot, ...reading };
    if (have === true) return slot;
    const { value, append } = reading;
    if (reading.sealed) {
        sealedGraphAddress(sub.ref);
        return { slot, snapshot: graphSnapshot(value), sealed: true };
    }
    if (appendText && append && sub.ref.mode === 'live') {
        const { field, epoch } = append;
        if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof GraphPage
            || value instanceof GraphLink || !Object.hasOwn(value, field)) throw new Error(`Invalid append field ${field}`);
        const text = Reflect.get(value, field);
        if (typeof text !== 'string') throw new Error(`Expected an appendable string at ${field}`);
        if (text.length > maxFrameBytes) return { slot, error: 'oversized' };
        // Epochs only apply within a projection. Across streams verify the prefix
        // including every other field and link, even when the lengths match.
        const sameEpoch = sub.append?.epoch === epoch && sub.append.field === field;
        const n = sameEpoch ? sub.append?.n : have?.n;
        if (allowDelta && n !== undefined && n <= text.length && text.length - n <= 16384
            && !/[\uDC00-\uDFFF]/.test(text[n] ?? '')) {
            if (sameEpoch || have?.hash === graphSnapshotHash(graphSnapshot({ ...value, [field]: text.slice(0, n) }), field)) {
                return n === text.length ? slot : [slot, n, text.length, text.slice(n)];
            }
        }
        return { slot, snapshot: graphSnapshot(value), append: { field, n: text.length } };
    }
    const snapshot = graphSnapshot(value);
    if (allowDelta && have && have.n === undefined && have.hash === graphSnapshotHash(snapshot)) return slot;
    return { slot, snapshot };
}

function prepare(sub: Subscription, params: GraphSyncParams, limit: number) {
    const full = encode(sub, sub.pending!, params.appendText === true);
    const size = bytes.encode(JSON.stringify(full)).length;
    if (size + 49 > limit) {
        const item = { slot: sub.slot, error: 'oversized' } satisfies GraphUpdate;
        return { item, size: JSON.stringify(item).length };
    }
    if (!params.patchJson || sub.ref.mode !== 'live') return { item: full, size };
    const base = sub.base;
    if ((!sub.sent && typeof full === 'number') || Array.isArray(full)) {
        if (sub.sent && !base) return { item: full, size };
        // Keep the producer's current string, including on resume. Concatenating sliced
        // suffixes here can pin every earlier full string until the next structural edit.
        const next = encode(sub, sub.pending!, params.appendText === true, false);
        if (typeof next !== 'object' || !('snapshot' in next)) throw new Error('Invalid graph append base');
        return { item: full, size, next, cost: base ? base.bytes + size : bytes.encode(JSON.stringify(next)).length };
    }
    if (typeof full === 'number') return { item: full, size, next: base?.full, cost: base?.bytes };
    if (!('snapshot' in full)) return { item: full, size };
    if (base) {
        const patch = diffJsonDocument(base.full.snapshot, full.snapshot, maxGraphEdits);
        if (patch) {
            if (!patch.length && !full.sealed && base.full.append?.field === full.append?.field) return;
            const item = { slot: sub.slot, base: base.seq, patch, append: full.append, sealed: full.sealed };
            const patchSize = bytes.encode(JSON.stringify(item)).length;
            if (patchSize < size) return { item, size: patchSize, next: full, cost: size };
        }
    }
    return { item: full, size, next: full, cost: size };
}

export interface GraphRegistrationOptions {
    readonly serviceId?: string;
    readonly presentation?: GraphPresentation;
    /** Pace live refreshes per stream, not initial reads. Omit to flush at the next microtask. */
    readonly maxUpdatesPerSecond?: number;
}

export function registerGraphSource(connection: LinkRpcConnection,
    source: ObservableGraphSource | (() => Promise<ObservableGraphSource>),
    options: GraphRegistrationOptions = {}): { dispose(): void } {
    const rate = options.maxUpdatesPerSecond;
    if (rate !== undefined && (!Number.isFinite(rate) || rate <= 0)) throw new Error('Invalid graph update rate');
    const abort = new AbortController();
    const registration = connection.register(graphSyncInterface, {
        sync: (params, _context, stream) => sync(source, stream, AbortSignal.any([abort.signal, stream.signal]),
            rate === undefined ? 0 : 1000 / rate, params),
    }, { serviceId: options.serviceId });
    const presentation = options.presentation && connection.register(graphPresentationInterface, {
        get: async () => graphPresentationSchema.parse(options.presentation),
    }, { serviceId: options.serviceId });
    const close = connection.onDidClose(dispose);
    function dispose() {
        if (abort.signal.aborted) return;
        abort.abort();
        close.dispose();
        registration.dispose();
        presentation?.dispose();
    }
    return { dispose };
}

async function sync(source: ObservableGraphSource | (() => Promise<ObservableGraphSource>),
    stream: StreamApi<GraphChange, GraphFrame>, signal: AbortSignal, interval: number,
    params: GraphSyncParams) {
    const limit = Math.min(params.maxBytes ?? maxFrameBytes, maxFrameBytes);
    if (limit < 128) throw new Error('Graph frames require at least 128 bytes');
    const slots = new Map<number, Subscription>();
    const dirty = new Set<Subscription>();
    const outstanding: GraphLease[][] = [];
    const inbox: GraphChange[] = [];
    let seq = 0, through = 0, lastSlot = 0, nextSend = 0, baseBytes = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    let failure: Error | undefined;
    const notify = () => wake?.();
    const fail = (error: unknown) => {
        failure = error instanceof Error ? error : new Error(String(error));
        notify();
    };
    const releases = new Set<Promise<void>>();
    function release(lease?: GraphLease) {
        if (!lease) return;
        const task = Promise.resolve().then(() => lease.dispose()).catch(fail);
        releases.add(task);
        void task.then(() => releases.delete(task));
    }
    function discard(reading?: GraphReading) {
        if (reading && 'value' in reading) release(reading.lease);
    }
    function drop(slot: number) {
        const sub = slots.get(slot);
        if (!sub) throw new Error(`Unknown graph slot ${slot}`);
        slots.delete(slot);
        baseBytes -= sub.base?.bytes ?? 0;
        dirty.delete(sub);
        sub.dispose();
        discard(sub.pending);
        release(sub.lease);
    }
    function attach(model: ObservableGraphSource, item: Interest) {
        if (item.slot <= lastSlot || slots.size >= maxSlots) throw new Error('Reused or excessive graph slots');
        if (item.have !== undefined && (item.have === true) !== (item.ref.mode === 'fixed')) {
            throw new Error('Invalid graph cache offer');
        }
        lastSlot = item.slot;
        const sub: Subscription = { ...item, generation: 0, dispose() {} };
        slots.set(item.slot, sub);
        function schedule() {
            dirty.add(sub);
            if (!timer || !sub.sent) notify();
        }
        function update(read: () => GraphReading | Promise<GraphReading>) {
            const generation = ++sub.generation;
            discard(sub.pending);
            sub.pending = undefined;
            const publish = (reading: GraphReading) => {
                if (generation !== sub.generation || !slots.has(item.slot)) return discard(reading);
                sub.pending = reading;
                schedule();
            };
            const unavailable = (error: unknown) => publish({
                error: 'failed', detail: error instanceof Error ? error.message : String(error),
            });
            try {
                const reading = read();
                if (reading instanceof Promise) void reading.then(publish, unavailable);
                else publish(reading);
            } catch (error) { unavailable(error); }
        }
        let cell: GraphCell | undefined;
        try {
            if (item.ref.params !== undefined) graphAddressKey(item.ref);
            cell = model.resolve(item.ref);
        } catch (error) {
            update(() => ({ error: 'failed', detail: error instanceof Error ? error.message : String(error) }));
            return;
        }
        if (!cell || cell.mode !== item.ref.mode) update(() => ({ error: 'missing' }));
        else if (cell.mode === 'fixed') {
            const controller = new AbortController();
            sub.dispose = () => controller.abort();
            update(() => cell.load(controller.signal, item.have === true));
        } else {
            // Track dependencies without materializing a new page for each row mutation.
            // Pull only when the stream can send; the derived itself caches no reading or lease.
            const projection = derived(reader => update(() => cell.read(reader)));
            const observer: IObserver = {
                beginUpdate() {}, handlePossibleChange() {}, handleChange() {},
                endUpdate() { if (sub.refresh) schedule(); },
            };
            projection.addObserver(observer);
            sub.refresh = () => projection.get();
            sub.dispose = () => {
                sub.refresh = undefined;
                projection.removeObserver(observer);
            };
            schedule();
        }
    }
    signal.addEventListener('abort', notify);
    stream.onMessage(change => {
        if (inbox.length >= 64) return fail(new Error('Too many pending graph changes'));
        inbox.push(change);
        notify();
    });
    try {
        const model = typeof source === 'function' ? await source() : source;
        // Keep frame assembly off the suspended async stack so idle streams
        // don't retain the last batch of updates after its slots are dropped.
        function advance(): Promise<void> | undefined {
            for (const change of inbox.splice(0)) {
                if (change.through < through || change.through > seq) throw new Error('Invalid graph acknowledgement');
                while (through < change.through) {
                    through++;
                    for (const lease of outstanding.shift()!) release(lease);
                }
                for (const slot of change.drop ?? []) drop(slot);
                for (const item of change.add ?? []) attach(model, item);
            }
            if (dirty.size && outstanding.length < maxInFlight) {
                const remaining = nextSend - performance.now();
                const sealing = (sub: Subscription) => sub.pending && 'sealed' in sub.pending && sub.pending.sealed;
                let ordered = [...dirty];
                if (remaining <= 0 || ordered.some(sub => !sub.sent)) {
                    // Check all invalidated slots for seals before letting a first read pass.
                    for (const sub of ordered) {
                        sub.refresh?.();
                        if (!sub.pending) dirty.delete(sub); // Unchanged or still awaiting an async read.
                    }
                    ordered = ordered.filter(sub => sub.pending);
                }
                if (remaining > 0) {
                    // First reads (including page continuations) can bypass the refresh timer,
                    // but must not overtake a seal that would let them reuse a cached value.
                    ordered = ordered.some(sub => sub.sent && sealing(sub)) ? [] : ordered.filter(sub => !sub.sent);
                }
                if (ordered.length) {
                    const updates: GraphUpdate[] = [];
                    // Reserve the envelope and one comma per item. Four frames bound unacknowledged bytes.
                    let used = 48;
                    const replaced: GraphLease[] = [];
                    // Even across a frame boundary send final values before parents can retire the old links.
                    ordered.sort((a, b) => (sealing(b) ? 1 : 0) - (sealing(a) ? 1 : 0));
                    for (const sub of ordered) {
                        const reading = sub.pending!;
                        const prepared = prepare(sub, params, limit);
                        if (!prepared) {
                            dirty.delete(sub);
                            sub.pending = undefined;
                            discard(reading);
                            continue;
                        }
                        const { item, size, next, cost } = prepared;
                        if (used + size + 1 > limit) break;
                        updates.push(item);
                        used += size + 1;
                        // A skipped or coalesced reading is never a base. Only commit the selected frame.
                        sub.sent = true;
                        baseBytes -= sub.base?.bytes ?? 0;
                        sub.base = undefined;
                        if (next && !next.sealed && cost !== undefined && baseBytes + cost <= maxBaseBytes) {
                            sub.base = { seq: seq + 1, full: next, bytes: cost };
                            baseBytes += cost;
                        }
                        dirty.delete(sub);
                        sub.pending = undefined;
                        if (sub.lease) replaced.push(sub.lease);
                        if (typeof item === 'object' && 'error' in item) {
                            discard(reading);
                            sub.lease = undefined;
                        } else {
                            sub.lease = 'value' in reading ? reading.lease : undefined;
                        }
                        const n = Array.isArray(item) ? item[2] : typeof item === 'number'
                            ? sub.append?.n ?? (sub.have !== true ? sub.have?.n : undefined)
                            : 'append' in item ? item.append?.n : undefined;
                        sub.append = n !== undefined && 'value' in reading && reading.append ? { ...reading.append, n } : undefined;
                        sub.have = undefined;
                        if (typeof item === 'object' && 'sealed' in item && item.sealed) {
                            sub.dispose();
                            sub.dispose = () => {};
                        }
                        if (updates.length >= Math.min(params.maxObjects ?? 256, 256)) break;
                    }
                    if (!updates.length) return;
                    outstanding.push(replaced);
                    if (remaining <= 0) nextSend = performance.now() + interval;
                    return stream.send({ seq: ++seq, updates });
                }
                if (dirty.size) timer ??= setTimeout(() => { timer = undefined; notify(); }, Math.ceil(remaining));
            }
            return new Promise<void>(resolve => { wake = resolve; });
        }
        while (!signal.aborted && !failure) {
            const pending = advance();
            if (pending) await pending;
            wake = undefined;
        }
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', notify);
        for (const slot of slots.keys()) drop(slot);
        for (const leases of outstanding) for (const lease of leases) release(lease);
        await Promise.all(releases);
    }
    if (failure) throw failure;
    return {};
}
