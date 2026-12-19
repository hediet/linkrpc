import { jcsCanonicalize, LinkRpcConnection, type InterfaceTemplateArgument } from "@hediet/linkrpc";
import type { CliChannel } from "@hediet/linkrpc-client-internal";
import {
    graphAddressKey, graphAddressSchema, graphPresentationSchema, graphRoot, GraphSyncClient, mapGraphLinks,
    type GraphAddress,
} from "@hediet/linkrpc-infra/graph";
import { autorun, observableValue, type IReader } from "@vscode/observables";
import { safeTerminalText } from "../../ui/terminalText";
import { formatGraphRef, graphLinkPath, GraphObjectCache, graphRefKey, withTimeout, type GraphRef } from "./inspectGraphModel";
import { GraphTerminal } from "./inspectGraphTerminal";
import { GraphTimings, type GraphTiming } from "./inspectGraphTiming";
import { GraphExplorerModel, renderGraphJson, renderGraphTree } from "./inspectGraphView";

export interface GraphTarget {
    readonly serviceId: string;
    readonly interfaceId: string;
    readonly root: string;
    readonly watchMethod: string;
    readonly paramsArgument: InterfaceTemplateArgument;
    readonly presentationMethod?: string;
}

export interface InspectGraphOptions {
    readonly targets: readonly GraphTarget[];
    readonly onModel?: (model: GraphExplorerModel, version: number) => void | Promise<void>;
    readonly onUpdating?: () => void | Promise<void>;
    readonly logTiming?: boolean;
    readonly onTiming?: (timing: GraphTiming) => void;
    readonly root?: string;
    readonly params?: unknown;
    readonly depth?: number;
    readonly path?: string;
    readonly watch?: boolean;
    readonly items?: boolean;
    readonly json?: boolean;
    readonly maxObjects?: number;
    readonly maxBytes?: number;
    readonly maxRounds?: number;
    readonly timeoutMs?: number;
    readonly interactive?: boolean;
    readonly stop?: Promise<void>;
    readonly emit?: (text: string) => void;
    readonly repaint?: (text: string) => void;
}

function parseSelector(path: string): readonly string[] {
    if (path === "/") return [];
    if (!path.startsWith("/")) throw new Error(`Graph path "${path}" must start with "/".`);
    const segments = path.slice(1).split("/").map(segment => {
        if (/~(?:[^01]|$)/.test(segment)) throw new Error(`Invalid JSON pointer escape in graph path segment "${segment}".`);
        return segment.replaceAll("~1", "/").replaceAll("~0", "~");
    });
    if (segments.includes("**") && segments.indexOf("**") !== segments.length - 1) {
        throw new Error('Graph closure selector "**" must be the final path segment.');
    }
    return segments;
}

function follow(selector: readonly string[], at: readonly string[]): readonly string[] | undefined {
    if (selector[0] === "**") return selector;
    let i = 0;
    for (const part of at) {
        if (selector[i] === "**") return ["**"];
        if (selector[i] !== "*" && selector[i] !== part) return undefined;
        i++;
    }
    if (selector[i] === "**") return ["**"];
    if (selector[i] === "@") return selector.slice(i + 1);
}

