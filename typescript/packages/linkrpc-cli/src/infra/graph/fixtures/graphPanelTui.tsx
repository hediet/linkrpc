import type { ViewOpenContext } from "../../../views/types";
import { runViewTui } from "../../../views/runViewTui";
import type { GraphTarget } from "../inspectGraph";
import { GraphObjectCache } from "../inspectGraphModel";
import { GraphExplorerModel } from "../inspectGraphView";
import { GraphSession } from "../session";
import { render } from "ink";
import { LinkRpcConnection, TransportPair } from "@hediet/linkrpc";
import { graphSyncInterface, ObservableGraph, registerGraphSource } from "@hediet/linkrpc-infra/graph";
import { connectViaTransport } from "@hediet/linkrpc-client-internal";
import { App } from "../../../ui/App";
import { UiModel } from "../../../ui/UiModel";
import { dispatchViewKey } from "../../../views/commands";

// Standalone terminal fixture: no endpoint or background watch is required.
const root = { kind: "workspace", id: "workspace-v1" };
const alpha = { kind: "session", id: "alpha-v1" };
const missing = { kind: "message", id: "message-v1" };
const cache = new GraphObjectCache();
cache.put([
    { ref: root, value: {
        title: "Agent workspace", sessions: [alpha], pending: missing,
        ...Object.fromEntries(Array.from({ length: 24 }, (_, index) => [`metric${index}`, index])),
    } },
    { ref: alpha, value: { title: "CLI visual restoration", status: "running", workspace: root } },
]);
const loader = { cache, setExpanded: async () => {
    await new Promise(resolve => setTimeout(resolve, 100));
    cache.put([{ ref: missing, value: { text: "Loaded on demand" } }]);
} };
const target = {
    serviceId: "local", interfaceId: graphSyncInterface.info.id, root: "workspace", watchMethod: "sync",
    paramsArgument: { schema: { type: "object", additionalProperties: true } },
} satisfies GraphTarget;
const session = new GraphSession({} as ViewOpenContext, [target]);
session.update({ active: true, model: new GraphExplorerModel(root, loader), version: 3, params: '{"list":"sessions"}' });
if (process.argv.includes("--integrated")) await integrated();
else await runViewTui(session);

async function integrated(): Promise<void> {
    const graph = new ObservableGraph();
    const item = graph.live("alpha", () => ({ title: "CLI visual restoration", status: "running" }));
    const body = graph.fixed("message", () => ({ text: "Loaded on demand" }));
    graph.live("root", () => ({ title: "Agent workspace", sessions: [item], pending: body }));
    const pair = new TransportPair();
    const server = LinkRpcConnection.fromTransport(pair.b);
    registerGraphSource(server, graph);
    server.enableReflection();
    const client = connectViaTransport(pair.a);
    const model = new UiModel(client.channel);
    const instance = render(<App model={model} />, { exitOnCtrlC: false });
    try {
        const listings = await model.servicesPromise.promise;
        const selected = listings.find(value => value.interfaceId === graphSyncInterface.info.id)!;
        model.selection.set({ ...selected, methodName: undefined }, undefined);
        model.focusColumn(1);
        model.views.tab.set("graph", undefined);
        while (!model.views.session.get()) await new Promise(resolve => setTimeout(resolve, 5));
        dispatchViewKey(model.views.session.get()!, { input: "", name: "return" });
        await instance.waitUntilExit();
    } finally {
        instance.unmount(); model.dispose();
        await model.views.waitForIdle();
        client.close(); server.close();
        session.dispose();
    }
}
