import {
    GRAPH_INTERFACE_TAG, graphAddressSchema, graphPresentationInterface, graphSyncInterface,
} from "@hediet/linkrpc-infra/graph";
import type { ViewContribution, ViewOpenContext } from "../../views/types";
import { inspectGraphCommand, type GraphTarget } from "./inspectGraph";
import { GraphSession, runGraphTui } from "./session";

export function resolveGraphRoots(context: ViewOpenContext): GraphTarget[] {
    return context.interfaces.flatMap<GraphTarget>(listing => {
        if (listing.interfaceId !== graphSyncInterface.info.id) return [];
        if (listing.schema.hash !== graphSyncInterface.schemaHash) throw new Error("Unsupported graph schema");
        const presentation = (context.target.serviceInterfaces ?? context.target.interfaces).find(candidate =>
            candidate.serviceId === listing.serviceId && candidate.interfaceId === graphPresentationInterface.info.id
            && candidate.hash === graphPresentationInterface.toSchema().hash);
        const presentationMethod = presentation === undefined ? undefined : presentation.isDefault ? "get"
            : [presentation.serviceId, presentation.interfaceId, "get"].filter(Boolean).join("::");
        return [{
            serviceId: listing.serviceId, interfaceId: listing.interfaceId, root: "workspace", presentationMethod,
            watchMethod: listing.isDefault ? "sync" : [listing.serviceId, listing.interfaceId, "sync"].filter(Boolean).join("::"),
            paramsArgument: { schema: {
                type: "object", additionalProperties: false, properties: {
                    mode: { enum: ["live", "fixed"] }, id: { type: "string" },
                    kind: { type: "string" }, params: { type: "object", additionalProperties: true },
                },
                description: "Empty for live:root, or a graph address {mode,id,kind?,params?}. Only live queries take params.",
            } },
        }];
    });
}

export const graphView: ViewContribution = {
    id: "graph", title: "Graph", modes: ["cli", "tui"],
    conditions: [
        { kind: "interface", interface: { tag: GRAPH_INTERFACE_TAG } },
        { kind: "service", implements: { tag: GRAPH_INTERFACE_TAG } },
    ],
    configureCommand(command) {
        command
            .option("--mode <mode>", "roots, snapshot, watch, or items; watch/items --json emit JSONL", "snapshot")
            .option("--root <name>", "root instance name (required if ambiguous)")
            .option("--params <json>", "graph address, or query parameters with --at")
            .option("--at <address>", "start at an address (live:id, fixed:id, or a live id)")
            .option("--depth <number>", "snapshot traversal depth", nonNegativeInteger)
            .option("--path <pointer>", "graph JSON pointer selector")
            .option("--max-objects <number>", "maximum objects per batch", positiveInteger)
            .option("--max-bytes <number>", "maximum bytes per batch", positiveInteger)
            .option("--max-rounds <number>", "maximum batch rounds", positiveInteger)
            .option("--log-timing", "write graph timing diagnostics to stderr");
    },
    async open(context, options) {
        const mode = options.mode ?? "snapshot";
        if (!["roots", "snapshot", "watch", "items"].includes(String(mode))) throw new Error("--mode must be roots, snapshot, watch, or items");
        const roots = resolveGraphRoots(context);
        if (roots.length === 0) throw new Error("Selected target has no compatible graph roots; advertised tags are not a contract");
        const selected = roots.filter(root => (options.root === undefined || root.root === options.root)
            && (options.interface === undefined || root.interfaceId === options.interface));
        if (options.at !== undefined) {
            if (mode === "roots" || selected.length !== 1) throw new Error("--at requires one graph");
            const address = String(options.at);
            let params: unknown;
            if (options.params !== undefined) {
                if (address.startsWith("fixed:")) throw new Error("Only live graph addresses take --params");
                try { params = JSON.parse(String(options.params)); }
                catch { throw new Error("--params must be valid JSON"); }
            }
            const ref = graphAddressSchema.parse({
                mode: address.startsWith("fixed:") ? "fixed" : "live", id: address.replace(/^(live|fixed):/, ""), params,
            });
            options = { ...options, params: JSON.stringify(ref) };
        }
        if (options.tui === true) {
            if (options.json === true || mode !== "snapshot") throw new Error("--tui cannot be combined with --json or --mode roots/watch/items");
            if (options.path !== undefined || options.depth !== undefined) throw new Error("--tui loads on demand; --path and --depth apply to snapshots/watch");
            if (selected.length === 0) throw new Error("No matching graph root. Use --mode roots.");
            if (options.root !== undefined && selected.length > 1) throw new Error("Graph root is ambiguous; specify --interface");
            await runGraphTui(context, selected, options);
            return "";
        }
        if (mode === "roots") {
            const rows = selected.map(root => ({ interfaceId: root.interfaceId, root: root.root, params: root.paramsArgument }));
            return options.json ? JSON.stringify(rows, null, 2) : rows.map(row => `${row.interfaceId}  ${row.root}  ${JSON.stringify(row.params.schema)}`).join("\n");
        }
        if (selected.length !== 1) throw new Error(selected.length === 0
            ? "No matching graph root. Use --mode roots."
            : "Graph root is ambiguous. Use --mode roots, then --root and optionally --interface.");
        if (mode === "items") {
            if (options.depth !== undefined) throw new Error("--mode items reads rows, not their links; omit --depth");
        }
        let params: unknown;
        try { params = JSON.parse(String(options.params ?? "{}")); }
        catch { throw new Error("--params must be valid JSON"); }
        let stop!: () => void;
        const stopped = options.stop as Promise<void> | undefined ?? new Promise<void>(resolve => { stop = resolve; });
        const onStop = () => stop?.();
        process.once("SIGINT", onStop);
        process.once("SIGTERM", onStop);
        try {
            return await inspectGraphCommand(context.channel, {
                targets: selected, root: selected[0]!.root, params,
                depth: options.depth as number | undefined, path: options.path as string | undefined,
                watch: mode === "watch", items: mode === "items", json: options.json === true, interactive: false, stop: stopped,
                maxObjects: options.maxObjects as number | undefined,
                maxBytes: options.maxBytes as number | undefined,
                maxRounds: options.maxRounds as number | undefined,
                timeoutMs: options.timeoutMs as number | undefined,
                logTiming: options.logTiming === true,
                emit: options.emit as ((text: string) => void) | undefined,
            });
        } finally {
            process.off("SIGINT", onStop);
            process.off("SIGTERM", onStop);
        }
    },
    createSession(context) { return new GraphSession(context, resolveGraphRoots(context)); },
};

function nonNegativeInteger(value: string): number {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 0) throw new Error("Expected a non-negative integer");
    return number;
}
function positiveInteger(value: string): number {
    const number = nonNegativeInteger(value);
    if (number === 0) throw new Error("Expected a positive integer");
    return number;
}
