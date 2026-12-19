import { LinkRpcConnection, TransportPair } from '@hediet/linkrpc';
import { autorun, observableValue } from '@vscode/observables';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { composeObservableGraphs, GraphQuery, ObservableGraph, registerGraphSource } from './observableGraph';
import {
    GraphLink, GraphPage, graphRoot, graphSnapshotHash, graphSyncInterface, readGraphPage,
    type GraphAddress, type GraphFrame, type GraphSyncMessage,
} from './sync';
import { graphRange } from './collection';
import { GraphSyncClient, type GraphState } from './syncClient';

function peers() {
    const pair = new TransportPair();
    const server = LinkRpcConnection.fromTransport(pair.a);
    const connection = LinkRpcConnection.fromTransport(pair.b);
    onTestFinished(() => { connection.close(); server.close(); });
    return { server, connection };
}

function watch(client: Pick<GraphSyncClient, 'observe'>, ...refs: GraphAddress[]) {
    const cells = refs.map(ref => client.observe(ref));
    const frames: GraphState[][] = [];
    const sub = autorun(reader => frames.push(cells.map(cell => cell.read(reader))));
    onTestFinished(() => sub.dispose());
    return { frames, dispose: () => sub.dispose(), get last() { return frames.at(-1)!; } };
}

const ready = (data: unknown) => ({ kind: 'ready', snapshot: { data, links: [] } });
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

it('loads exact counts across capped pages, releases old demand and observes only the requested rows', async () => {
    const { server, connection } = peers();
    const data = Array.from({ length: 15 }, (_, i) => observableValue(`row${i}`, i));
    const requests: number[] = [];
    const slots = new Set<number>();
    const query = new GraphQuery('list', z.object({ first: z.number(), after: z.string().optional(), offset: z.number().optional() }));
    const graph = new ObservableGraph(ref => query.resolve(ref, (reader, { first, after, offset }) => {
        requests.push(first);
        const start = after === undefined ? offset ?? 0 : Number(after);
        const end = Math.min(data.length, start + Math.min(first, 4));
        return new GraphPage(data.slice(start, end).map((value, i) => [String(start + i), value.read(reader)]), {
            collection: { kind: 'indexed', revision: '1' }, total: data.length,
            next: end === data.length ? undefined : new GraphLink(query.ref({ first, after: String(end) })),
        });
    }));
    registerGraphSource(server, composeObservableGraphs({ a: graph }));
    const client = new GraphSyncClient(connection, { trace: change => {
        if (!('through' in change)) return;
        for (const slot of change.drop ?? []) slots.delete(slot);
        for (const item of change.add ?? []) slots.add(item.slot);
    } });
    onTestFinished(() => client.dispose());
    const ref = { mode: 'live', id: 'a/list' } satisfies GraphAddress;
    const collection = client.collection(ref);
    await collection.loadMore(10);
    expect(requests).toEqual([10, 6, 2]);
    expect(slots.size).toBe(0);
    const watch = collection.observeRange(2, 5);
    await vi.waitFor(() => expect(slots.size).toBe(2));
    const values = () => collection.items.get().map(item => item.snapshot.data);
    data[1]!.set(100, undefined);
    data[7]!.set(700, undefined);
    data[6]!.set(600, undefined);
    await vi.waitFor(() => expect(values()).toEqual([0, 1, 2, 3, 4, 5, 600, 7, 8, 9]));
    expect(requests).toEqual([10, 6, 2, 5, 1, 1]);
    watch.dispose();
    await collection.ensureLoaded(14);
    expect(values().slice(10)).toEqual([10, 11, 12, 13]);
    expect(slots.size).toBe(0);
    const last = graphRange(ref, 14, 1);
    expect(readGraphPage(await client.readOnce(last))?.items.map(i => i.key)).toEqual(['14']);
    expect(() => client.collection(last)).toThrow(/collection head/);
    expect(readGraphPage(await client.readOnce(graphRange(last, 0, 1)))?.items.map(i => i.key)).toEqual(['0']);
    client.setConnection(undefined, { serviceId: 'another' });
    expect(values()).toEqual([]);
    await expect(collection.loadMore(1)).rejects.toThrow(/service changed/);
});

it('rejects overlapping indexed pages instead of publishing the same key at two positions', async () => {
    const { server, connection } = peers();
    registerGraphSource(server, new ObservableGraph(() => ({ mode: 'live', read: () => ({
        value: new GraphPage([['first', 1]], {
            collection: { kind: 'indexed', revision: 'r' },
            next: new GraphLink({ ...graphRoot, params: { after: 'first' } }),
        }),
    }) })));
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const list = client.collection(graphRoot);
    list.observeRange(0, 2);
    await vi.waitFor(() => expect(list.state.get().error).toMatch(/Repeated graph item/));
    expect(list.items.get()).toHaveLength(0);
});

