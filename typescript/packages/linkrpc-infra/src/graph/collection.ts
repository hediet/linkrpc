import { autorun, derived, observableValue, type IObservable, type IReader } from '@vscode/observables';
import {
    graphAddressKey, graphAddressSchema, readGraphPage,
    type GraphAddress, type GraphCollectionInfo, type GraphSnapshot,
} from './sync';
import type { GraphState, GraphSyncClient } from './syncClient';

export interface GraphCollectionItem {
    readonly key: string;
    readonly snapshot: GraphSnapshot;
    readonly source: { readonly ref: GraphAddress; readonly snapshot: GraphSnapshot };
}

export interface GraphCollectionState {
    readonly items: readonly GraphCollectionItem[];
    readonly collection?: GraphCollectionInfo;
    readonly total?: number;
    readonly next?: GraphAddress;
    readonly loading: boolean;
    readonly error?: string;
    /** First key of the old prefix when a prepend gap exceeded the backfill budget. */
    readonly gap?: string;
}

export interface GraphCollectionOptions {
    /** Extra pages to fetch to bridge a non-overlapping prepend head. Defaults to zero. */
    readonly maxBackfillPages?: number;
}

function checkCount(count: number) {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('Expected a positive graph row count');
}

/** A positional watch, not a continuation. It can be opened without reading the preceding rows. */
export function graphRange(ref: GraphAddress, offset: number, first: number): GraphAddress {
    checkCount(first);
    if (ref.mode !== 'live' || !Number.isSafeInteger(offset) || offset < 0 || ref.params?.after !== undefined) {
        throw new Error('Expected a live collection and a nonnegative offset');
    }
    const params: NonNullable<GraphAddress['params']> = { ...ref.params, first };
    if (offset) params.offset = offset;
    else delete params.offset;
    return { ...ref, params };
}

function decode(ref: GraphAddress, snapshot: GraphSnapshot, limit?: number) {
    const page = readGraphPage(snapshot);
    if (!page?.collection) throw new Error('Expected an independent graph collection');
    if (limit !== undefined && page.items.length > limit) throw new Error('Graph collection exceeded the requested row count');
    if (page.next && (page.next.mode !== 'live' || typeof page.next.params?.after !== 'string' || !page.next.params.after)) {
        throw new Error('Expected a graph collection cursor');
    }
    const source = { ref, snapshot };
    return { ...page, collection: page.collection, items: page.items.map(item => ({ ...item, source })) };
}

type Page = ReturnType<typeof decode>;
const compatible = (a: GraphCollectionInfo, b: GraphCollectionInfo) => a.kind === b.kind && a.revision === b.revision;
const changed = () => new Error('Graph collection changed during pagination');
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

function checkKeys(items: readonly GraphCollectionItem[]) {
    if (new Set(items.map(item => item.key)).size !== items.length) throw new Error('Repeated graph item key during pagination');
}

/** Accumulation belongs to the reader. Only explicit range watches survive loading a page. */
export class GraphCollection {
    private readonly _root: GraphAddress;
    private readonly _stop = new AbortController();
    private readonly _state = observableValue<GraphCollectionState>(this, { items: [], loading: false });
    private readonly _disposed = observableValue(this, false);
    private readonly _watches = new Set<{ head?: GraphAddress; dispose(): void }>();
    private _loading?: Promise<void>;
    public readonly state: IObservable<GraphCollectionState> = this._state;
    public readonly items = derived(this, reader => this._state.read(reader).items);
    public readonly hasMore = derived(this, reader => {
        const state = this._state.read(reader);
        return !state.collection || !!state.next;
    });

    public constructor(private readonly _client: GraphSyncClient, ref: GraphAddress, private readonly _scope: AbortSignal,
        private readonly _options: GraphCollectionOptions = {}) {
        _scope.throwIfAborted();
        const budget = _options.maxBackfillPages ?? 0;
        if (!Number.isSafeInteger(budget) || budget < 0) throw new Error('Expected a nonnegative graph backfill budget');
        this._root = graphAddressSchema.parse(ref);
        if (ref.mode !== 'live' || ref.params?.after !== undefined || (ref.params?.offset !== undefined && ref.params.offset !== 0)) {
            throw new Error('Expected a live collection head');
        }
        _scope.addEventListener('abort', this.dispose, { once: true });
    }

    public all(signal?: AbortSignal) {
        return this._client.items(this._root, signal ? AbortSignal.any([signal, this._stop.signal]) : this._stop.signal);
    }

