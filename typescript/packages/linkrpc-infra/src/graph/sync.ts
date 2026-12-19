import { bytesToBase64Url, crypto, defineInterface, jcsCanonicalize, jcsCanonicalizeBytes, requestType, type JsonValue } from '@hediet/linkrpc';
import { z } from 'zod';
import { jsonDocumentEditSchema } from '../json-document';

export const GRAPH_INTERFACE_TAG = 'linkrpc.graph';

export function freezeJson<T extends JsonValue>(value: T): T {
    const pending: (JsonValue | undefined)[] = [value];
    while (pending.length > 0) {
        const item = pending.pop();
        if (item === null || typeof item !== 'object' || Object.isFrozen(item)) continue;
        for (const child of Object.values(item)) pending.push(child);
        Object.freeze(item);
    }
    return value;
}

const index = z.int().nonnegative();
const slot = z.int().positive();
const name = z.string().min(1).max(1024);
export const graphAddressSchema = z.object({
    mode: z.enum(['live', 'fixed']), id: name, kind: z.string().max(256).optional(),
    params: z.record(z.string(), z.json()).optional(),
});
export type GraphAddress = z.infer<typeof graphAddressSchema>;
export const graphRoot: GraphAddress = Object.freeze({ mode: 'live', id: 'root' });
export function graphAddressKey(ref: GraphAddress): string {
    const key = JSON.stringify([ref.mode, ref.kind, ref.id]);
    if (ref.params === undefined) return key;
    if (ref.mode !== 'live') throw new Error('Only live graph addresses take parameters');
    const params = jcsCanonicalize(ref.params);
    if (params.length > 4096) throw new Error('Graph parameters exceed 4096 characters');
    return key + params;
}

export const graphSnapshotSchema = z.object({
    data: z.json(),
    links: z.array(z.object({ at: z.array(z.string()), to: graphAddressSchema })),
    pageKeys: z.array(z.string()).optional(),
});
export type GraphSnapshot = z.infer<typeof graphSnapshotSchema>;

const cachedLive = z.object({ hash: z.string().length(43), n: index.optional() });
const change = z.object({
    through: index,
    add: z.array(z.object({
        slot, ref: graphAddressSchema, have: z.union([z.literal(true), cachedLive]).optional(),
    })).max(256).optional(),
    drop: z.array(slot).max(256).optional(),
});
const append = z.object({ field: name, n: index }).optional();
const sealed = z.literal(true).optional();
const full = z.object({ slot, snapshot: graphSnapshotSchema, append, sealed });
export const maxGraphEdits = 128;
const patch = z.object({ slot, base: slot, patch: z.array(jsonDocumentEditSchema).max(maxGraphEdits), append, sealed });
const unavailable = z.object({
    slot, error: z.enum(['missing', 'expired', 'forbidden', 'oversized', 'failed']), detail: z.string().optional(),
});
// Zod releases differ on whether they emit items: false for fixed tuples. Keep the interface hash stable.
const suffix = z.tuple([slot, index, index, z.string().min(1).max(16384)]).meta({ items: false });
// A bare slot confirms its exact cache offer. An append inherits the slot's field.
const frame = z.object({
    seq: slot,
    updates: z.array(z.union([slot, suffix, full, patch, unavailable])).min(1).max(256),
});
const syncParams = z.object({
    appendText: z.boolean().optional(), patchJson: z.boolean().optional(), maxBytes: slot.optional(), maxObjects: slot.optional(),
});
export type GraphSyncParams = z.infer<typeof syncParams>;
export type GraphChange = z.infer<typeof change>;
export type GraphFrame = z.infer<typeof frame>;
export type GraphSyncMessage = GraphSyncParams | GraphChange | GraphFrame;
export type GraphUpdate = GraphFrame['updates'][number];
export type GraphFull = z.infer<typeof full>;

export const graphSyncInterface = defineInterface({
    id: GRAPH_INTERFACE_TAG, tags: [GRAPH_INTERFACE_TAG],
    description: 'Observe selected live addresses and lazily read fixed objects. Start at live:root or any known address.',
}, {
    sync: requestType(syncParams, z.object({}), {
        description: 'Add fresh slots, drop demand, and acknowledge applied frames with through. '
            + 'Offer true for a fixed hit or the base64url SHA-256 of canonical {snapshot,field?} and optional UTF-16 length n for live data. '
            + 'With patchJson, a live slot may receive JSON edits based on its last frame sequence. '
            + 'A sealed value is final and can be offered as cached at the corresponding fixed address. '
            + 'Otherwise updates are snapshots, cache confirmations, text appends or explicit errors.',
    }).withErrors([]).withStream({ client: change, server: frame }),
});

/** Only computed on attach. The envelope includes all links and all non-streaming fields. */
export function graphSnapshotHash(snapshot: GraphSnapshot, field?: string): string {
    return bytesToBase64Url(crypto.sha256(jcsCanonicalizeBytes({ snapshot, field })));
}

export function sealedGraphAddress(ref: GraphAddress): GraphAddress {
    if (ref.mode !== 'live' || ref.params !== undefined) throw new Error('Only an unparameterized live address can seal');
    return { ...ref, mode: 'fixed' };
}

export function appendGraphText(old: GraphFull, item: [number, number, number, string]): GraphFull {
    if (!old.append) throw new Error('Missing graph append base');
    const [slot, base, next, suffix] = item;
    const { field, n } = old.append;
    const { data, links } = old.snapshot;
    if (base !== n || next !== base + suffix.length || next > 1024 * 1024
        || !data || typeof data !== 'object' || Array.isArray(data) || typeof data[field] !== 'string') {
        throw new Error('Invalid graph append base or length');
    }
    const snapshot = { data: { ...data, [field]: data[field] + suffix }, links };
    return { slot, snapshot, append: { field, n: next } };
}