it('rebases an indexed prefix after membership changes; a standalone window only reads visible rows', async () => {
    const { server, connection } = peers();
    const ids = observableValue('ids', Array.from({ length: 150 }, (_, i) => String(i)));
    const title = observableValue('title', 'before');
    const reads: number[] = [];
    registerGraphSource(server, new ObservableGraph(ref => ({ mode: 'live', read(reader) {
        const rows = ids.read(reader);
        const start = Number(ref.params?.offset ?? ref.params?.after ?? 0);
        const end = start + Math.min(5, Number(ref.params?.first));
        reads.push(start);
        return { value: new GraphPage(rows.slice(start, end).map(key => [key, key === '60' ? title.read(reader) : key]), {
            total: rows.length, collection: { kind: 'indexed', revision: String(rows.length) },
            next: end < rows.length ? new GraphLink({ ...graphRoot, params: { after: String(end) } }) : undefined,
        }) };
    } })));
    const client = new GraphSyncClient(connection, { maxBatchObjects: 1 });
    onTestFinished(() => client.dispose());
    const list = client.collection(graphRoot);
    const viewport = list.window(60, 10);
    const visible = autorun(reader => viewport.read(reader));
    onTestFinished(() => visible.dispose());
    await vi.waitFor(() => expect(viewport.get().items).toHaveLength(10));
    ids.set(['new', ...ids.get()], undefined);
    await vi.waitFor(() => expect(viewport.get().items[0]?.key).toBe('59'));
    expect(reads).toEqual([60, 65, 60, 65]);
    expect(list.items.get()).toHaveLength(0);
    await list.ensureLoaded(100);
    list.observeRange(60, 10);
    ids.set([...ids.get(), 'tail'], undefined);
    await vi.waitFor(() => expect(list.state.get().total).toBe(152));
    title.set('after', undefined);
    await vi.waitFor(() => expect(list.items.get()[61]?.snapshot.data).toBe('after'));
    expect(list.state.get().error).toBeUndefined();
    await list.loadMore(3);
    expect(list.items.get().map(item => item.key)).toEqual(ids.get().slice(0, list.items.get().length));
    list.dispose();
});

it('reattaches an eight-row head across a thousand missed prepends with one read and an explicit gap', async () => {
    const { server, connection } = peers();
    const newest = observableValue('newest', 10);
    let reads = 0;
    registerGraphSource(server, new ObservableGraph(ref => ({ mode: 'live', read(reader) {
        reads++;
        const end = ref.params?.after ? Number(ref.params.after) - 1 : newest.read(reader);
        const entries = Array.from({ length: Math.min(end, Number(ref.params?.first)) }, (_, i) => String(end - i));
        return { value: new GraphPage(entries.map(key => [key, key]), {
            collection: { kind: 'prepend', revision: 'same' },
            next: new GraphLink({ ...graphRoot, params: { after: entries.at(-1)! } }),
        }) };
    } })));
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const list = client.collection(graphRoot);
    list.observeRange(0, 8);
    const window = list.window(0, 8);
    const view = autorun(reader => window.read(reader));
    onTestFinished(() => view.dispose());
    await vi.waitFor(() => expect(list.items.get()[0]?.key).toBe('10'));
    client.setConnection(undefined);
    newest.set(1010, undefined);
    client.setConnection(connection);
    await vi.waitFor(() => expect(list.items.get()[0]?.key).toBe('1010'));
    expect(reads).toBe(2);
    expect(list.state.get().gap).toBe('10');
    expect(list.items.get()).toHaveLength(8);
    await list.loadMore(2);
    expect(list.items.get().at(-1)?.key).toBe('1001');
    newest.set(1011, undefined);
    await vi.waitFor(() => expect(window.get().items[0]?.key).toBe('1011'));
    expect(window.get().items).toHaveLength(8);
    expect(list.state.get().gap).toBe('10');
    await list.loadMore(991);
    expect(list.items.get().at(-1)?.key).toBe('10');
    expect(list.state.get().gap).toBeUndefined();
    list.dispose();
});

it('bridges coalesced prepends, keeps the old tail cursor and finishes a walk at its original cut', async () => {
    const { server, connection } = peers();
    const newest = observableValue('newest', 10);
    const reads: number[] = [];
    const source = new ObservableGraph(ref => ({ mode: 'live', read(reader) {
        const first = Math.min(2, Number(ref.params?.first ?? 2));
        const end = ref.params?.after === undefined ? newest.read(reader) : Number(ref.params.after) - 1;
        reads.push(end);
        const entries = Array.from({ length: Math.min(end, first) }, (_, i) => String(end - i));
        return { value: new GraphPage(entries.map(key => [key, key]), {
            collection: { kind: 'prepend', revision: 'chat' },
            next: end > first ? new GraphLink({ ...graphRoot, params: { after: entries.at(-1)! } }) : undefined,
        }) };
    } }));
    registerGraphSource(server, source);
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const collection = client.collection(graphRoot, { maxBackfillPages: 3 });
    collection.observeRange(0, 2);
    await collection.ensureLoaded(4);
    expect(reads).toEqual([10, 8]);
    expect(collection.items.get().map(row => row.key)).toEqual(['10', '9', '8', '7']);
    const walk = collection.all();
    expect((await walk.next()).value?.key).toBe('10');
    newest.set(11, undefined);
    const keys = () => collection.items.get().map(item => item.key);
    await vi.waitFor(() => expect(keys()).toEqual(['11', '10', '9', '8', '7']));
    newest.set(16, undefined);
    await vi.waitFor(() => expect(keys()).toHaveLength(10));
    await collection.loadMore(3);
    expect(keys()).toEqual(Array.from({ length: 13 }, (_, i) => String(16 - i)));
    const rest = [];
    for await (const item of walk) rest.push(item.key);
    expect(rest).toEqual(['9', '8', '7', '6', '5', '4', '3', '2', '1']);
    collection.dispose();
});

