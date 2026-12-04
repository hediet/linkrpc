import { createHash } from 'node:crypto';
import type { LinkRpcJsonSchema } from '@hediet/linkrpc';
import { typeRefPrefix, type StoredType, type TypeHash } from './catalogFormat';
import { nodeRefPrefix, type TypeNode } from './schemaConverter';

/**
 * Collects named types from many interfaces and stores each distinct type once, keyed by a hash
 * of its content and of everything it references. Two nodes get the same hash exactly when they
 * describe the same (possibly recursive) structure, so the hash of a type does not depend on
 * which other types happen to be compiled alongside it.
 */
export class TypeStore {
    private readonly _types = new Map<TypeHash, { names: Set<string>; schema: LinkRpcJsonSchema }>();

    /** Adds one interface's nodes and returns the hash for each node key. */
    add(nodes: ReadonlyMap<string, TypeNode>): ReadonlyMap<string, TypeHash> {
        const classOf = refineClasses(nodes);
        const hashOfClass = new Map<number, TypeHash>();
        const representative = new Map<number, string>();
        for (const [key, cls] of classOf) {
            if (!representative.has(cls)) representative.set(cls, key);
        }
        const contentOfClass = (cls: number) => nodes.get(representative.get(cls)!)!.schema;
        for (const cls of representative.keys()) {
            hashOfClass.set(cls, canonicalHash(cls, contentOfClass, key => classOf.get(key)!));
        }
        const hashOf = new Map<string, TypeHash>();
        for (const [key, cls] of classOf) hashOf.set(key, hashOfClass.get(cls)!);
        for (const [key, node] of nodes) {
            const hash = hashOf.get(key)!;
            const existing = this._types.get(hash);
            if (existing !== undefined) {
                existing.names.add(node.name);
                continue;
            }
            const schema = mapRefs(node.schema, ref => typeRefPrefix + hashOf.get(ref)!);
            this._types.set(hash, { names: new Set([node.name]), schema });
        }
        return hashOf;
    }

    /** Every type with one name: the shortest of the names it was found under, then the alphabetically first. */
    toTable(): Record<TypeHash, StoredType> {
        const table: Record<TypeHash, StoredType> = {};
        for (const hash of [...this._types.keys()].sort()) {
            const { names, schema } = this._types.get(hash)!;
            const name = [...names].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))[0]!;
            table[hash] = { name, schema };
        }
        return table;
    }
}

/** Partition refinement: nodes end up in one class iff their structures are indistinguishable. */
function refineClasses(nodes: ReadonlyMap<string, TypeNode>): Map<string, number> {
    let classOf = new Map<string, number>();
    const initial = new Map<string, number>();
    for (const [key, node] of nodes) {
        const signature = serialize(node.schema, () => '*');
        if (!initial.has(signature)) initial.set(signature, initial.size);
        classOf.set(key, initial.get(signature)!);
    }
    let count = initial.size;
    for (;;) {
        const signatures = new Map<string, number>();
        const next = new Map<string, number>();
        for (const [key, node] of nodes) {
            const signature = `${classOf.get(key)}|${serialize(node.schema, ref => String(classOf.get(ref)))}`;
            if (!signatures.has(signature)) signatures.set(signature, signatures.size);
            next.set(key, signatures.get(signature)!);
        }
        classOf = next;
        if (signatures.size === count) return classOf;
        count = signatures.size;
    }
}

/**
 * Hashes the subgraph reachable from `root`, numbering classes in the order a breadth-first
 * traversal (in serialization order) first reaches them. That numbering depends only on the
 * structure, not on class ids.
 */
function canonicalHash(root: number, contentOf: (cls: number) => LinkRpcJsonSchema, classOfKey: (key: string) => number): TypeHash {
    const order = new Map<number, number>([[root, 0]]);
    const queue = [root];
    const parts: string[] = [];
    for (let i = 0; i < queue.length; i++) {
        parts.push(serialize(contentOf(queue[i]!), ref => {
            const target = classOfKey(ref);
            if (!order.has(target)) {
                order.set(target, order.size);
                queue.push(target);
            }
            return String(order.get(target));
        }));
    }
    return createHash('sha256').update(parts.join('\n')).digest('base64url').slice(0, 22);
}

/** Stable JSON with sorted keys; node references are replaced by `refToken`. */
function serialize(schema: unknown, refToken: (key: string) => string): string {
    if (Array.isArray(schema)) return `[${schema.map(item => serialize(item, refToken)).join(',')}]`;
    if (schema !== null && typeof schema === 'object') {
        const record = schema as Record<string, unknown>;
        if (typeof record.$ref === 'string' && record.$ref.startsWith(nodeRefPrefix)) {
            const rest = Object.keys(record).filter(key => key !== '$ref').sort();
            const token = `{"$ref":#${refToken(record.$ref.slice(nodeRefPrefix.length))}`;
            return rest.length === 0 ? `${token}}` : `${token},${rest.map(key => `${JSON.stringify(key)}:${serialize(record[key], refToken)}`).join(',')}}`;
        }
        return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${serialize(record[key], refToken)}`).join(',')}}`;
    }
    return JSON.stringify(schema);
}

/** Rewrites node references (`node:<key>`) with `replace(key)`. */
export function mapRefs(schema: LinkRpcJsonSchema, replace: (key: string) => string): LinkRpcJsonSchema {
    const map = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(map);
        if (value !== null && typeof value === 'object') {
            const record = value as Record<string, unknown>;
            const result: Record<string, unknown> = {};
            for (const [key, child] of Object.entries(record)) {
                result[key] = key === '$ref' && typeof child === 'string' && child.startsWith(nodeRefPrefix)
                    ? replace(child.slice(nodeRefPrefix.length))
                    : map(child);
            }
            return result;
        }
        return value;
    };
    return map(schema) as LinkRpcJsonSchema;
}
