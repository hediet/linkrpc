import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { JsonRpcMessage } from '../protocol/jsonRpc';
import { NdjsonTransport } from './ndjsonTransport';

describe('NdjsonTransport', () => {
    it('reassembles lines split across chunks and multiple lines in one chunk', () => {
        const input = new PassThrough();
        const output = new PassThrough();
        const transport = new NdjsonTransport(input, output);
        const received: JsonRpcMessage[] = [];
        transport.setListener((m) => received.push(m));

        input.write('{"jsonrpc":"2.0","id":1');
        input.write(',"result":{"ok":true}}\n\nnot-json\n{"jsonrpc":"2.0","id":2,"result":"two"}\n{"jsonrpc":"2.0","id":3');
        input.write(',"result":"three"}\n');

        expect(received).toEqual([
            { jsonrpc: '2.0', id: 1, result: { ok: true } },
            { jsonrpc: '2.0', id: 2, result: 'two' },
            { jsonrpc: '2.0', id: 3, result: 'three' },
        ]);
        transport.dispose();
    });

    it('handles large multi-chunk lines in linear time without O(N^2) rescanning', () => {
        const input = new PassThrough();
        const output = new PassThrough();
        const transport = new NdjsonTransport(input, output);
        const received: JsonRpcMessage[] = [];
        transport.setListener((m) => received.push(m));

        const chunkSize = 65_536;
        const payload = 'a'.repeat(16 * 1024 * 1024);
        const line = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { data: payload } }) + '\n';

        const start = performance.now();
        for (let offset = 0; offset < line.length; offset += chunkSize) {
            input.write(line.slice(offset, offset + chunkSize));
        }
        const elapsedMs = performance.now() - start;

        expect(received).toHaveLength(1);
        expect((received[0] as { result: { data: string } }).result.data.length).toBe(payload.length);
        expect(elapsedMs).toBeLessThan(2000);
        transport.dispose();
    });

    it('stops delivering remaining lines in a chunk when disposed by listener', () => {
        const input = new PassThrough();
        const output = new PassThrough();
        const transport = new NdjsonTransport(input, output);
        const received: JsonRpcMessage[] = [];
        transport.setListener((m) => {
            received.push(m);
            transport.dispose();
        });

        input.write('{"jsonrpc":"2.0","id":1,"result":1}\n{"jsonrpc":"2.0","id":2,"result":2}\n');

        expect(received).toEqual([{ jsonrpc: '2.0', id: 1, result: 1 }]);
    });
});