it('keeps a cursor read valid across row edits and releases an aborted or disconnected read', async () => {
    const { server, connection } = peers();
    const value = observableValue('row', 0);
    const pending: Array<() => void> = [];
    const graph = new ObservableGraph(ref => ({ mode: 'live', read(reader) {
        const index = Number(ref.params?.after ?? 0);
        const item = index || value.read(reader);
        const page = new GraphPage([[String(index), item]], {
            collection: { kind: 'indexed', revision: 'index' },
            next: new GraphLink({ ...graphRoot, params: { after: String(index + 1), first: 1 } }),
        });
        return index ? new Promise(resolve => pending.push(() => resolve({ value: page }))) : { value: page };
    } }));
    registerGraphSource(server, graph);
    const slots = new Set<number>();
    const client = new GraphSyncClient(connection, { trace: m => {
        if (!('through' in m)) return;
        for (const slot of m.drop ?? []) slots.delete(slot);
        for (const { slot } of m.add ?? []) slots.add(slot);
    } });
    onTestFinished(() => client.dispose());
    const list = client.collection(graphRoot);
    list.observeRange(0, 1);
    await vi.waitFor(() => expect(list.items.get()).toHaveLength(1));
    const load = list.loadMore(1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    value.set(42, undefined);
    await vi.waitFor(() => expect(list.items.get()[0]?.snapshot.data).toBe(42));
    pending.shift()!();
    await load;
    const stop = new AbortController();
    const cancelled = list.loadMore(1, stop.signal);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    stop.abort(new Error('Cancelled'));
    await expect(cancelled).rejects.toThrow('Cancelled');
    pending.shift()!();
    await vi.waitFor(() => expect(slots.size).toBe(1));
    expect(list.state.get()).toMatchObject({ loading: false });
    expect(list.state.get().error).toBeUndefined();
    const disconnected = list.loadMore(1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    client.setConnection(undefined);
    await expect(disconnected).rejects.toThrow(/closed/);
    pending.shift()!();
    expect(list.state.get().error).toMatch(/closed/);
    expect(list.items.get().map(item => item.snapshot.data)).toEqual([42, 1]);
    client.setConnection(connection);
    await vi.waitFor(() => expect(list.state.get().error).toBeUndefined());
    list.dispose();
    await expect(list.ensureLoaded(0)).rejects.toThrow(/disposed/);
});

it('reports an unbridgeable head gap without splicing unrelated histories and rebases at a new revision', async () => {
    const { server, connection } = peers();
    const head = observableValue('head', { key: 'a', revision: 'r1' });
    const graph = new ObservableGraph();
    graph.live('root', reader => {
        const { key, revision } = head.read(reader);
        return new GraphPage([[key, key]], { collection: { kind: 'prepend', revision } });
    });
    registerGraphSource(server, graph);
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const list = client.collection(graphRoot, { maxBackfillPages: 1 });
    list.observeRange(0);
    await vi.waitFor(() => expect(list.items.get()[0]?.key).toBe('a'));
    head.set({ key: 'b', revision: 'r1' }, undefined);
    await vi.waitFor(() => expect(list.state.get().error).toMatch(/changed/));
    expect(list.items.get().map(item => item.key)).toEqual(['a']);
    head.set({ key: 'b', revision: 'r2' }, undefined);
    await vi.waitFor(() => expect(list.items.get().map(item => item.key)).toEqual(['b']));
    expect(list.state.get().error).toBeUndefined();
});

it('walks mounted pages in declared key order on demand, without following item links', async () => {
    const { server, connection } = peers();
    const source = new ObservableGraph();
    const body = vi.fn(() => 'expensive');
    const detail = source.fixed('detail', body);
    const more = vi.fn(() => new GraphPage([['last', { detail }]], { total: 3 }));
    const next = source.fixed('more', more);
    source.live('root', () => new GraphPage([['12', detail], ['2', 'second']], { next, total: 3 }));
    source.live('literal', () => ({ items: {}, next }));
    registerGraphSource(server, composeObservableGraphs({ host: source }));
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const items = client.items({ mode: 'live', id: 'host/root' });
    expect(await items.next()).toMatchObject({ value: { key: '12', snapshot: {
        data: null, links: [{ at: [], to: { mode: 'fixed', id: 'host/detail' } }],
    } } });
    expect(await items.next()).toMatchObject({ value: { key: '2', snapshot: { data: 'second' } } });
    expect(more).not.toHaveBeenCalled();
    expect(await items.next()).toMatchObject({ value: { key: 'last', snapshot: {
        links: [{ at: ['detail'], to: { id: 'host/detail' } }],
    } } });
    expect((await items.next()).done).toBe(true);
    expect(more).toHaveBeenCalledOnce();
    expect(body).not.toHaveBeenCalled();
    await expect(client.items({ mode: 'live', id: 'host/literal' }).next()).rejects.toThrow(/Expected a graph page/);
});

it('answers page requests without flushing or postponing batched live updates', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { server, connection } = peers();
    const graph = new ObservableGraph();
    const count = observableValue('count', 0);
    const badge = graph.live('badge', r => count.read(r));
    const next = graph.fixed('next', () => new GraphPage([['b', 2]]));
    graph.live('root', () => new GraphPage([['a', 1]], { next }));
    registerGraphSource(server, graph, { maxUpdatesPerSecond: 5 });
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const view = watch(client, badge.ref);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.last).toEqual([ready(0)]);
    count.set(1, undefined);
    await vi.advanceTimersByTimeAsync(100);
    const walk = (async () => {
        const rows: string[] = [];
        for await (const item of client.items(graphRoot)) rows.push(item.key);
        return rows;
    })();
    await vi.advanceTimersByTimeAsync(99);
    expect(await Promise.race([walk, 'pending'])).toEqual(['a', 'b']);
    expect(view.last).toEqual([ready(0)]);
    count.set(2, undefined);
    await vi.advanceTimersByTimeAsync(1);
    expect(view.last).toEqual([ready(2)]);
});