/** Only instances of this class become edges. A JSON object with identical properties is still data. */
export class GraphLink {
    public readonly ref: GraphAddress;
    public constructor(ref: GraphAddress) {
        this.ref = freezeJson(graphAddressSchema.parse(ref));
        if (ref.params !== undefined) graphAddressKey(this.ref);
    }
}

export type GraphContent = null | boolean | number | string | GraphLink
    | readonly GraphContent[] | { readonly [key: string]: GraphContent | undefined };

const collectionSchema = z.object({ kind: z.enum(['indexed', 'prepend']), revision: name });
/** A revision identifies compatible membership/order, not the version of every row value. */
export type GraphCollectionInfo = z.infer<typeof collectionSchema>;

/** Order is explicit: numeric object keys and reordering must survive JSON and keyed patches. */
export class GraphPage {
    public readonly entries: readonly (readonly [string, GraphContent])[];
    public constructor(entries: Iterable<readonly [string, GraphContent]>,
        public readonly options: { readonly next?: GraphLink; readonly total?: number; readonly collection?: GraphCollectionInfo } = {}) {
        this.entries = [...entries];
        if (new Set(this.entries.map(([key]) => key)).size !== this.entries.length) throw new Error('Duplicate graph page key');
        if (options.total !== undefined && (!Number.isSafeInteger(options.total) || options.total < this.entries.length)) {
            throw new Error('Invalid graph page total');
        }
        if (options.collection) collectionSchema.parse(options.collection);
    }
}
export type GraphNodeContent = GraphContent | GraphPage;

export interface GraphPageSnapshot {
    readonly items: readonly { readonly key: string; readonly snapshot: GraphSnapshot }[];
    readonly next?: GraphAddress;
    readonly total?: number;
    readonly collection?: GraphCollectionInfo;
}

/** Only declared pages have list semantics. An arbitrary JSON object with items/next is just data. */
export function readGraphPage(snapshot: GraphSnapshot): GraphPageSnapshot | undefined {
    const { pageKeys, data, links } = snapshot;
    if (!pageKeys) return;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid graph page');
    const { items, total } = data;
    if (!items || typeof items !== 'object' || Array.isArray(items) || Object.keys(items).length !== pageKeys.length
        || new Set(pageKeys).size !== pageKeys.length || pageKeys.some(key => !Object.hasOwn(items, key))) {
        throw new Error('Invalid graph page keys');
    }
    if (total !== undefined && (typeof total !== 'number' || !Number.isSafeInteger(total) || total < pageKeys.length)) {
        throw new Error('Invalid graph page total');
    }
    const edges = new Map<string, GraphSnapshot['links']>();
    let next: GraphAddress | undefined;
    for (const { at, to } of links) {
        if (at.length === 1 && at[0] === 'next' && !next) next = to;
        else if (at[0] === 'items' && at.length >= 2 && Object.hasOwn(items, at[1]!)) {
            const key = at[1]!;
            const list = edges.get(key) ?? [];
            list.push({ at: at.slice(2), to });
            edges.set(key, list);
        } else throw new Error('Invalid graph page link');
    }
    if (next ? data.next !== null : data.next !== undefined) throw new Error('Invalid graph page continuation');
    return {
        items: pageKeys.map(key => ({ key, snapshot: { data: items[key]!, links: edges.get(key) ?? [] } })),
        next, total, collection: collectionSchema.optional().parse(data.collection),
    };
}

export function graphSnapshot(value: GraphNodeContent): GraphSnapshot {
    if (value instanceof GraphPage) {
        return {
            ...graphSnapshot({ items: Object.fromEntries(value.entries), ...value.options }),
            pageKeys: value.entries.map(([key]) => key),
        };
    }
    const links: GraphSnapshot['links'] = [];
    const path: string[] = [];
    function child(key: string, item: GraphContent): GraphSnapshot['data'] {
        path.push(key);
        const result = visit(item);
        path.pop();
        return result;
    }
    function visit(item: GraphContent): GraphSnapshot['data'] {
        if (item instanceof GraphLink) {
            links.push({ at: [...path], to: item.ref });
            return null;
        }
        if (Array.isArray(item)) return item.map((v, i) => child(String(i), v));
        if (item !== null && typeof item === 'object') {
            return Object.fromEntries(Object.entries(item).flatMap(([key, v]) =>
                v === undefined ? [] : [[key, child(key, v)]]));
        }
        if (typeof item === 'number' && !Number.isFinite(item)) throw new Error('Graph values require finite numbers');
        return item;
    }
    return { data: visit(value), links };
}

/** Map declared edges, never inferred JSON shapes, including an edge at the empty path. */
export function mapGraphLinks(snapshot: GraphSnapshot, replace: (ref: GraphAddress) => JsonValue): JsonValue {
    if (!snapshot.links.length) return snapshot.data;
    const links = new Map(snapshot.links.map(link => [JSON.stringify(link.at), link.to]));
    let used = 0;
    const visit = (value: GraphSnapshot['data'], path: string[]): JsonValue => {
        if (value === null) {
            const edge = links.get(JSON.stringify(path));
            if (!edge) return null;
            used++;
            return replace(edge);
        }
        if (Array.isArray(value)) return value.map((v, i) => visit(v, [...path, String(i)]));
        if (typeof value === 'object') {
            return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, [...path, k])]));
        }
        return value;
    };
    const result = visit(snapshot.data, []);
    if (used !== snapshot.links.length) throw new Error('Duplicate or invalid graph link position');
    return result;
}