    public async ensureLoaded(count: number, signal?: AbortSignal): Promise<void> {
        this._stop.signal.throwIfAborted();
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(count) || count < 0) throw new Error('Expected a nonnegative graph row count');
        if (this._loading) await this._loading;
        this._stop.signal.throwIfAborted();
        signal?.throwIfAborted();
        const remaining = count - this._state.get().items.length;
        if (remaining > 0) await this.loadMore(remaining, signal);
    }

    public async loadMore(count: number, signal?: AbortSignal): Promise<void> {
        checkCount(count);
        const stop = signal ? AbortSignal.any([this._stop.signal, signal]) : this._stop.signal;
        stop.throwIfAborted();
        if (this._loading) throw new Error('Already loading graph rows');
        this._state.set({ ...this._state.get(), loading: true, error: undefined }, undefined);
        try {
            this._loading = this._load(count, stop);
            await this._loading;
        } catch (error) {
            if (!stop.aborted) this._fail(error);
            throw error;
        } finally {
            this._loading = undefined;
            this._state.set({ ...this._state.get(), loading: false }, undefined);
        }
    }

    private async _load(count: number, stop: AbortSignal) {
        const seen = new Set<string>();
        while (count > 0) {
            const before = this._state.get();
            const cursor = before.collection ? before.next : this._root;
            if (!cursor) return;
            // Share the initial read when a consumer starts watching and loading in the same turn.
            const head = before.collection ? undefined : [...this._watches].find(watch => watch.head)?.head;
            const ref = head ?? { ...cursor, params: { ...cursor.params, first: count } };
            const key = graphAddressKey(ref);
            if (seen.has(key)) throw new Error('Repeated graph page continuation');
            seen.add(key);
            const page = decode(ref, await this._client.readOnce(ref, stop), head ? undefined : count);
            stop.throwIfAborted();
            const current = this._state.get();
            if (current.collection && !compatible(page.collection, current.collection)) throw changed();
            if (current.items.at(-1)?.key !== before.items.at(-1)?.key || current.collection && !before.collection) {
                // A range watch filled part of this request. Continue from its cursor, never
                // append a second copy of those rows or splice across a displaced tail.
                const length = before.items.length;
                if (length && current.items[length - 1]?.key !== before.items[length - 1]!.key) throw changed();
                count -= current.items.length - length;
                continue;
            }
            const items = [...current.items, ...page.items];
            checkKeys(items);
            const gap = page.next && !page.items.some(item => item.key === current.gap) ? current.gap : undefined;
            this._state.set({ ...current, collection: page.collection, next: page.next, total: current.total ?? page.total, items, gap }, undefined);
            count -= page.items.length;
        }
    }

    /** Independent current viewport. Observing it never loads the prefix or bridges an offline gap. */
    public window(start: number, count: number): IObservable<GraphCollectionState> {
        this._stop.signal.throwIfAborted();
        graphRange(this._root, start, count);
        const range = this._rangePages(start, count);
        return derived(reader => {
            try {
                const pages = range(reader);
                if (!pages) return { items: [], loading: true };
                const { collection, total } = pages[0]!;
                const items = pages.flatMap(page => page.items);
                checkKeys(items);
                return { collection, total, items, next: pages.at(-1)!.next, loading: false };
            } catch (error) {
                return { items: [], loading: false, error: reason(error) };
            }
        });
    }

    private _rangePages(start: number, count?: number) {
        const cells = new Map<string, IObservable<GraphState>>();
        return (reader: IReader) => {
            if (this._disposed.read(reader)) throw new Error('Graph collection disposed');
            const pages: Page[] = [];
            const used = new Set<string>();
            let offset = start;
            let cursor: GraphAddress | undefined;
            try {
                do {
                    const remaining = count === undefined ? undefined : count - (offset - start);
                    const ref = remaining === undefined ? this._root : cursor
                        ? { ...cursor, params: { ...cursor.params, first: remaining } }
                        : graphRange(this._root, offset, remaining);
                    const key = graphAddressKey(ref);
                    if (used.has(key)) throw new Error('Repeated graph page continuation');
                    used.add(key);
                    const cell = cells.get(key) ?? this._client.observe(ref);
                    cells.set(key, cell);
                    const state = cell.read(reader);
                    if (state.kind === 'loading' || state.kind === 'stale' && !state.message) return;
                    if (state.kind !== 'ready') throw new Error(state.message ?? 'Stale graph collection');
                    const page = decode(ref, state.snapshot, remaining);
                    // Segments of a moving range can arrive in separate frames.
                    if (pages.length && !compatible(pages[0]!.collection, page.collection)) return;
                    pages.push(page);
                    if (!page.next) break;
                    if (page.collection.kind === 'prepend') cursor = page.next;
                    else if (!page.items.length) throw new Error('Empty indexed graph page with continuation');
                    offset += page.items.length;
                } while (count !== undefined && offset - start < count);
                return pages;
            } finally {
                for (const key of cells.keys()) if (!used.has(key)) cells.delete(key);
            }
        };
    }

    /** Keep a slice of the accumulated prefix fresh. Omit count for the producer's default head. */
    public observeRange(start: number, count?: number): { dispose(): void } {
        this._stop.signal.throwIfAborted();
        if (count !== undefined) checkCount(count);
        const initial = this._state.get();
        if (!Number.isSafeInteger(start) || start < 0 || start > initial.items.length || (start && !count)) {
            throw new Error('Range must start within the loaded prefix');
        }
        // In a newest-first log only the head can change. Older rows are immutable.
        if (initial.collection?.kind === 'prepend') start = 0;
        const range = this._rangePages(start, count);
        let pending: AbortController | undefined;
        const subscription = autorun(reader => {
            pending?.abort();
            const controller = pending = new AbortController();
            try {
                const pages = range(reader);
                if (!pages) return;
                const first = pages[0]!;
                const update = first.collection.kind === 'prepend'
                    ? this._head({ ...first, items: pages.flatMap(page => page.items), next: pages.at(-1)!.next }, controller.signal)
                    : this._range(start, pages, controller.signal);
                void update.catch(error => {
                    if (!controller.signal.aborted) this._fail(error);
                });
            } catch (error) { this._fail(error); }
        });
        const watch = {
            head: start !== 0 ? undefined : count === undefined ? this._root : graphRange(this._root, 0, count),
            dispose: () => {
                pending?.abort();
                subscription.dispose();
                this._watches.delete(watch);
            },
        };
        this._watches.add(watch);
        return watch;
    }

    private async _range(start: number, pages: Page[], signal: AbortSignal) {
        let state = this._state.get();
        const { collection, total } = pages[0]!;
        // An accumulated prefix is contiguous. After a reorder, reread only the
        // missing prefix, not the discarded tail. Standalone windows never do this.
        if (start && (start > state.items.length || !state.collection || !compatible(collection, state.collection))) {
            const prefix: Page[] = [];
            let offset = 0;
            while (offset < start) {
                const ref = graphRange(this._root, offset, start - offset);
                const page = decode(ref, await this._client.readOnce(ref, signal), start - offset);
                signal.throwIfAborted();
                if (!compatible(page.collection, collection)) return;
                prefix.push(page);
                if (!page.next) break;
                if (!page.items.length) throw new Error('Empty indexed graph page with continuation');
                offset += page.items.length;
            }
            state = this._state.get();
            pages = [...prefix, ...pages];
            start = 0;
        }
        const reset = state.collection && !compatible(collection, state.collection);
        const items = pages.flatMap(page => page.items);
        const previous = reset ? [] : state.items;
        if (items.some((item, i) => previous[start + i] && previous[start + i]!.key !== item.key)) throw changed();
        const end = start + items.length;
        const next = !reset && state.collection && end <= previous.length ? state.next : pages.at(-1)!.next;
        const merged = [...previous.slice(0, start), ...items, ...previous.slice(end)];
        if (end > previous.length) checkKeys(merged);
        this._state.set({ items: merged, collection, total, next, loading: state.loading }, undefined);
    }

    private async _head(head: Page, signal: AbortSignal) {
        const before = this._state.get();
        const { collection, total } = head;
        checkKeys(head.items);
        if (!before.items.length || !before.collection || !compatible(collection, before.collection)) {
            this._state.set({ items: head.items, collection, total, next: head.next, loading: before.loading }, undefined);
            return;
        }
        // A coalesced head can move by more than a whole page. Bridge to the old
        // first key, including its final (possibly sealed) value, before publishing.
        const incoming = [...head.items];
        const keys = new Set(incoming.map(item => item.key));
        let next = head.next;
        const anchor = before.items[0]!.key;
        let overlap = incoming.findIndex(item => item.key === anchor);
        const seen = new Set<string>();
        while (overlap === -1) {
            if (!next || seen.has(graphAddressKey(next))) throw changed();
            if (seen.size >= (this._options.maxBackfillPages ?? 0)) {
                this._state.set({ items: head.items, collection, total, next: head.next,
                    loading: this._state.get().loading, gap: anchor }, undefined);
                return;
            }
            seen.add(graphAddressKey(next));
            const page = decode(next, await this._client.readOnce(next, signal));
            signal.throwIfAborted();
            if (!compatible(collection, page.collection)) throw changed();
            for (const { key } of page.items) {
                if (keys.has(key)) throw new Error('Repeated graph item key during backfill');
                keys.add(key);
            }
            const index = page.items.findIndex(item => item.key === anchor);
            if (index !== -1) overlap = incoming.length + index;
            incoming.push(...page.items);
            next = page.next;
        }
        const current = this._state.get();
        if (current.items[0]?.key !== anchor || !current.collection || !compatible(collection, current.collection)) throw changed();
        const replaced = incoming.length - overlap;
        for (let i = 0; i < Math.min(replaced, current.items.length); i++) {
            if (incoming[overlap + i]!.key !== current.items[i]!.key) throw changed();
        }
        const items = [...incoming, ...current.items.slice(replaced)];
        if (items.length > current.items.length) checkKeys(items);
        this._state.set({ collection, total, loading: current.loading, items,
            gap: current.gap !== undefined && !keys.has(current.gap) ? current.gap : undefined,
            next: replaced > current.items.length ? next : current.next }, undefined);
    }

    private _fail(error: unknown) {
        this._state.set({ ...this._state.get(), error: reason(error) }, undefined);
    }

    public readonly dispose = () => {
        this._scope.removeEventListener('abort', this.dispose);
        this._stop.abort(this._scope.reason ?? new Error('Graph collection disposed'));
        for (const watch of this._watches) watch.dispose();
        this._disposed.set(true, undefined);
        this._state.set({ items: [], loading: false }, undefined);
    };
}