it('projects a busy range once per refresh and skips a dropped range entirely', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { server, connection } = peers();
    const rows = [observableValue('a', 0), observableValue('b', 0)];
    const reads: number[][] = [];
    registerGraphSource(server, { resolve: () => ({ mode: 'live', read(reader) {
        const value = rows.map(row => row.read(reader));
        reads.push(value);
        return { value };
    } }) }, { maxUpdatesPerSecond: 5 });
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const view = watch(client, graphRoot);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 1; i <= 50; i++) {
        rows[i % 2]!.set(i, undefined);
        await vi.advanceTimersByTimeAsync(3);
    }
    expect(reads).toEqual([[0, 0]]);
    await vi.advanceTimersByTimeAsync(50);
    expect(reads).toEqual([[0, 0], [50, 49]]);
    expect(view.last).toEqual([ready([50, 49])]);
    rows[0]!.set(51, undefined);
    view.dispose();
    await vi.advanceTimersByTimeAsync(250);
    expect(reads).toHaveLength(2);
});

it('detects a moved head and cursor loops, and cancels a pending continuation on abort', async () => {
    const { server, connection } = peers();
    const source = new ObservableGraph();
    let pending: AbortSignal | undefined;
    const more = source.fixed('more', signal => {
        pending = signal;
        return new Promise<GraphPage>(resolve => signal.addEventListener('abort', () => resolve(new GraphPage([]))));
    });
    const loop = observableValue('loop', true);
    source.live('root', reader => new GraphPage([['a', 1]], { next: loop.read(reader) ? new GraphLink(graphRoot) : more }));
    registerGraphSource(server, source);
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const repeated = client.items(graphRoot);
    await repeated.next();
    await expect(repeated.next()).rejects.toThrow(/Repeated graph page/);
    const moved = client.pages(graphRoot);
    const head = watch(client, graphRoot);
    await moved.next();
    loop.set(false, undefined);
    await vi.waitFor(() => expect(head.last[0]).toMatchObject({ snapshot: { links: [{ to: more.ref }] } }));
    await expect(moved.next()).rejects.toThrow(/changed during pagination/);
    const controller = new AbortController();
    const abortable = client.items(graphRoot, controller.signal);
    await abortable.next();
    const result = abortable.next();
    await vi.waitFor(() => expect(pending?.aborted).toBe(false));
    controller.abort(new Error('stop reading'));
    await expect(result).rejects.toThrow('stop reading');
    await vi.waitFor(() => expect(pending?.aborted).toBe(true));
});

it('seals before the parent redirects, rechecks fixed permission, and serves cold clients the final value', async () => {
    const { server, connection } = peers();
    const done = observableValue('done', false);
    const text = 'streamed'.repeat(10000);
    let allowed = true;
    const loads: boolean[] = [];
    const source = new ObservableGraph(ref => {
        if (ref.id !== 'turn') return;
        if (ref.mode === 'fixed' && done.get()) return { mode: 'fixed', load(_, cached) {
            loads.push(cached);
            return allowed ? { value: cached ? null : { done: true, text } } : { error: 'forbidden' };
        } };
        if (ref.mode === 'live') return { mode: 'live', read(reader) {
            const finished = done.read(reader);
            return { value: { done: finished, text }, sealed: finished ? true : undefined };
        } };
    });
    source.live('root', r => new GraphPage([['row', new GraphLink({ mode: done.read(r) ? 'fixed' : 'live', id: 'turn' })]]));
    registerGraphSource(server, composeObservableGraphs({ a: source }));
    const frames: GraphFrame[] = [];
    const client = new GraphSyncClient(connection, { maxBatchObjects: 1, trace: m => { if ('seq' in m) frames.push(m); } });
    const cold = new GraphSyncClient(connection);
    onTestFinished(() => { client.dispose(); cold.dispose(); });
    const page = watch(client, { mode: 'live', id: 'a/root' });
    const live = watch(client, { mode: 'live', id: 'a/turn' });
    await vi.waitFor(() => expect(live.last[0]?.kind).toBe('ready'));
    frames.length = 0;
    done.set(true, undefined);
    await vi.waitFor(() => expect(page.last[0]).toMatchObject({ snapshot: { links: [{ to: { mode: 'fixed' } }] } }));
    expect(frames[0]?.updates[0]).toMatchObject({ sealed: true, patch: [{ op: 'set', path: '/data/done', value: true }] });
    const state = page.last[0]!;
    if (state.kind !== 'ready') throw new Error('Expected ready page');
    const fixed = readGraphPage(state.snapshot)!.items[0]!.snapshot.links[0]!.to;
    const again = watch(client, fixed);
    await vi.waitFor(() => expect(again.last).toEqual(live.last));
    expect(loads).toEqual([true]);
    expect(frames.at(-1)?.updates).toEqual([3]);
    expect(JSON.stringify(frames).length).toBeLessThan(500);
    const other = watch(cold, fixed);
    await vi.waitFor(() => expect(other.last).toEqual([ready({ done: true, text })]));
    expect(loads).toEqual([true, false]);
    const denied = new GraphSyncClient(connection);
    onTestFinished(() => denied.dispose());
    const final = watch(denied, { mode: 'live', id: 'a/turn' });
    await vi.waitFor(() => expect(final.last).toEqual(other.last));
    allowed = false;
    const forbidden = watch(denied, fixed);
    await vi.waitFor(() => expect(forbidden.last).toEqual([{ kind: 'error', message: 'forbidden' }]));
    expect(forbidden.frames[0]).toEqual([{ kind: 'loading' }]);
    expect(loads).toEqual([true, false, true]);
});

