import type { LinkRpcInterfaceSchema, LinkRpcJsonSchema, MethodSchema } from '@hediet/linkrpc';
import { typeRefPrefix, type CompiledInterface, type HttpMethod, type OperationBinding, type TypeTable } from './catalogFormat';
import { httpErrorType } from './interface';

/** One interface, expanded into a self-contained LinkRPC schema plus the HTTP binding of each method. */
export interface ExpandedInterface {
    readonly schema: LinkRpcInterfaceSchema;
    readonly bindings: Readonly<Record<string, OperationBinding>>;
}

const httpErrorSchemaName = 'HttpError';

/** Replaces `type:<hash>` references with local component names, so the result stands alone. */
export function expandInterface(compiled: CompiledInterface, types: TypeTable): ExpandedInterface {
    const reachable = new Set<string>();
    const collect = (schema: unknown) => {
        if (Array.isArray(schema)) {
            schema.forEach(collect);
        } else if (schema !== null && typeof schema === 'object') {
            for (const [key, value] of Object.entries(schema)) {
                if (key === '$ref' && typeof value === 'string' && value.startsWith(typeRefPrefix)) {
                    const hash = value.slice(typeRefPrefix.length);
                    if (reachable.has(hash)) continue;
                    const type = types[hash];
                    if (type === undefined) throw new Error(`${compiled.id}: missing type ${hash}`);
                    reachable.add(hash);
                    collect(type.schema);
                } else {
                    collect(value);
                }
            }
        }
    };
    for (const method of Object.values(compiled.methods)) {
        collect(method.params);
        collect(method.result);
        collect(method.progress);
    }

    const names = new Map<string, string>();
    const used = new Set([httpErrorSchemaName]);
    const ordered = [...reachable].sort((a, b) => compare(types[a]!.name, types[b]!.name) || compare(a, b));
    for (const hash of ordered) {
        const base = types[hash]!.name;
        let name = base;
        for (let i = 2; used.has(name); i++) name = `${base}${i}`;
        used.add(name);
        names.set(hash, name);
    }
    const local = (schema: LinkRpcJsonSchema): LinkRpcJsonSchema => rewriteRefs(schema, hash => `#/components/schemas/${names.get(hash)!}`);

    const schemas: Record<string, LinkRpcJsonSchema> = { [httpErrorSchemaName]: httpErrorSchema };
    for (const hash of ordered) schemas[names.get(hash)!] = local(types[hash]!.schema);

    const methods: Record<string, MethodSchema> = {};
    const bindings: Record<string, OperationBinding> = {};
    for (const [name, method] of Object.entries(compiled.methods)) {
        const annotations = annotationsFor(method.binding.method);
        methods[name] = {
            params: local(method.params),
            result: local(method.result),
            ...(method.progress === undefined ? {} : { serverStream: local(method.progress) }),
            errors: [{ type: httpErrorType, code: 1, message: 'HTTP request failed', data: { $ref: `#/components/schemas/${httpErrorSchemaName}` } }],
            ...(method.description === undefined ? {} : { description: method.description }),
            ...(method.deprecated === true ? { deprecated: true } : {}),
            ...(annotations === undefined ? {} : { annotations }),
            'x-http': { method: method.binding.method, path: method.binding.path, ...method.binding.fixedQuery },
        };
        bindings[name] = method.binding;
    }
    return {
        schema: {
            id: compiled.id,
            hash: '',
            description: compiled.description,
            methods,
            components: { schemas },
        },
        bindings,
    };
}

export const httpErrorSchema: LinkRpcJsonSchema = {
    type: 'object',
    description: 'An HTTP error response.',
    properties: {
        status: { type: 'integer' },
        code: { type: 'string', description: 'The service\'s error code, e.g. ResourceNotFound.' },
        message: { type: 'string' },
        body: true,
    },
    required: ['status', 'message'],
    additionalProperties: false,
};

function annotationsFor(method: HttpMethod): MethodSchema['annotations'] {
    switch (method) {
        case 'GET':
        case 'HEAD':
        case 'OPTIONS':
            return { readOnly: true };
        case 'PUT':
            return { idempotent: true };
        case 'DELETE':
            return { idempotent: true, dangerous: true };
        default:
            return undefined;
    }
}

function rewriteRefs(schema: LinkRpcJsonSchema, replace: (hash: string) => string): LinkRpcJsonSchema {
    const map = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(map);
        if (value !== null && typeof value === 'object') {
            const result: Record<string, unknown> = {};
            for (const [key, child] of Object.entries(value)) {
                result[key] = key === '$ref' && typeof child === 'string' && child.startsWith(typeRefPrefix)
                    ? replace(child.slice(typeRefPrefix.length))
                    : map(child);
            }
            return result;
        }
        return value;
    };
    return map(schema) as LinkRpcJsonSchema;
}

function compare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}
