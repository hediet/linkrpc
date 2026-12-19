// Run with `node --expose-gc test/graphStress.ts` after building the workspace packages.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { LinkRpcConnection, WebSocketTransport } from '@hediet/linkrpc/node';
import { GraphSyncClient, ObservableGraph, registerGraphSource } from '@hediet/linkrpc-infra/graph';
import { autorun, observableValue } from '@vscode/observables';
import { WebSocket, WebSocketServer } from 'ws';

const seconds = 10, seed = 'x'.repeat(8192);
const visible = Array.from({ length: 20 }, (_, i) => 5 * i + 2);

async function until(condition: () => boolean) {
    const deadline = performance.now() + 5000;
    while (!condition()) {
        if (performance.now() >= deadline) throw new Error('Graph stress run timed out');
        await wait(1);
    }
}

async function run(maxUpdatesPerSecond?: number) {
    const path = '/' + randomUUID();
    const listener = new WebSocketServer({ host: '127.0.0.1', port: 0, path, perMessageDeflate: false });
    await once(listener, 'listening');
    const address = listener.address();
    assert(address && typeof address !== 'string');
    const opened = once(listener, 'connection');
    const peer = new WebSocket(`ws://127.0.0.1:${address.port}${path}`, { perMessageDeflate: false });
    const [[host, request]]: [[WebSocket, IncomingMessage], unknown] = await Promise.all([
        opened.then(([ws, req]): [WebSocket, IncomingMessage] => [ws, req]), once(peer, 'open'),
    ]);
    let up = 0, down = 0;
    host.on('message', () => up++);
    peer.on('message', () => down++);
    const server = LinkRpcConnection.fromTransport(new WebSocketTransport(host, () => server.close()));
    const connection = LinkRpcConnection.fromTransport(new WebSocketTransport(peer, () => connection.close()));
    const graph = new ObservableGraph();
    const sessions = Array.from({ length: 10_000 }, (_, i) => ({ id: i, running: i < 100 }));
    let rootReads = 0, toolReads = 0;
    graph.live('root', () => { rootReads++; return sessions.slice(0, 50); });
    const tool = graph.fixed('tool', () => { toolReads++; return 'x'.repeat(65536); });
    const streams = sessions.filter(s => s.running).map(({ id }) => {
        const text = observableValue(`head/${id}`, seed);
        const stream = { text, reads: 0, sent: new Array<number>() };
        const head = graph.live(`head/${id}`, reader => {
            stream.reads++;
            return { text: text.read(reader), tool };
        }, { field: 'text', epoch: () => 'initial' });
        return { stream, head };
    });
    const registration = registerGraphSource(server, graph, { maxUpdatesPerSecond });
    const client = new GraphSyncClient(connection);
    const heads = visible.map(i => client.observe(streams[i]!.head.ref));
    const applied = Array<number>(heads.length).fill(0);
    const batches: { at: number; tokens: number }[] = [], latency: number[] = [];
    let error: string | undefined;
    const watch = autorun(reader => {
        const now = performance.now();
        let count = 0;
        for (const [slot, cell] of heads.entries()) {
            const state = cell.read(reader);
            if (state.kind === 'error' || state.kind === 'stale') error = state.message ?? 'stale';
            if (state.kind !== 'ready') continue;
            const data = state.snapshot.data;
            if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.text !== 'string') {
                error = 'Not a head';
                continue;
            }
            const n = (data.text.length - seed.length) / 8;
            while (applied[slot]! < n) {
                latency.push(now - streams[visible[slot]!]!.stream.sent[applied[slot]!++]!);
                count++;
            }
        }
        if (count) batches.push({ at: now, tokens: count });
    });
    try {
        await until(() => up >= 3 || error !== undefined); // sync request, interest, initial ACK
        assert.equal(error, undefined);
        assert.equal(down, 1);
        assert.deepEqual(streams.flatMap(({ stream }, i) => stream.reads ? [i] : []), visible);
        global.gc?.();
        const heap = process.memoryUsage().heapUsed;
        const { bytesRead, bytesWritten } = request.socket;
        const cpu = process.cpuUsage(), start = performance.now();
        await Promise.all(streams.map(async ({ stream }, i) => {
            for (let second = 0; second < seconds; second++) {
                await wait(Math.max(0, start + second * 1000 + 10 * i + 5 - performance.now()));
                stream.sent.push(performance.now());
                stream.text.set(stream.text.get() + String(100 * second + i).padStart(8, '0'), undefined);
            }
        }));
        await until(() => (latency.length === seconds * 20 && up === batches.length + 3) || error !== undefined);
        const elapsedMs = performance.now() - start, usage = process.cpuUsage(cpu);
        global.gc?.();
        const heapChange = process.memoryUsage().heapUsed - heap;
        assert.equal(error, undefined);
        assert.equal(down - 1, batches.length);
        const gaps = batches.slice(1).map(({ at }, i) => at - batches[i]!.at);
        if (maxUpdatesPerSecond) {
            assert.equal(batches.length, maxUpdatesPerSecond * seconds);
            assert(batches.every(b => b.tokens > 1), 'Expected coalesced frames');
        }
        assert.equal(rootReads + toolReads, 0);
        for (const [i, { stream }] of streams.entries()) {
            assert.equal(stream.sent.length, seconds);
            assert.equal(stream.reads, visible.includes(i) ? seconds + 1 : 0);
        }
        for (const [slot, cell] of heads.entries()) {
            const state = cell.get();
            assert(state.kind === 'ready');
            assert.deepEqual(state.snapshot.data, { text: streams[visible[slot]!]!.stream.text.get(), tool: null });
        }
        latency.sort((a, b) => a - b);
        const result = {
            hz: maxUpdatesPerSecond ?? 'uncapped', elapsedMs, cpuMs: (usage.user + usage.system) / 1000, heapChange,
            up: request.socket.bytesRead - bytesRead, down: request.socket.bytesWritten - bytesWritten,
            batches: batches.length, tokens: latency.length, minGapMs: Math.min(...gaps), maxGapMs: Math.max(...gaps),
            minBatch: Math.min(...batches.map(b => b.tokens)), maxBatch: Math.max(...batches.map(b => b.tokens)),
            p50Ms: latency[99], p95Ms: latency[189], maxMs: latency.at(-1),
            rootReads, toolReads, hiddenReads: streams.reduce((n, { stream }, i) => n + (visible.includes(i) ? 0 : stream.reads), 0),
        };
        watch.dispose();
        await until(() => up === batches.length + 4);
        for (const { stream } of streams) stream.text.set('after-dispose', undefined);
        await wait(350);
        assert.equal(down - 1, batches.length);
        assert.equal(streams.reduce((total, { stream }) => total + stream.reads, 0), (seconds + 1) * visible.length);
        return result;
    } finally {
        watch.dispose();
        client.dispose();
        registration.dispose();
        connection.close();
        server.close();
        for (const socket of listener.clients) socket.terminate();
        await new Promise<void>((resolve, reject) => listener.close(err => err ? reject(err) : resolve()));
    }
}

console.log(JSON.stringify({ seconds, sessions: 10000, producers: 100, visible: visible.length,
    samples: [await run(), await run(3)] }, null, 2));