it('keeps a patch base for sealing after a mobile resume by confirmation or suffix', async () => {
    const prefix = 'streamed'.repeat(4000);
    const resumed = observableValue('resumed', prefix);
    const done = observableValue('done', false);
    const source = new ObservableGraph(ref => ({ mode: 'live', read(reader) {
        const finished = done.read(reader);
        const text = ref.id === 'root' ? prefix : resumed.read(reader);
        return { value: { text, finished }, sealed: finished ? true : undefined,
            append: finished ? undefined : { field: 'text', epoch: 'first' } };
    } }));
    const first = peers();
    registerGraphSource(first.server, source);
    const frames: GraphFrame[] = [];
    const client = new GraphSyncClient(first.connection, { trace: m => { if ('seq' in m) frames.push(m); } });
    onTestFinished(() => client.dispose());
    const turns = watch(client, graphRoot, { mode: 'live', id: 'second' });
    await vi.waitFor(() => expect(turns.last.map(s => s.kind)).toEqual(['ready', 'ready']));
    client.setConnection(undefined);
    frames.length = 0;
    resumed.set(prefix + '!', undefined);
    const next = peers();
    registerGraphSource(next.server, source);
    client.setConnection(next.connection);
    await vi.waitFor(() => expect(frames[0]?.updates).toEqual([1, [2, prefix.length, prefix.length + 1, '!']]));
    done.set(true, undefined);
    await vi.waitFor(() => expect(turns.last).toEqual([ready({ text: prefix, finished: true }), ready({ text: prefix + '!', finished: true })]));
    expect(frames[1]?.updates.map(u => typeof u === 'object' && 'patch' in u && u.sealed)).toEqual([true, true]);
    expect(JSON.stringify(frames).length).toBeLessThan(500);
});

it('verifies non-text data and links on resume and seeds patches after a generic cache hit', async () => {
    const first = peers(), second = peers();
    const title = observableValue('title', 'first');
    const frames: GraphFrame[] = [];
    for (const peer of [first, second]) {
        const graph = new ObservableGraph();
        const link = graph.fixed(peer === first ? 'before' : 'after', () => 'body');
        graph.live('root', reader => ({ title: title.read(reader), extra: 'x'.repeat(1000) }));
        graph.live('stream', () => ({ text: peer === first ? 'a' : 'ab', link }), { field: 'text', epoch: () => 'same' });
        registerGraphSource(peer.server, graph);
    }
    const client = new GraphSyncClient(first.connection, { trace: m => { if ('seq' in m) frames.push(m); } });
    onTestFinished(() => client.dispose());
    const view = watch(client, graphRoot, { mode: 'live', id: 'stream' });
    await vi.waitFor(() => expect(view.last[1]?.kind).toBe('ready'));
    client.setConnection(second.connection);
    await vi.waitFor(() => expect(view.last[1]).toMatchObject({ kind: 'ready', snapshot: { links: [{ to: { id: 'after' } }] } }));
    expect(frames[1]?.updates).toMatchObject([1, { slot: 2, snapshot: { data: { text: 'ab' } } }]);
    title.set('second', undefined);
    await vi.waitFor(() => expect(frames[2]?.updates[0]).toMatchObject({ slot: 1, base: 1, patch: [{ path: '/data/title' }] }));
});

it('traces actual demand, frames, acknowledgements and drops, not individual observers', async () => {
    const { server, connection } = peers();
    const graph = new ObservableGraph();
    const text = observableValue('text', 'a');
    graph.live('root', reader => ({ text: text.read(reader) }), { field: 'text', epoch: () => '1' });
    registerGraphSource(server, graph);
    const messages: GraphSyncMessage[] = [];
    const client = new GraphSyncClient(connection, { trace: message => messages.push(message) });
    onTestFinished(() => client.dispose());
    const first = watch(client, graphRoot);
    const second = watch(client, graphRoot);
    await vi.waitFor(() => expect(messages.at(-1)).toEqual({ through: 1 }));
    first.dispose();
    text.set('abc', undefined);
    await vi.waitFor(() => expect(messages.at(-1)).toEqual({ through: 2 }));
    second.dispose();
    await vi.waitFor(() => expect(messages).toEqual([
        { appendText: true, patchJson: true }, { through: 0, add: [{ slot: 1, ref: graphRoot }] },
        { seq: 1, updates: [expect.objectContaining({ slot: 1, snapshot: { data: { text: 'a' }, links: [] } })] },
        { through: 1 }, { seq: 2, updates: [[1, 1, 3, 'bc']] }, { through: 2 }, { through: 2, drop: [1] },
    ]));
});

it('shares equivalent queries, preserves their parameters through mounts and isolates invalid watches', async () => {
    const { server, connection } = peers();
    const search = new GraphQuery('search', z.strictObject({ query: z.string(), limit: z.int().positive() }));
    const entries = observableValue('entries', ['apple', 'pear']);
    const reads = vi.fn();
    const graph = new ObservableGraph(ref => search.resolve(ref, (reader, params) => {
        reads(params.query);
        return entries.read(reader).filter(s => s.includes(params.query)).slice(0, params.limit);
    }));
    const apple = search.ref({ query: 'a', limit: 1 });
    const mounted = (ref: GraphAddress) => ({ ...ref, id: `source/${ref.id}` });
    registerGraphSource(server, composeObservableGraphs({ source: graph }));
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    expect(() => client.observe({ ...apple, mode: 'fixed' })).toThrow(/Only live/);
    expect(() => client.observe({ ...apple, params: { query: 'x'.repeat(5000) } })).toThrow(/parameters exceed/);
    const first = watch(client, mounted(apple), mounted({ ...apple, params: { limit: 1, query: 'a' } }),
        mounted(search.ref({ query: 'p', limit: 2 })), mounted({ ...apple, params: { limit: 0 } }));
    await vi.waitFor(() => expect(first.last).toMatchObject([
        ready(['apple']), ready(['apple']), ready(['apple', 'pear']), { kind: 'error', message: expect.stringMatching(/Invalid parameters/) },
    ]));
    expect(reads).toHaveBeenCalledTimes(2);
    entries.set(['apricot'], undefined);
    await vi.waitFor(() => expect(first.last[2]).toEqual(ready(['apricot'])));
    first.dispose();
    await tick();
    entries.set(['grape'], undefined);
    expect(reads).toHaveBeenCalledTimes(4);
});

