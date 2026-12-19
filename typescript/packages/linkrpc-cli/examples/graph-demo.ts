import { ChannelConnector, LinkRpcConnection } from "@hediet/linkrpc";
import { hubFromConnection } from "@hediet/linkrpc/hub/client";
import { openHubChannel, requireHubEndpoint } from "@hediet/linkrpc/node";
import { GraphLink, ObservableGraph, graphRoot, registerGraphSource } from "@hediet/linkrpc-infra/graph";
import { observableFromEvent } from "@vscode/observables";

const endpoint = requireHubEndpoint();
const graph = new ObservableGraph();
const workspace = new GraphLink(graphRoot);
const framesPerSecond = 5;
const frameMs = 1000 / framesPerSecond;
const frame = observableFromEvent<number, void>(notify => {
    const interval = setInterval(notify, frameMs);
    return { dispose: () => clearInterval(interval) };
}, () => Math.floor(Date.now() / frameMs));

const words = ("Watching a live response sends only the new words. Expand history to read an immutable page, " +
    "or open the tool to fetch its output. The workspace links to the other running chats. " +
    "This synthetic response starts over when it reaches the end.").split(" ");
const chats = Array.from({ length: 100 }, (_, index) => {
    const id = index + 1;
    const tool = graph.fixed(`result/${id}`, () => ({ exitCode: 0, output: `All checks passed for chat ${id}.` }));
    const history = graph.fixed(`history/${id}`, () => ({ request: "Run the checks.", tool }));
    return graph.live(`chat/${id}`, reader => ({
        session: id,
        text: words.slice(0, (frame.read(reader) + index) % words.length + 1).join(" "),
        history, tool, workspace,
    }), {
        field: "text",
        epoch: reader => String(Math.floor((frame.read(reader) + index) / words.length)),
    });
});
const running = graph.live("running", () => Object.fromEntries(chats.map((chat, i) => [`Chat ${i + 1}`, chat])));
const stats = graph.live("stats", reader => ({
    running: chats.length, tokensPerSecond: chats.length * framesPerSecond, time: new Date(frame.read(reader) * frameMs).toISOString(),
}));
graph.live("root", () => ({ title: "Synthetic agent workspace", response: chats[0], stats, running }));

const server = ChannelConnector.expBackoff(() => openHubChannel({ endpoint })).keepConnected(async ({ channel }) => {
    const connection = new LinkRpcConnection(channel);
    channel.onClose(() => connection.close());
    const hub = hubFromConnection(connection);
    const { grantedServiceIdNamespace } = await hub.getConnectionInfo();
    if (!grantedServiceIdNamespace) throw new Error("The Hub did not grant a service namespace.");
    const serviceId = `${grantedServiceIdNamespace}/graph-demo`;
    registerGraphSource(connection, graph, { serviceId, maxUpdatesPerSecond: framesPerSecond });
    connection.enableReflection({ serviceId });
    await hub.registerServiceIdNamespace(serviceId);
    console.log(`Serving linkrpc.graph at ${serviceId}`);
});
process.once("SIGINT", server.stop);
process.once("SIGTERM", server.stop);
await server.done;
