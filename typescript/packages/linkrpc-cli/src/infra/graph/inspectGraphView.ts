import type { JsonValue } from "@hediet/linkrpc";
import type { GraphPresentation } from "@hediet/linkrpc-infra/graph";
import { observableValue } from "@vscode/observables";
import {
    type GraphObjectCache,
    createGraphTree,
    formatGraphRef,
    graphRefKey,
    type GraphRef,
    type GraphTreeLine,
} from "./inspectGraphModel";
import type { GraphTimings } from "./inspectGraphTiming";
import { safeTerminalText } from "../../ui/terminalText";

interface ObservedGraph {
    readonly cache: GraphObjectCache;
    setExpanded?(paths: ReadonlySet<string>): void | Promise<void>;
}

export class GraphExplorerModel {
    private readonly _expanded = observableValue<ReadonlySet<string>>(this, new Set());
    private readonly _expandedPaths = observableValue<ReadonlySet<string>>(this, new Set(["$"]));
    private readonly _selectedKey = observableValue(this, "$");
    private _cachedTree: {
        readonly size: number;
        readonly expanded: ReadonlySet<string>;
        readonly lines: readonly GraphTreeLine[];
    } | undefined;

    public constructor(
        public readonly root: GraphRef,
        private readonly _loader: ObservedGraph,
        private readonly _maxDepth = Number.POSITIVE_INFINITY,
        state?: {
            readonly selectedKey?: string;
            readonly expanded?: ReadonlySet<string>;
            readonly expandedPaths?: ReadonlySet<string>;
        },
        private readonly _timings?: GraphTimings,
        private readonly _presentation?: GraphPresentation,
    ) {
        const expanded = new Set(state?.expanded);
        if (state?.expandedPaths === undefined || state.expandedPaths.has("$")) expanded.add(graphRefKey(root));
        else expanded.delete(graphRefKey(root));
        this._expanded.set(expanded, undefined);
        this._expandedPaths.set(new Set(state?.expandedPaths ?? ["$"]), undefined);
        this._selectedKey.set(state?.selectedKey ?? "$", undefined);
    }

    public get lines(): readonly GraphTreeLine[] {
        const size = this._loader.cache.size;
        const expanded = this._expanded.get();
        if (this._cachedTree?.size !== size || this._cachedTree.expanded !== expanded) {
            const build = () => createGraphTree(this.root, this._loader.cache, expanded, this._maxDepth, this._presentation);
            this._cachedTree = { size, expanded, lines: this._timings?.measureSync("tree", build) ?? build() };
        }
        return this._cachedTree.lines;
    }

    public get selectedIndex(): number {
        const exact = this.lines.findIndex((line) => line.key === this._selectedKey.get());
        return exact === -1 ? 0 : exact;
    }

    public get selectedKey(): string {
        return this.lines[this.selectedIndex]?.key ?? "$";
    }

    public get expandedKeys(): ReadonlySet<string> {
        return this._expanded.get();
    }

    public get expandedPaths(): ReadonlySet<string> {
        return this._expandedPaths.get();
    }

    public get cachedObjects(): number {
        return this._loader.cache.size;
    }

    public restoreExpanded(signal?: AbortSignal, source?: GraphExplorerModel): void {
        signal?.throwIfAborted();
        // A selected descendant can be temporarily absent while a replacement link is loading.
        if (source) this._selectedKey.set(source._selectedKey.get(), undefined);
    }

    public select(index: number): void {
        const line = this.lines[index];
        if (line === undefined) throw new Error(`No graph line ${index + 1}`);
        this._selectedKey.set(line.key, undefined);
    }

    public move(delta: number): void {
        const lines = this.lines;
        if (lines.length === 0) return;
        const index = Math.max(0, Math.min(lines.length - 1, this.selectedIndex + delta));
        this._selectedKey.set(lines[index].key, undefined);
    }

    public async expandSelected(): Promise<void> {
        const line = this.lines[this.selectedIndex];
        if (line?.targetKey !== undefined) {
            this._selectedKey.set(line.targetKey, undefined);
            return;
        }
        if (line?.ref === undefined || !line.expandable) return;
        if (line.expanded && (this.lines[this.selectedIndex + 1]?.depth ?? -1) > line.depth) {
            this.move(1);
            return;
        }
        await this._expand(line);
    }

    private async _expand(line: GraphTreeLine): Promise<void> {
        if (line.ref === undefined) return;
        const key = graphRefKey(line.ref);
        const canonical = this.lines.find(item => item.ref !== undefined
            && graphRefKey(item.ref) === key && item.expandable)?.key ?? line.key;
        this._expanded.set(new Set([...this._expanded.get(), key]), undefined);
        this._expandedPaths.set(new Set([...this._expandedPaths.get(), canonical]), undefined);
        if (this._selectedKey.get() === line.key) this._selectedKey.set(canonical, undefined);
        await this._loader.setExpanded?.(this._expandedPaths.get());
    }

    public collapseSelected(): void {
        const lines = this.lines;
        const line = lines[this.selectedIndex];
        if (line?.ref !== undefined && line.expandable && line.expanded) {
            const refKey = graphRefKey(line.ref);
            const aliases = new Set(lines.filter(item => item.ref !== undefined
                && graphRefKey(item.ref) === refKey).map(item => item.key));
            this._expanded.set(new Set([...this._expanded.get()].filter(key => key !== refKey)), undefined);
            this._expandedPaths.set(new Set([...this._expandedPaths.get()].filter(path => !aliases.has(path))), undefined);
            this._loader.setExpanded?.(this._expandedPaths.get());
            return;
        }
        for (let index = this.selectedIndex - 1; index >= 0; index--) {
            if (lines[index].depth < (line?.depth ?? 0)) {
                this.select(index);
                return;
            }
        }
    }
}

export function renderGraphTree(
    model: GraphExplorerModel,
    options: { readonly selected?: boolean } = {},
): string {
    const selectedIndex = model.selectedIndex;
    return model.lines.map((line, index) => {
        const cursor = options.selected === true
            ? (index === selectedIndex ? "> " : "  ")
            : "";
        const presentation = [line.summary, line.description].filter(value => value !== undefined).join(" — ");
        return `${cursor}${"  ".repeat(line.depth)}${line.text}${presentation ? `  ${safeTerminalText(presentation)}` : ""}`;
    }).join("\n");
}

export function renderGraphJson(root: GraphRef, loader: Pick<ObservedGraph, "cache">): string {
    return JSON.stringify(materializeGraphValue(root, loader, new Set()), null, 2);
}

function materializeGraphValue(
    ref: GraphRef,
    loader: Pick<ObservedGraph, "cache">,
    ancestors: ReadonlySet<string>,
): JsonValue {
    const key = graphRefKey(ref);
    if (ancestors.has(key)) return { $ref: formatGraphRef(ref), $cycle: true };
    const object = loader.cache.get(ref);
    if (object === undefined) return { $ref: formatGraphRef(ref), $missing: true };
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(key);
    return replaceRefs(object.value, loader, nextAncestors);
}

function replaceRefs(
    value: JsonValue,
    loader: Pick<ObservedGraph, "cache">,
    ancestors: ReadonlySet<string>,
): JsonValue {
    if (loader.cache.isRef(value)) return materializeGraphValue(value, loader, ancestors);
    if (Array.isArray(value)) return value.map((item) => replaceRefs(item, loader, ancestors));
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).flatMap(([key, child]) =>
                child === undefined ? [] : [[key, replaceRefs(child, loader, ancestors)]]),
        );
    }
    return value;
}