it('patches nested data and links against the last delivered slot, including across text appends', async () => {
    const { server, connection } = peers();
    const graph = new ObservableGraph();
    const text = observableValue('text', 'a');
    const step = observableValue('step', 0);
    const tools = [graph.fixed('old', () => null), graph.fixed('new', () => null)];
    const config = 'x'.repeat(16_000);
    graph.live('root', reader => {
        const n = step.read(reader);
        return { text: text.read(reader), config, nested: [{ status: n, tool: tools[n % 2] }] };
    }, { field: 'text', epoch: r => String(step.read(r)) });
    registerGraphSource(server, graph);
    const frames: GraphFrame[] = [];
    const client = new GraphSyncClient(connection, { trace: msg => { if ('seq' in msg) frames.push(msg); } });
    const legacy = new GraphSyncClient(connection, { patchJson: false });
    onTestFinished(() => { client.dispose(); legacy.dispose(); });
    const view = watch(client, graphRoot);
    const full = watch(legacy, graphRoot);
    await vi.waitFor(() => expect(full.last[0]?.kind).toBe('ready'));
    const original = view.last[0];
    text.set('abc', undefined);
    await vi.waitFor(() => expect(frames[1]?.updates).toEqual([[1, 1, 3, 'bc']]));
    step.set(1, undefined);
    await vi.waitFor(() => expect(frames[2]?.updates).toMatchObject([{ slot: 1, base: 2, patch: expect.any(Array) }]));
    expect(JSON.stringify(frames[2]).length).toBeLessThan(400);
    expect(view.last).toEqual(full.last);
    expect(view.last[0]).toMatchObject({ snapshot: { links: [{ to: tools[1]!.ref }] } });
    expect(original).toMatchObject({ snapshot: { data: { text: 'a' }, links: [{ to: tools[0]!.ref }] } });
    text.set('abcd', undefined);
    await vi.waitFor(() => expect(frames[3]?.updates).toEqual([[1, 3, 4, 'd']]));
    expect(view.last).toEqual(full.last);
});

it('resumes patching from a replacement snapshot after a change exceeds the edit budget', async () => {
    const { server, connection } = peers();
    const graph = new ObservableGraph();
    const rows = observableValue('rows', Array<number>(200).fill(0));
    graph.live('root', r => ({ rows: rows.read(r), unchanged: 'x'.repeat(32000) }));
    registerGraphSource(server, graph);
    const frames: GraphFrame[] = [];
    const client = new GraphSyncClient(connection, { trace: msg => { if ('seq' in msg) frames.push(msg); } });
    onTestFinished(() => client.dispose());
    const view = watch(client, graphRoot);
    await vi.waitFor(() => expect(view.last[0]?.kind).toBe('ready'));
    rows.set(Array<number>(200).fill(1), undefined);
    await vi.waitFor(() => expect(frames[1]?.updates[0]).toHaveProperty('snapshot'));
    rows.set(rows.get().map((value, i) => i === 150 ? 2 : value), undefined);
    await vi.waitFor(() => expect(frames[2]?.updates[0]).toMatchObject({ base: 2, patch: expect.any(Array) }));
    expect(view.last[0]).toMatchObject({ snapshot: { data: { rows: rows.get() } } });
});

it('rejects a JSON patch from another base before publishing any slots from the frame', async () => {
    const { server, connection } = peers();
    server.register(graphSyncInterface, {
        sync: async (_params, _context, stream) => {
            stream.onMessage(change => {
                if (change.add) void stream.send({ seq: 1, updates: change.add.map(({ slot }) => ({
                    slot, snapshot: { data: { status: 1 }, links: [] },
                })) });
                if (change.through === 1) void stream.send({ seq: 2, updates: [1, 2].map(slot => ({
                    slot, base: slot, patch: [{ op: 'set', path: '/data/status', value: 2 }],
                })) });
            });
            await new Promise<void>(resolve => stream.signal.addEventListener('abort', () => resolve()));
            return {};
        },
    });
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const view = watch(client, graphRoot, { mode: 'live', id: 'second' });
    await vi.waitFor(() => expect(view.last[0]).toMatchObject({ kind: 'stale', message: expect.stringMatching(/patch base/) }));
    expect(JSON.stringify(view.frames)).not.toContain('"status":2');
});

