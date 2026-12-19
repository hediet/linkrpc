import { LinkRpcConnection, TransportPair, type InterfaceClient } from '@hediet/linkrpc';
import {
    GraphQuery, GraphSyncClient, ObservableGraph, graphRoot, graphSyncInterface, registerGraphSource,
    type GraphFrame,
} from '@hediet/linkrpc-infra/graph';
import { z } from 'zod';

function assertClientTypes(client: InterfaceClient<typeof graphSyncInterface>) {
    const query = new GraphQuery('search', z.object({ text: z.string() }));
    const call = client.sync({ patchJson: true }, {
        onMessage: frame => { const exact: GraphFrame = frame; void exact; },
    });
    void call.send({ through: 0, add: [{ slot: 1, ref: query.ref({ text: 'test' }) }] });
    // @ts-expect-error the query's parameter type survives declaration emit
    query.ref({ text: 42 });
    // @ts-expect-error acknowledgements are numeric
    void call.send({ through: '1' });
}
void assertClientTypes;

export async function runGraphClientBoundaryFixture() {
    const pair = new TransportPair();
    const server = LinkRpcConnection.fromTransport(pair.a);
    const connection = LinkRpcConnection.fromTransport(pair.b);
    const fetched: string[] = [];
    const graph = new ObservableGraph();
    const child = graph.fixed('child', () => { fetched.push('child'); return 'value'; });
    graph.live('root', () => { fetched.push('root'); return { child }; });
    const registration = registerGraphSource(server, graph);
    const client = new GraphSyncClient(connection);
    try {
        const beforeAcquire = fetched.length;
        const root = await client.readOnce(graphRoot);
        await client.readOnce(root.links[0]!.to);
        return { beforeAcquire, fetched };
    } finally {
        client.dispose();
        registration.dispose();
        connection.close();
        server.close();
    }
}
