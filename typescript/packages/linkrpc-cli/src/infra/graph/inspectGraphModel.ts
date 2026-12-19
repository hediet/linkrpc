import type { JsonValue } from "@hediet/linkrpc";
import { evaluateGraphPresentation, isGraphRef, type GraphPresentation, type GraphRef } from "@hediet/linkrpc-infra/graph";

export type { GraphRef };
type GraphObject = { ref: GraphRef; value: JsonValue };
export const graphRefKey = (ref: GraphRef) => JSON.stringify([ref.kind, ref.id]);

export class GraphObjectCache {
    private readonly _objects = new Map<string, GraphObject>();

    public constructor(public readonly isRef: (value: unknown) => value is GraphRef = isGraphRef) {}

    public get size(): number {
        return this._objects.size;
    }

    public get(ref: GraphRef): GraphObject | undefined {
        return this._objects.get(graphRefKey(ref));
    }

    public has(ref: GraphRef): boolean {
        return this._objects.has(graphRefKey(ref));
    }

    public put(objects: readonly GraphObject[]): void {
        for (const object of objects) {
            const key = graphRefKey(object.ref);
            const previous = this._objects.get(key);
            if (previous !== undefined && JSON.stringify(previous.value) !== JSON.stringify(object.value)) {
                throw new Error(`Graph server returned conflicting values for ${formatGraphRef(object.ref)}`);
            }
            this._objects.set(key, object);
        }
    }

    public keys(): Iterable<string> { return this._objects.keys(); }
}

export interface GraphTreeLine {
    readonly key: string;
    readonly depth: number;
    readonly text: string;
    readonly ref?: GraphRef;
    readonly expandable: boolean;
    readonly expanded?: boolean;
    readonly loaded?: boolean;
    readonly targetKey?: string;
    readonly summary?: string;
    readonly description?: string;
    readonly presentationPending?: readonly GraphRef[];
    readonly selector?: string;
}

export function createGraphTree(
    root: GraphRef,
    cache: GraphObjectCache,
    expanded: ReadonlySet<string>,
    maxDepth = Number.POSITIVE_INFINITY,
    presentation?: GraphPresentation,
): readonly GraphTreeLine[] {
    const lines: GraphTreeLine[] = [];
    const firstPaths = new Map<string, string>();
    appendRef(root, "$", 0, new Set(), lines, firstPaths, cache, expanded, maxDepth, []);
    if (presentation === undefined) return lines;
    return lines.map(line => {
        if (line.ref === undefined || !Object.hasOwn(presentation.rules, line.ref.kind)) return line;
        const result = evaluateGraphPresentation(line.ref, presentation, ref => cache.get(ref), { isRef: cache.isRef });
        return { ...line, summary: result.label, description: result.secondary, presentationPending: result.pending };
    });
}

export function formatGraphRef(ref: GraphRef): string {
    return `${ref.kind}:${ref.id}`;
}

function appendRef(
    ref: GraphRef,
    path: string,
    depth: number,
    ancestors: ReadonlySet<string>,
    lines: GraphTreeLine[],
    firstPaths: Map<string, string>,
    cache: GraphObjectCache,
    expanded: ReadonlySet<string>,
    maxDepth: number,
    selector: readonly string[] | undefined,
): void {
    const refKey = graphRefKey(ref);
    const priorPath = firstPaths.get(refKey);
    const cycle = ancestors.has(refKey);
    const object = cache.get(ref);
    const marker = cycle
        ? ` ↩ cycle to ${priorPath ?? formatGraphRef(ref)}`
        : priorPath !== undefined ? ` ↗ shared with ${priorPath}` : "";
    lines.push({
        key: path,
        depth,
        text: `${path} → ${formatGraphRef(ref)}${object === undefined ? " [not loaded]" : marker}`,
        ref,
        ...(selector === undefined ? {} : { selector: selector.length === 0 ? "/" : `/${selector.join("/")}` }),
        expandable: !cycle && priorPath === undefined && depth < maxDepth,
        expanded: expanded.has(refKey),
        loaded: object !== undefined,
        targetKey: cycle || priorPath !== undefined ? priorPath : undefined,
        summary: object?.value !== null && typeof object?.value === "object" && !Array.isArray(object.value)
            ? typeof object.value.title === "string" ? object.value.title
                : typeof object.value.name === "string" ? object.value.name : undefined
            : undefined,
    });
    if (object === undefined || cycle || priorPath !== undefined || depth >= maxDepth) return;
    firstPaths.set(refKey, path);
    if (!expanded.has(refKey)) return;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(refKey);
    // A cell containing only a scalar, link or empty container needs a distinct selectable value row.
    const value = object.value;
    const hasChildren = value !== null && typeof value === "object" && !cache.isRef(value) && Object.keys(value).length > 0;
    appendValue(value, hasChildren ? path : `${path}@`, depth + 1, nextAncestors, lines, firstPaths, cache, expanded, maxDepth, selector);
}

