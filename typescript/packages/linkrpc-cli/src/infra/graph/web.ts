import type { IRequestSender } from "@hediet/linkrpc";
import { connectWebSocketTransport, LinkRpcConnection } from "@hediet/linkrpc/web";
import { GraphSyncClient, type GraphAddress, type GraphCollectionState, type GraphState, type GraphSyncMessage } from "@hediet/linkrpc-infra/graph";
import { runOnChange, type IObservable } from "@vscode/observables";

export type { GraphCollectionState, GraphState, GraphSyncMessage };
export { graphAddressKey, readGraphPage } from "@hediet/linkrpc-infra/graph";
type Trace = (message: Readonly<GraphSyncMessage>) => void;

/** Keep the transport and the graph runtime together, independent of the editor's observable library. */
export async function openGraph(endpoint: string, serviceId: string, token: string, signal: AbortSignal, trace?: Trace) {
    const stop = new AbortController();
    const lifetime = AbortSignal.any([signal, stop.signal]);
    const client = new GraphSyncClient(undefined, { serviceId, trace });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 250;
    lifetime.addEventListener("abort", () => clearTimeout(timer), { once: true });

    function retry() {
        if (lifetime.aborted) return;
        timer = setTimeout(() => void connect().catch(error => {
            if (lifetime.aborted) return;
            console.warn("Graph reconnect failed", error);
            retry();
        }), delay);
        delay = Math.min(8000, delay * 2);
    }

    async function connect() {
        let connection: LinkRpcConnection | undefined;
        const transport = await connectWebSocketTransport(endpoint, { token, signal: lifetime, onClose() {
            if (!connection) return; // A failed handshake is handled by the caller.
            connection.close();
            retry();
        } });
        lifetime.throwIfAborted();
        connection = LinkRpcConnection.fromTransport(transport);
        client.setConnection(connection);
        delay = 250;
    }
    try {
        await connect();
        return graphSession(client, () => stop.abort());
    } catch (error) {
        stop.abort();
        client.dispose();
        throw error;
    }
}

/** The document host owns the transport and the inbound handler. Only borrow its signed sender. */
export function openHubGraph<TContext>(sender: IRequestSender<TContext>, serviceId: string, trace?: Trace) {
    return graphSession(new GraphSyncClient(new LinkRpcConnection(sender), { serviceId, trace }));
}

function cell<T>(state: IObservable<T>) {
    return {
        get: (): T => state.get(),
        onChange: (notify: () => void): { dispose(): void } => runOnChange(state, notify),
    };
}

function graphSession(client: GraphSyncClient, close?: () => void) {
    return {
        cell(address: GraphAddress) {
            return cell(client.observe(address));
        },
        collection(address: GraphAddress) {
            const list = client.collection(address);
            return {
                ...cell(list.state),
                observeRange: (start: number, count?: number) => list.observeRange(start, count),
                loadMore: (count: number) => list.loadMore(count),
                dispose: list.dispose,
            };
        },
        dispose() {
            client.dispose();
            close?.();
        },
    };
}