it('does not observe the root or sibling streams, shares aliases and reads a tool only on demand', async () => {
    const graph = new ObservableGraph();
    const text = observableValue('text', 'a');
    const head = vi.fn(() => text.get());
    const live = graph.live('head', reader => { head(); return { text: text.read(reader) }; }, { field: 'text', epoch: () => '1' });
    const load = vi.fn(() => 'body');
    const tool = graph.fixed('tool', load);
    const root = vi.fn(() => ({ a: live, b: live, tool, ordinary: { kind: 'tool', id: 'x' } }));
    graph.live('root', root);
    const { server, connection } = peers();
    registerGraphSource(server, graph);
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const first = watch(client, live.ref, live.ref);
    await vi.waitFor(() => expect(first.last).toEqual([ready({ text: 'a' }), ready({ text: 'a' })]));
    expect(root).not.toHaveBeenCalled();
    expect(head).toHaveBeenCalledTimes(1);
    const directory = watch(client, graphRoot);
    await vi.waitFor(() => expect(directory.last[0]).toMatchObject({ kind: 'ready', snapshot: {
        links: [{ at: ['a'], to: live.ref }, { at: ['b'], to: live.ref }, { at: ['tool'], to: tool.ref }],
        data: { ordinary: { kind: 'tool', id: 'x' } },
    } }));
    text.set('ab', undefined);
    await vi.waitFor(() => expect(first.last).toEqual([ready({ text: 'ab' }), ready({ text: 'ab' })]));
    expect(first.frames).toHaveLength(3);
    expect(directory.frames).toHaveLength(2);
    expect(load).not.toHaveBeenCalled();
    first.dispose();
    await tick();
    text.set('abc', undefined);
    const body = watch(client, tool.ref);
    await vi.waitFor(() => expect(body.last).toEqual([ready('body')]));
    body.dispose();
    const again = watch(client, tool.ref);
    await vi.waitFor(() => expect(again.last).toEqual([ready('body')]));
    expect(load).toHaveBeenCalledTimes(1);
    expect(head).toHaveBeenCalledTimes(2);
});

it('follows a changing mount without losing the live watch', async () => {
    const { server, connection } = peers();
    const source = observableValue<ObservableGraph | undefined>('mount', undefined);
    const syncSource = composeObservableGraphs((reader): Record<string, ObservableGraph> => {
        const child = source.read(reader);
        return child ? { host: child } : {};
    });
    registerGraphSource(server, syncSource);
    const client = new GraphSyncClient(connection);
    onTestFinished(() => client.dispose());
    const ref = { mode: 'live' as const, id: 'host/root' };
    const view = watch(client, graphRoot, ref);
    await vi.waitFor(() => expect(view.last).toEqual([ready({}), { kind: 'error', message: 'missing' }]));
    for (const title of ['first', 'replacement']) {
        const graph = new ObservableGraph();
        graph.live('root', () => title);
        source.set(graph, undefined);
        await vi.waitFor(() => expect(view.last[1]).toEqual(ready(title)));
        expect(view.last[0]).toMatchObject({ snapshot: { links: [{ at: ['host'], to: ref }] } });
    }
    source.set(undefined, undefined);
    await vi.waitFor(() => expect(view.last).toEqual([ready({}), { kind: 'error', message: 'missing' }]));
});

it('checks availability on a fixed cache hit and never offers a base to a different service', async () => {
    const { server, connection } = peers();
    const ref = { mode: 'fixed' as const, id: 'same', kind: 'data' };
    let allowed = true;
    registerGraphSource(server, { resolve: () => ({
        mode: 'fixed', load: () => allowed ? { value: 'first' } : { error: 'forbidden' },
    }) }, { serviceId: 'a' });
    registerGraphSource(server, { resolve: () => ({
        mode: 'fixed', load: () => ({ value: 'second' }),
    }) }, { serviceId: 'b' });
    const client = new GraphSyncClient(connection, { serviceId: 'a' });
    onTestFinished(() => client.dispose());
    const first = watch(client, ref);
    await vi.waitFor(() => expect(first.last).toEqual([ready('first')]));
    first.dispose();
    allowed = false;
    const again = watch(client, ref);
    await vi.waitFor(() => expect(again.last).toEqual([{ kind: 'error', message: 'forbidden' }]));
    allowed = true;
    client.setConnection(connection);
    await vi.waitFor(() => expect(again.last).toEqual([ready('first')]));
    client.setConnection(connection, { serviceId: 'b' });
    expect(again.last).toEqual([{ kind: 'loading' }]);
    await vi.waitFor(() => expect(again.last).toEqual([ready('second')]));
    again.dispose();
    client.setConnection(connection, { serviceId: 'a' });
    const fromIdle = watch(client, ref);
    await vi.waitFor(() => expect(fromIdle.last).toEqual([ready('first')]));
});

it('limits UTF-8 frame bytes, reports oversized and failed reads and rejects an ACK of an unsent frame', async () => {
    const { server, connection } = peers();
    const graph = new ObservableGraph();
    const small = graph.fixed('small', () => 'a'.repeat(22));
    const large = graph.fixed('large', () => '\u20ac'.repeat(22));
    const failed = graph.fixed('failed', async () => { throw new Error('loader failed'); });
    registerGraphSource(server, graph);
    const frames: GraphFrame[] = [];
    const call = connection.get(graphSyncInterface).sync({ maxBytes: 128 }, { onMessage: f => frames.push(f) });
    await call.send({ through: 0, add: [small, large, failed, small].map(({ ref }, i) => ({ slot: i + 1, ref })) });
    await vi.waitFor(() => expect(frames.flatMap(frame => frame.updates)).toHaveLength(4));
    expect(frames.every(frame => Buffer.byteLength(JSON.stringify(frame)) <= 128)).toBe(true);
    expect(frames.flatMap(frame => frame.updates)).toEqual(expect.arrayContaining([
        expect.objectContaining({ slot: 1, snapshot: { data: 'a'.repeat(22), links: [] } }),
        { slot: 2, error: 'oversized' },
        { slot: 3, error: 'failed', detail: 'loader failed' },
        expect.objectContaining({ slot: 4, snapshot: { data: 'a'.repeat(22), links: [] } }),
    ]));
    const rejected = expect(call).rejects.toThrow(/acknowledgement/);
    await call.send({ through: frames.length + 1 });
    await rejected;
});