function appendValue(
    value: JsonValue,
    path: string,
    depth: number,
    ancestors: ReadonlySet<string>,
    lines: GraphTreeLine[],
    firstPaths: Map<string, string>,
    cache: GraphObjectCache,
    expanded: ReadonlySet<string>,
    maxDepth: number,
    selector: readonly string[] | undefined,
): void {
    if (cache.isRef(value)) {
        appendRef(value, path, depth, ancestors, lines, firstPaths, cache, expanded, maxDepth,
            selector === undefined ? undefined : [...selector, "@"]);
        return;
    }
    if (Array.isArray(value)) {
        if (value.length === 0) lines.push({ key: path, depth, text: `${path} = []`, expandable: false });
        value.forEach((item, index) =>
            appendValue(item, `${path}[${index}]`, depth, ancestors, lines, firstPaths, cache, expanded, maxDepth,
                selector === undefined ? undefined : [...selector, String(index)]));
        return;
    }
    if (value !== null && typeof value === "object") {
        const entries = Object.entries(value);
        if (entries.length === 0) lines.push({ key: path, depth, text: `${path} = {}`, expandable: false });
        for (const [name, child] of entries) {
            if (child !== undefined) {
                appendValue(child, propertyPath(path, name), depth, ancestors, lines, firstPaths, cache, expanded, maxDepth,
                    selector === undefined || name === "*" || name === "**" || name === "@"
                        ? undefined : [...selector, name.replaceAll("~", "~0").replaceAll("/", "~1")]);
            }
        }
        return;
    }
    lines.push({ key: path, depth, text: `${path} = ${JSON.stringify(value)}`, expandable: false });
}

function propertyPath(parent: string, name: string): string {
    return /^[A-Za-z_$][\w$]*$/.test(name)
        ? `${parent}.${name}`
        : `${parent}[${JSON.stringify(name)}]`;
}

/** Match the tree's paths, distinguishing array indices from numeric property names. */
export function graphLinkPath(parent: string, value: JsonValue, at: readonly string[]): string {
    if (!at.length) return `${parent}@`;
    for (const key of at) {
        if (!value || typeof value !== "object") throw new Error(`Invalid graph link at ${parent}`);
        if (Array.isArray(value)) {
            parent += `[${key}]`;
            value = value[Number(key)]!;
        } else {
            parent = propertyPath(parent, key);
            value = value[key]!;
        }
    }
    return parent;
}

export async function withTimeout<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    label: string,
    signal?: AbortSignal,
): Promise<T> {
    signal?.throwIfAborted();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let onAbort!: () => void;
    const timeout = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
            controller.abort(signal?.reason);
            reject(controller.signal.reason);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
            const error = new Error(`${label} timed out after ${timeoutMs}ms`);
            controller.abort(error);
            reject(error);
        }, timeoutMs);
    });
    try {
        return await Promise.race([operation(controller.signal), timeout]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
    }
}
