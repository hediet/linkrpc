import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { preProcessFile } from "typescript";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
    directoryInterface, InMemoryManagedIdentity, InMemoryManagedIdentityStorage,
    JsonRpcChannel, LinkRpcConnection, registerIdentityOnOverlay, TransportPair,
} from "@hediet/linkrpc";
import { createManagedSigningChannel } from "@hediet/linkrpc/hub/common";
import { connectNdjson, startEndpoint } from "@hediet/linkrpc/node";
import { mintCapability, registerHubAccessService, withForwardedCallGate } from "@hediet/linkrpc-hub/hub/server";
import { toSignedPermissions } from "@hediet/linkrpc-infra/approval";
import {
    GraphLink, GraphPage, GraphQuery, graphRoot, graphSyncInterface, ObservableGraph, registerGraphSource,
} from "@hediet/linkrpc-infra/graph";
import { observableValue } from "@vscode/observables";
import { connectViaTransport } from "@hediet/linkrpc-client-internal";
import { graphView } from "../infra/graph/contribution";
import { resolveViewSelection } from "../views/discovery";
import { GraphSession } from "../infra/graph/session";
import { openGraph, openHubGraph } from "../infra/graph/web";

describe("reflected graph view wire integration", () => {
    it("packages the remote graph viewer without local dependencies or extra chunks", () => {
        function imports(file: string) {
            const source = readFileSync(new URL(`../../dist/${file}`, import.meta.url), "utf8");
            return preProcessFile(source, true, true).importedFiles.map(ref => ref.fileName);
        }
        expect(imports("graph-web.js")).toEqual([]);
        expect(imports("graph-web.d.ts").filter(name => !name.startsWith("https://"))).toEqual([]);
    });

    it("discovers only the unversioned graph and reads presentation separately from JSON", async () => {
        const pair = new TransportPair();
        const server = LinkRpcConnection.fromTransport(pair.b);
        const client = connectViaTransport(pair.a);
        const graph = new ObservableGraph(ref => ref.kind === "tool"
            ? { mode: "fixed", load: () => ({ value: { displayName: "Read file" } }) } : undefined);
        graph.live("root", () => ({ child: new GraphLink({ mode: "fixed", kind: "tool", id: "x" }) }));
        const registration = registerGraphSource(server, graph, {
            serviceId: "demo", presentation: { rules: { tool: { label: [{ path: ["displayName"] }] } } },
        });
        const methods: string[] = [];
        (server.channel as JsonRpcChannel).setWireMessageObserver((_direction, message) => {
            if ("method" in message) methods.push(message.method);
        });
        server.enableReflection();
        try {
            const context = await resolveViewSelection(client.channel, graphView, { service: "demo" });
            expect(JSON.parse(await graphView.open(context, { mode: "roots", json: true }))).toMatchObject([
                { interfaceId: graphSyncInterface.info.id, root: "workspace" },
            ]);
            expect(JSON.parse(await graphView.open(context, { json: true }))).toMatchObject({ child: { $missing: true } });
            expect(methods).toContain("demo::linkrpc.graph::sync");
            expect(methods).not.toContain("demo::linkrpc.graph.presentation::get");
            expect(await graphView.open(context, { depth: 1 })).toContain("$.child → fixed:tool:x  Read file");
            expect(methods).toContain("demo::linkrpc.graph.presentation::get");
        } finally { registration.dispose(); client.close(); server.close(); }
    });

    it("opens bookmarks without the root, follows only selected links and streams JSON updates", async () => {
        const graph = new ObservableGraph();
        const text = observableValue("head", "hello");
        const head = graph.live("chat/one", r => ({ text: text.read(r) }), { field: "text", epoch: () => "turn" });
        const body = vi.fn(() => "large");
        const tool = graph.fixed("tool", body);
        const root = vi.fn(() => ({ head, tool, ordinary: { kind: "fixed", id: "tool" } }));
        graph.live("root", root);
        const pair = new TransportPair();
        const server = LinkRpcConnection.fromTransport(pair.b);
        const client = connectViaTransport(pair.a);
        const registration = registerGraphSource(server, graph);
        server.enableReflection();
        try {
            const context = await resolveViewSelection(client.channel, graphView, { interface: graphSyncInterface.info.id });
            expect(JSON.parse(await graphView.open(context, { at: "chat/one", json: true }))).toEqual({ text: "hello" });
            expect(root).not.toHaveBeenCalled();
            const frames: unknown[] = [];
            let stop!: () => void;
            const stopped = new Promise<void>(resolve => { stop = resolve; });
            const opened = graphView.open(context, { mode: "watch", json: true, path: "/head/@", stop: stopped,
                emit: (line: string) => { frames.push(JSON.parse(line)); } });
            try {
                await vi.waitFor(() => expect(frames).toHaveLength(1));
                text.set("hello!", undefined);
                await vi.waitFor(() => expect(frames).toHaveLength(2));
                expect(frames[1]).toMatchObject({
                    head: { text: "hello!" }, tool: { $missing: true }, ordinary: { kind: "fixed", id: "tool" },
                });
                expect(root).toHaveBeenCalledTimes(1);
                expect(body).not.toHaveBeenCalled();
            } finally { stop(); await opened; }
            expect(JSON.parse(await graphView.open(context, { at: "fixed:tool", json: true }))).toBe("large");
        } finally { registration.dispose(); client.close(); server.close(); }
    });

    it("binds --params to a query and distinguishes simultaneous results in the tree", async () => {
        const search = new GraphQuery("search", z.strictObject({ query: z.string() }));
        const graph = new ObservableGraph(ref => search.resolve(ref, (_, p) => ({ result: p.query })));
        graph.live("root", () => ["one", "two"].map(query => new GraphLink(search.ref({ query }))));
        const pair = new TransportPair();
        const server = LinkRpcConnection.fromTransport(pair.b);
        const client = connectViaTransport(pair.a);
        const registration = registerGraphSource(server, graph);
        server.enableReflection();
        try {
            const context = await resolveViewSelection(client.channel, graphView, { interface: graphSyncInterface.info.id });
            const open = async (options: object) => JSON.parse(await graphView.open(context, { json: true, ...options }));
            expect(await open({ at: "live:search", params: '{"query":"test"}' })).toEqual({ result: "test" });
            expect(await open({ depth: 1 })).toEqual([{ result: "one" }, { result: "two" }]);
            await expect(open({ at: "search", params: '{"query":5}' })).rejects.toThrow(/Invalid parameters/);
            await expect(open({ at: "fixed:search", params: "{}" })).rejects.toThrow(/Only live/);
        } finally { registration.dispose(); client.close(); server.close(); }
    });

    it("cancels a pending first read and reports a watch failure after the first value", async () => {
        const graph = new ObservableGraph();
        const available = observableValue("available", true);
        graph.live("root", reader => {
            if (!available.read(reader)) throw new Error("Source unavailable");
            return "ready";
        });
        const cancelled = vi.fn();
        let stop!: () => void;
        const stopped = new Promise<void>(resolve => { stop = resolve; });
        graph.fixed("pending", signal => new Promise<null>(resolve => {
            signal.addEventListener("abort", () => { cancelled(); resolve(null); });
            stop();
        }));
        const pair = new TransportPair();
        const server = LinkRpcConnection.fromTransport(pair.b);
        const client = connectViaTransport(pair.a);
        const registration = registerGraphSource(server, graph);
        server.enableReflection();
        try {
            const context = await resolveViewSelection(client.channel, graphView, { service: "" });
            await graphView.open(context, { at: "fixed:pending", stop: stopped });
            await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
            const emit = vi.fn(() => queueMicrotask(() => available.set(false, undefined)));
            await expect(graphView.open(context, { mode: "watch", json: true, emit })).rejects.toThrow("Source unavailable");
            expect(emit).toHaveBeenCalledExactlyOnceWith('"ready"');
        } finally { registration.dispose(); client.close(); server.close(); }
    });

    it("streams ordered rows through an exact path without fetching item bodies", async () => {
        const graph = new ObservableGraph();
        const read = vi.fn(() => "large");
        const turn = graph.fixed("turn", read);
        const lines: unknown[] = [];
        const more = vi.fn(() => {
            expect(lines).toHaveLength(2);
            return new GraphPage([["1", "oldest"]]);
        });
        const next = graph.fixed("next", more);
        const turns = graph.live("rows", () => new GraphPage([["10", { turn }], ["2", "second"]], { next }));
        graph.live("root", () => ({ turns }));
        const pair = new TransportPair();
        const server = LinkRpcConnection.fromTransport(pair.b);
        const client = connectViaTransport(pair.a);
        const registration = registerGraphSource(server, graph);
        server.enableReflection();
        try {
            const context = await resolveViewSelection(client.channel, graphView, { service: "" });
            const open = (options: object) => graphView.open(context, {
                mode: "items", json: true, emit: (line: string) => lines.push(JSON.parse(line)), ...options,
            });
            await open({ path: "/turns/@" });
            expect(lines).toEqual([
                { key: "10", value: { turn: { $ref: "fixed:turn", $missing: true } } },
                { key: "2", value: "second" }, { key: "1", value: "oldest" },
            ]);
            await expect(open({ at: "live:rows", maxRounds: 1 })).rejects.toThrow(/max-rounds/);
            expect(more).toHaveBeenCalledTimes(1);
            await expect(open({ path: "/turns" })).rejects.toThrow(/No collection/);
            await expect(open({ path: "/*/@" })).rejects.toThrow(/without wildcards/);
            expect(read).not.toHaveBeenCalled();
        } finally { registration.dispose(); client.close(); server.close(); }
    });

    it("observes an expanded TUI branch and drops it again on collapse", async () => {
        const graph = new ObservableGraph();
        const text = observableValue("head", "first");
        let reads = 0;
        const head = graph.live("head", reader => { reads++; return text.read(reader); });
        graph.live("root", () => head);
        const pair = new TransportPair();
        const server = LinkRpcConnection.fromTransport(pair.b);
        const client = connectViaTransport(pair.a);
        const registration = registerGraphSource(server, graph);
        server.enableReflection();
        let session: GraphSession | undefined;
        try {
            const context = await resolveViewSelection(client.channel, graphView, { service: "" });
            const tab = graphView.createSession(context);
            if (!(tab instanceof GraphSession)) throw new Error("Expected graph session");
            session = tab;
            tab.start();
            const model = () => tab.state.get().model!;
            await vi.waitFor(() => expect(model()?.lines[1]).toMatchObject({ loaded: false, expanded: false }));
            expect(reads).toBe(0);
            model().select(1);
            expect(model().selectedIndex).toBe(1);
            await model().expandSelected();
            await vi.waitFor(() => expect(model().lines[2]?.text).toContain("first"));
            text.set("second", undefined);
            await vi.waitFor(() => expect(model().lines[2]?.text).toContain("second"));
            model().select(2);
            expect(model().selectedIndex).toBe(2);
            model().collapseSelected();
            model().collapseSelected();
            await vi.waitFor(() => expect(model().lines[1]).toMatchObject({ loaded: false, expanded: false }));
            text.set("hidden", undefined);
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(reads).toBe(2);
        } finally { await session?.disposeAsync(); registration.dispose(); client.close(); server.close(); }
    });

    it("keeps an open TUI path when its linked version changes, without opening collapsed siblings", async () => {
        const graph = new ObservableGraph();
        const first = graph.fixed("first", () => ({ name: "before" }));
        const second = graph.fixed("second", () => ({ name: "after" }));
        const hidden = vi.fn(() => "large");
        const tool = graph.fixed("tool", hidden);
        const link = observableValue("version", first);
        graph.live("root", reader => ({ "a/b": [link.read(reader), tool] }));
        const pair = new TransportPair();
        const server = LinkRpcConnection.fromTransport(pair.b);
        const client = connectViaTransport(pair.a);
        const registration = registerGraphSource(server, graph);
        server.enableReflection();
        try {
            const context = await resolveViewSelection(client.channel, graphView, { service: "" });
            const tab = graphView.createSession(context);
            if (!(tab instanceof GraphSession)) throw new Error("Expected graph session");
            try {
                tab.start();
                const model = () => tab.state.get().model!;
                await vi.waitFor(() => expect(model()?.lines[1]?.key).toBe('$["a/b"][0]'));
                model().select(1);
                await model().expandSelected();
                await vi.waitFor(() => expect(model().lines[2]?.text).toContain("before"));
                model().select(2);
                link.set(second, undefined);
                await vi.waitFor(() => expect(model().lines[2]?.text).toContain("after"));
                expect(model().selectedKey).toBe('$["a/b"][0].name');
                expect(hidden).not.toHaveBeenCalled();
            } finally { await tab.disposeAsync(); }
        } finally { registration.dispose(); client.close(); server.close(); }
    });

    it("handles escaped paths, aliases and cycles while leaving other addresses closed", async () => {
        const graph = new ObservableGraph();
        const body = vi.fn(() => "contents");
        const page = graph.fixed("page", body);
        const row = graph.live("row", () => ({ "a/b": page, parent: new GraphLink(graphRoot) }));
        graph.live("root", () => ({ rows: [row, row] }));
        const pair = new TransportPair();
        const server = LinkRpcConnection.fromTransport(pair.b);
        const client = connectViaTransport(pair.a);
        const registration = registerGraphSource(server, graph);
        server.enableReflection();
        try {
            const context = await resolveViewSelection(client.channel, graphView, { service: "" });
            const open = (options: object) => graphView.open(context, { ...options, json: true });
            await expect(open({ path: "/rows/~2" })).rejects.toThrow(/escape/);
            await expect(open({ at: "unknown" })).rejects.toThrow(/missing/);
            const shallow = JSON.parse(await open({ path: "/rows/*/@/a~1b" }));
            expect(shallow.rows[0]["a/b"]).toMatchObject({ $missing: true });
            expect(body).not.toHaveBeenCalled();
            const selected = JSON.parse(await open({ path: "/rows/*/@/a~1b/@" }));
            expect(selected.rows).toEqual(Array(2).fill({ "a/b": "contents", parent: { $ref: "live:root", $cycle: true } }));
            expect(body).toHaveBeenCalledTimes(1);
            expect(JSON.parse(await open({ depth: 50, maxRounds: 3 }))).toEqual(selected);
        } finally { registration.dispose(); client.close(); server.close(); }
    });

    it("negotiates a one-shot Hub graph grant over JSON and leaves the editor's channel open", async () => {
        const toHost = new PassThrough();
        const toApp = new PassThrough();
        const host = await connectNdjson({ input: toHost, output: toApp });
        const app = await connectNdjson({ input: toApp, output: toHost });
        const issuer = await InMemoryManagedIdentity.generate();
        const server = LinkRpcConnection.fromTransport(withForwardedCallGate(host.transport, {
            requireCapability: true, trustedRoots: [issuer.publicSigningIdentity],
        }));
        registerIdentityOnOverlay(server, await InMemoryManagedIdentity.generate(), new InMemoryManagedIdentityStorage());
        registerHubAccessService(server, {
            fetchDirectory: async () => [],
            handlers: {
                onAccessRequest: async () => ({ granted: false }),
                onAccessExtend: async () => ({ granted: false }),
                onAccessRequestDirect: async ({ permissions, consumerPrincipalId, duration }) => ({
                    granted: true,
                    capabilities: [await mintCapability({
                        issuer, audience: consumerPrincipalId,
                        permissions: await toSignedPermissions(permissions, consumerPrincipalId, duration),
                    })],
                }),
            },
        });
        const channel = JsonRpcChannel.create(app.transport);
        const editor = new LinkRpcConnection(channel);
        const signed = await createManagedSigningChannel(channel, { autoNegotiateCaps: true });
        const graph = new ObservableGraph();
        const text = observableValue("text", "first");
        const read = vi.fn();
        graph.live("root", r => { read(); return text.read(r); });
        registerGraphSource(server, graph, { serviceId: "demo" });
        editor.enableReflection();
        const viewer = openHubGraph(signed.channel.sender, "demo");
        const cell = viewer.cell(graphRoot);
        const subscription = cell.onChange(() => {});
        try {
            await vi.waitFor(() => expect(cell.get()).toMatchObject({ kind: "ready", snapshot: { data: "first" } }));
            const directory = server.get(directoryInterface);
            expect((await directory.list({})).items.length).toBeGreaterThan(0);
            viewer.dispose();
            expect((await directory.list({})).items.length).toBeGreaterThan(0);
            text.set("second", undefined);
            expect(read).toHaveBeenCalledTimes(1);
        } finally {
            subscription.dispose();
            viewer.dispose();
            editor.close();
            server.close();
            toHost.end();
            toApp.end();
        }
    });

    it("reconnects a dropped WebSocket with the same verified fixed cache and stops on abort", async () => {
        const graph = new ObservableGraph();
        const read = vi.fn(() => "result");
        const tool = graph.fixed("tool", read);
        const token = randomUUID();
        const controller = new AbortController();
        const peers: LinkRpcConnection[] = [];
        const host = await startEndpoint({ endpoint: "listen:ws://127.0.0.1:0", token, onConnection(peer) {
            const server = new LinkRpcConnection(peer.channel);
            peers.push(server);
            registerGraphSource(server, graph, { serviceId: "workspace" });
            void peer.closed.then(() => server.close());
        } });
        try {
            const viewer = await openGraph(host.endpoint, "workspace", token, controller.signal);
            const cell = viewer.cell(tool.ref);
            expect(cell.get().kind).toBe("loading");
            expect(read).not.toHaveBeenCalled();
            const changed = vi.fn();
            const subscription = cell.onChange(changed);
            try {
                await vi.waitFor(() => expect(changed).toHaveBeenCalled());
                expect(cell.get()).toMatchObject({ kind: "ready", snapshot: { data: "result" } });
                peers[0]!.close();
                await vi.waitFor(() => expect(cell.get().kind).toBe("stale"));
                await vi.waitFor(() => expect(cell.get().kind).toBe("ready"), { timeout: 3000 });
                expect(peers).toHaveLength(2);
                controller.abort();
                await vi.waitFor(() => expect(cell.get()).toMatchObject({ kind: "stale", snapshot: { data: "result" } }));
                expect(read).toHaveBeenCalledTimes(1);
            } finally { subscription.dispose(); viewer.dispose(); }
        } finally { host.dispose(); await host.closed; }
    });

});