it('releases superseded readings only through the applied frame and stops watching on protocol failure', async () => {
    const { server, connection } = peers();
    const revision = observableValue('revision', 0);
    const reads: number[] = [], released: number[] = [];
    registerGraphSource(server, { resolve: () => ({ mode: 'live', read(reader) {
        const value = revision.read(reader);
        reads.push(value);
        return { value, lease: { dispose() { released.push(value); } } };
    } }) });
    const frames: GraphFrame[] = [];
    const call = connection.get(graphSyncInterface).sync({}, { onMessage: f => frames.push(f) });
    await call.send({ through: 0, add: [{ slot: 1, ref: graphRoot }] });
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    for (const next of [1, 2]) {
        revision.set(next, undefined);
        await vi.waitFor(() => expect(frames).toHaveLength(next + 1));
    }
    expect(released).toEqual([]);
    await call.send({ through: 2 });
    await vi.waitFor(() => expect(released).toEqual([0]));
    const rejected = expect(call).rejects.toThrow(/acknowledgement/);
    await call.send({ through: 1 });
    await rejected;
    expect(released.sort()).toEqual([0, 1, 2]);
    revision.set(3, undefined);
    expect(reads).toEqual([0, 1, 2]);
});

it('coalesces a stalled stream and resumes by exact suffix, confirmation or snapshot', async () => {
    const graph = new ObservableGraph();
    const text = observableValue('text', 'abc');
    let reads = 0;
    const ref = graph.live('head', r => { reads++; return { text: text.read(r) }; }, { field: 'text', epoch: () => 'e' }).ref;
    const { server, connection } = peers();
    registerGraphSource(server, graph);
    const frames: GraphFrame[] = [];
    const call = connection.get(graphSyncInterface).sync({ appendText: true }, { onMessage: f => frames.push(f) });
    const have = (text: string) => ({ hash: graphSnapshotHash({ data: { text }, links: [] }, 'text'), n: text.length });
    await call.send({ through: 0, add: [
        { slot: 1, ref, have: have('abc') }, { slot: 2, ref, have: have('a') },
        { slot: 3, ref, have: have('abd') },
    ] });
    await vi.waitFor(() => expect(frames[0]?.updates).toMatchObject([
        1, [2, 1, 3, 'bc'], { slot: 3, snapshot: { data: { text: 'abc' } } },
    ]));
    await call.send({ through: 1, drop: [2, 3] });
    for (let i = 1; i <= 20; i++) { text.set('abc' + 'x'.repeat(i), undefined); await tick(); }
    expect(frames).toHaveLength(5);
    expect(reads).toBe(5);
    await call.send({ through: 5 });
    await vi.waitFor(() => expect(frames[5]?.updates).toEqual([[1, 7, 23, 'x'.repeat(16)]]));
    expect(reads).toBe(6);
    await call.cancel();
    await call;
});

it('stages the entire frame, keeps verified bases on disconnect and rejects a bad second patch', async () => {
    const { server, connection } = peers();
    const ref = { mode: 'live' as const, id: 'other' };
    server.register(graphSyncInterface, {
        sync: async (_params, _context, stream) => {
            stream.onMessage(change => {
                if (change.add) void stream.send({ seq: 1, updates: change.add.map(({ slot }) => ({
                    slot, snapshot: { data: { text: 'a' }, links: [] }, append: { field: 'text', n: 1 },
                })) });
                if (change.through === 1) void stream.send({ seq: 2, updates: [[1, 1, 2, 'b'], [2, 1, 8, 'c']] });
            });
            await new Promise<void>(resolve => stream.signal.addEventListener('abort', () => resolve()));
            return {};
        },
    });
    const client = new GraphSyncClient(connection);
    const view = watch(client, graphRoot, ref);
    await vi.waitFor(() => expect(view.last[0]).toMatchObject({ kind: 'stale', message: expect.stringMatching(/append/) }));
    expect(JSON.stringify(view.frames)).not.toContain('"ab"');
    const next = peers();
    const graph = new ObservableGraph();
    for (const address of [graphRoot, ref]) graph.live(address.id, () => ({ text: 'az' }), { field: 'text', epoch: () => 'e' });
    registerGraphSource(next.server, graph);
    client.setConnection(next.connection);
    await vi.waitFor(() => expect(view.last).toEqual([ready({ text: 'az' }), ready({ text: 'az' })]));
    client.dispose();
});

it('routes nested mounts with colliding names and does not block live data on an asynchronous fixed load', async () => {
    const east = new ObservableGraph(), west = new ObservableGraph();
    let aborted = false;
    const slow = east.fixed('data', signal => new Promise<string>(resolve => {
        signal.addEventListener('abort', () => { aborted = true; resolve('late'); });
    }));
    east.live('root', () => ({ slow }));
    west.live('root', () => 'west');
    const { server, connection } = peers();
    registerGraphSource(server, composeObservableGraphs({ group: composeObservableGraphs({ east, west }) }));
    const client = new GraphSyncClient(connection);
    const eastRef = { mode: 'fixed' as const, id: 'group/east/data' };
    const blocked = watch(client, eastRef);
    const view = watch(client, { mode: 'live', id: 'group/east/root' }, { mode: 'live', id: 'group/west/root' });
    await vi.waitFor(() => expect(view.last).toMatchObject([
        { snapshot: { links: [{ at: ['slow'], to: eastRef }] } }, ready('west'),
    ]));
    blocked.dispose();
    await vi.waitFor(() => expect(aborted).toBe(true));
    client.dispose();
});