export async function inspectGraphCommand(channel: CliChannel, options: InspectGraphOptions): Promise<string> {
    const targets = options.targets.filter(target => !options.root || target.root === options.root);
    if (targets.length !== 1) throw new Error("Expected exactly one graph target");
    const target = targets[0]!;
    const timings = options.onTiming !== undefined || options.logTiming
        ? new GraphTimings(options.onTiming ?? (timing => {
            process.stderr.write(`linkrpc: timing ${JSON.stringify(timing)}\n`);
        }))
        : undefined;
    const params = options.params === undefined ? {} : options.params;
    const start = params !== null && typeof params === "object" && !Array.isArray(params) && !Object.keys(params).length
        ? graphRoot : graphAddressSchema.strict().parse(params);
    const selector = options.path === undefined ? undefined : parseSelector(options.path);
    if (options.items && selector?.some(part => part === "*" || part === "**")) {
        throw new Error("--mode items needs a path to one collection, without wildcards");
    }
    const abort = new AbortController();
    void options.stop?.then(() => abort.abort());
    const method = target.presentationMethod;
    const presentation = options.json || options.items || !method ? undefined
        : await withTimeout(async signal => {
            const call = channel.sendRequestWithStream(method, {});
            const cancel = () => call.cancel("graph presentation cancelled");
            signal.addEventListener("abort", cancel, { once: true });
            try { return graphPresentationSchema.parse(await call.result); }
            finally { signal.removeEventListener("abort", cancel); call.dispose?.(); }
        }, options.timeoutMs ?? 5_000, "graph presentation", abort.signal);
    const navigable = !!options.interactive || !!options.onModel;
    const client = new GraphSyncClient(new LinkRpcConnection(channel), {
        serviceId: target.serviceId, defaultInterface: target.watchMethod === "sync",
        maxBatchObjects: options.maxObjects, maxBatchBytes: options.maxBytes,
    });
    const refs = new WeakSet<object>();
    const display = (address: GraphAddress): GraphRef => {
        const mode = address.params === undefined ? address.mode : "query";
        const ref = {
            kind: address.kind === undefined ? mode : `${mode}:${address.kind}`,
            id: address.params === undefined ? address.id : `${address.id} ${jcsCanonicalize(address.params)}`,
        };
        refs.add(ref);
        return ref;
    };
    const root = display(start);
    const expandedPaths = observableValue<ReadonlySet<string>>("expandedPaths", new Set(["$"]));
    const metadata = presentation && { rules: Object.fromEntries(Object.entries(presentation.rules)
        .flatMap(([kind, rule]) => ["fixed", "live", "query"].map(mode => [`${mode}:${kind}`, rule]))) };
    const terminal = options.interactive
        ? new GraphTerminal(`${target.serviceId || "local"} / ${target.interfaceId}`, JSON.stringify(start), options.repaint, timings)
        : undefined;
    const emit = options.emit ?? (text => process.stdout.write(`${text}\n`));
    let resolve!: (text: string) => void, reject!: (error: unknown) => void;
    const result = new Promise<string>((ok, fail) => { resolve = ok; reject = fail; });
    const finish = () => { abort.abort(); resolve(""); };
    void options.stop?.then(finish, reject);
    void terminal?.result.then(finish, reject);
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for graph data")), options.timeoutMs ?? 5000);
    let version = 0;
    let latest: GraphExplorerModel | undefined;
    let busy = false;
    let listing: string | undefined;

    async function listItems(ref: GraphAddress, rounds: number) {
        for await (const page of client.pages(ref, abort.signal)) {
            timeout.refresh();
            for (const { key, snapshot } of page.items) {
                const value = mapGraphLinks(snapshot, to => ({ $ref: formatGraphRef(display(to)), $missing: true }));
                emit(options.json ? JSON.stringify({ key, value }) : safeTerminalText(`${key}  ${JSON.stringify(value)}`));
            }
            if (page.next && options.maxRounds !== undefined && ++rounds >= options.maxRounds) {
                throw new Error("Graph traversal exceeded --max-rounds");
            }
        }
        return "";
    }

    // A slow terminal needs the latest projection, not an unbounded queue of old paints.
    async function paint() {
        if (busy) return;
        busy = true;
        try {
            while (latest && !abort.signal.aborted) {
                const model = latest;
                latest = undefined;
                await terminal?.beginUpdate();
                await options.onUpdating?.();
                if (abort.signal.aborted) return;
                version++;
                if (terminal) await terminal.finishUpdate(model, version, abort.signal);
                else await options.onModel?.(model, version);
            }
        } finally { busy = false; }
    }

    function project(reader: IReader) {
        const paths = expandedPaths.read(reader);
        const keys = new Set<string>();
        const cache = new GraphObjectCache((value): value is GraphRef =>
            typeof value === "object" && value !== null && refs.has(value));
        const visited = new Map<string, number>();
        let loading = false;
        let collection: { ref: GraphAddress; depth: number } | undefined;
        function visit(address: GraphAddress, depth: number, path?: readonly string[], location = "$") {
            const ref = display(address);
            const key = graphRefKey(ref);
            const visitKey = path ? JSON.stringify([key, path]) : key;
            if ((visited.get(visitKey) ?? Infinity) <= depth) return;
            visited.set(visitKey, depth);
            if (depth >= (options.maxRounds ?? 32)) throw new Error("Graph traversal exceeded --max-rounds");
            if (options.items && !path?.length) {
                collection = { ref: address, depth };
                return;
            }
            const state = client.observe(address).read(reader);
            if (state.kind === "error" || (state.kind === "stale" && state.message)) {
                throw new Error(`${ref.kind}:${ref.id}: ${state.message}`);
            }
            if (state.kind !== "ready") { loading = true; return; }
            if (!cache.has(ref)) cache.put([{ ref, value: mapGraphLinks(state.snapshot, display) }]);
            if (navigable) {
                if (!paths.has(location)) return;
                keys.add(key);
            }
            for (const { at, to } of state.snapshot.links) {
                if (navigable) {
                    const child = graphLinkPath(location, state.snapshot.data, at);
                    if (paths.has(child)) visit(to, depth + 1, undefined, child);
                } else if (path) {
                    const rest = follow(path, at);
                    if (rest) visit(to, depth + 1, rest);
                } else if (depth < (options.depth ?? 0)) {
                    visit(to, depth + 1);
                }
            }
        }
        visit(start, 0, selector);
        if (options.items) {
            if (loading) return;
            if (!collection) throw new Error("No collection at --path; use @ to follow a link");
            const key = graphAddressKey(collection.ref);
            if (listing === undefined) {
                listing = key;
                void listItems(collection.ref, collection.depth).then(resolve, reject);
            } else if (listing !== key) throw new Error("Graph collection address changed during pagination");
            return;
        }
        if (!cache.has(root) || (loading && !navigable)) return;
        clearTimeout(timeout);
        const loader = { cache, setExpanded: (next: ReadonlySet<string>) => expandedPaths.set(next, undefined) };
        const model = new GraphExplorerModel(root, loader, undefined, {
            expanded: navigable ? keys : new Set(cache.keys()),
            expandedPaths: paths,
        }, timings, metadata);
        if (navigable) {
            latest = model;
            void paint().catch(reject);
        } else {
            const text = options.json ? renderGraphJson(root, loader) : renderGraphTree(model);
            if (options.watch) emit(options.json ? JSON.stringify(JSON.parse(text)) : text);
            else resolve(text);
        }
    }

    const view = autorun(reader => {
        try {
            if (timings) timings.measureSync("project", () => project(reader));
            else project(reader);
        } catch (error) { reject(error); }
    });
    try { return await result; }
    finally {
        abort.abort();
        clearTimeout(timeout);
        view.dispose();
        client.dispose();
        terminal?.dispose();
    }
}
