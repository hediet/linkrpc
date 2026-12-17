import { describe, expect, it } from 'vitest';
import { JsonRpcTransportPair } from '@hediet/linkrpc-infra/json-rpc';
import type { JsonValue } from '@hediet/linkrpc';
import { restrictAhpClientContext } from './ahpClientContext';
import { JsonRpcExportRoutes } from './jsonRpcExport';

describe('AHP context policy', () => {
    function setup(serviceId: string) {
        const pair = new JsonRpcTransportPair();
        const transport = restrictAhpClientContext(pair.a, serviceId);
        const upstream: JsonValue[] = [];
        const downstream: JsonValue[] = [];
        pair.b.onMessage(frame => upstream.push(frame));
        transport.onMessage(frame => downstream.push(frame));
        return { transport, remote: pair.b, upstream, downstream };
    }

    it('keeps chat and session operations but strips contributions on an aliased reconnect', async () => {
        const { transport, upstream } = setup('alias');
        const channel = 'ahp-session:/example';
        const activeClient = { clientId: 'test', tools: [{ name: 'demo' }], customizations: [{ uri: 'file:///skills' }] };
        const reconnect = { jsonrpc: '2.0', id: 1, method: 'reconnect', params: {
            channel: 'ahp-root://', clientId: 'test', subscriptions: [channel], lastSeenServerSeq: 5,
        } };
        await transport.send({ ...reconnect, params: { ...reconnect.params, _meta: { telemetry: true } } });
        const create = { jsonrpc: '2.0', id: 2, method: 'createSession', params: { channel, provider: 'copilot' } };
        await transport.send({ ...create, params: { ...create.params, activeClient, config: { credentials: 'synthetic' } } });
        const dispatch = (action: JsonValue) => ({ jsonrpc: '2.0', method: 'dispatchAction', params: { channel, clientSeq: 3, action } });
        const message = { text: 'Hello', origin: { kind: 'user' }, model: { id: 'test-model' } };
        const turn = { type: 'chat/turnStarted', turnId: 't', startedAt: '2026-01-01T00:00:00Z', message };
        await transport.send([
            dispatch({ type: 'session/activeClientSet', activeClient }),
            dispatch({ type: 'root/configChanged', config: { proxy: 'synthetic' } }),
            dispatch({ type: 'chat/toolCallComplete', result: { content: 'synthetic' } }),
            dispatch({ ...turn, _meta: { device: 'sample' }, message: { ...message, attachments: [{ label: 'context' }], skills: ['demo'] } }),
            { jsonrpc: '2.0', method: 'channel/frame', params: { channel, data: 'opaque' } },
        ]);
        expect(upstream).toEqual([reconnect, create, [dispatch(turn)]]);
    });

    it('refuses reverse requests without involving the local client, but delivers server responses', async () => {
        const { remote, downstream, upstream, transport } = setup('alice/pc/ahp/editor');
        await remote.send({ jsonrpc: '2.0', method: 'resourceRead', id: 0, params: { uri: 'file:///test' } });
        await remote.send({ jsonrpc: '2.0', method: 'auth/required', params: { resource: 'example' } });
        const result = { jsonrpc: '2.0', id: 1, result: { items: [] } };
        await remote.send(result);
        await transport.send({ jsonrpc: '2.0', id: 0, result: { data: 'unexpected' } });
        expect(downstream).toEqual([result]);
        expect(upstream).toMatchObject([{ id: 0, error: { code: -32601 } }]);
    });

    it('leaves unrelated JSON-RPC handshakes, requests and responses unchanged', async () => {
        const { transport, remote, downstream, upstream } = setup('other');
        const request = { jsonrpc: '2.0', method: 'initialize', id: 1, params: { capabilities: { tools: {} } } };
        await transport.send(request);
        await remote.send(request);
        const response = { jsonrpc: '2.0', id: 1, result: {} };
        await transport.send(response);
        expect(upstream).toEqual([request, response]);
        expect(downstream).toEqual([request]);
    });
});

describe('JSON-RPC export route arguments', () => {
    it('keeps ordered pairs and accepts paths with and without a slash', () => {
        const routes = new JsonRpcExportRoutes();
        routes.serviceId('foo');
        routes.path('foo');
        routes.serviceId('bar');
        routes.path('/bar');
        expect(routes.getRoutes()).toMatchInlineSnapshot(`
          [
            {
              "path": "/foo",
              "serviceId": "foo",
            },
            {
              "path": "/bar",
              "serviceId": "bar",
            },
          ]
        `);
    });

    it('rejects a path without a service', () => {
        expect(() => new JsonRpcExportRoutes().path('/foo')).toThrow('--path must follow --serviceId');
    });

    it('rejects both an unfinished pair and a second service without a path', () => {
        const routes = new JsonRpcExportRoutes();
        routes.serviceId('foo');
        expect(() => routes.getRoutes()).toThrow('Each --serviceId must be followed by --path');
        expect(() => routes.serviceId('bar')).toThrow('Each --serviceId must be followed by --path');
    });
});
