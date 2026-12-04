import type { LinkRpcJsonSchema, ObjectSchema } from '@hediet/linkrpc';
import { childPointer, isObject, type JsonObject, type SpecNode, type SpecSet } from './specSet';

/**
 * `input` schemas describe what callers send: closed objects without read-only properties, so
 * typos and server-owned fields are rejected. `output` schemas describe responses: open objects,
 * because specs often underdeclare what services return.
 */
export type Variant = 'input' | 'output';

export interface TypeNode {
    readonly name: string;
    /** Refers to other nodes with `{ "$ref": "node:<key>" }`. */
    readonly schema: LinkRpcJsonSchema;
}

export const nodeRefPrefix = 'node:';

export interface ConverterOptions {
    /** Keep `description`s. They are the largest part of most specs, and the most useful for discovery. */
    readonly descriptions: boolean;
}

/**
 * Converts the OpenAPI schemas of one interface into LinkRPC's JSON Schema subset. Every `$ref` target
 * becomes a named {@link TypeNode}; `allOf` is flattened into one object, and a base type with a
 * discriminator becomes a `oneOf` of its subtypes found in the interface's files.
 */
export class SchemaConverter {
    readonly nodes = new Map<string, TypeNode>();
    private _subtypes: Map<string, readonly SpecNode[]> | undefined;

    constructor(
        private readonly _specs: SpecSet,
        /** Files whose definitions may extend base types, i.e. the interface's own spec files. */
        private readonly _scopeFiles: readonly string[],
        private readonly _options: ConverterOptions,
    ) { }

    convert(raw: unknown, file: string, variant: Variant): LinkRpcJsonSchema {
        if (raw === undefined || raw === true) return true;
        if (raw === false) return false;
        if (!isObject(raw)) return true;
        const nullable = raw['x-nullable'] === true || raw.nullable === true;
        const schema = typeof raw.$ref === 'string'
            ? this._withDescription(this._ref(this._specs.resolve(raw.$ref, file), variant), raw)
            : this._convertInline(raw, file, variant);
        return nullable ? { anyOf: [schema, { type: 'null' }] } : schema;
    }

    private _ref(node: SpecNode, variant: Variant): LinkRpcJsonSchema {
        const target = this._specs.deref(node);
        if (this._discriminatorOf(target) !== undefined && this._descendants(target).length > 0) {
            return this._polymorphicRef(target, variant);
        }
        return this._plainRef(target, variant, '');
    }

    private _plainRef(node: SpecNode, variant: Variant, nameSuffix: string): LinkRpcJsonSchema {
        const key = `${variant}|plain|${node.file}#${node.pointer}`;
        if (!this.nodes.has(key)) {
            const name = typeName(node, variant, nameSuffix);
            this.nodes.set(key, { name, schema: true });
            this.nodes.set(key, { name, schema: this._convertDefinition(node, variant) });
        }
        return { $ref: nodeRefPrefix + key };
    }

    private _polymorphicRef(base: SpecNode, variant: Variant): LinkRpcJsonSchema {
        const key = `${variant}|poly|${base.file}#${base.pointer}`;
        if (!this.nodes.has(key)) {
            const name = typeName(base, variant, '');
            this.nodes.set(key, { name, schema: true });
            const branches = [base, ...this._descendants(base)].map(node =>
                this._plainRef(node, variant, this._descendants(node).length > 0 ? 'Base' : ''));
            this.nodes.set(key, {
                name,
                schema: { oneOf: branches, discriminator: { propertyName: this._discriminatorOf(base)! } },
            });
        }
        return { $ref: nodeRefPrefix + key };
    }

    private _convertDefinition(node: SpecNode, variant: Variant): LinkRpcJsonSchema {
        const raw = node.value;
        if (!isObject(raw)) return true;
        const schema = this._convertInline(raw, node.file, variant);
        const discriminator = this._discriminatorOf(node);
        const value = this._discriminatorValue(node);
        if (discriminator === undefined || value === undefined || !isObjectSchema(schema)) return schema;
        // A subtype pins the discriminator to its own value.
        return {
            ...schema,
            properties: { ...schema.properties, [discriminator]: { const: value } },
            required: unique([...(schema.required ?? []), discriminator]),
        };
    }

    private _convertInline(raw: JsonObject, file: string, variant: Variant): LinkRpcJsonSchema {
        const schema = this._convertStructure(raw, file, variant);
        return this._withDescription(schema, raw);
    }

    private _convertStructure(raw: JsonObject, file: string, variant: Variant): LinkRpcJsonSchema {
        const allOf = Array.isArray(raw.allOf) ? raw.allOf : [];
        if (allOf.length === 1 && raw.properties === undefined && raw.type === undefined && raw.additionalProperties === undefined) {
            return this.convert(allOf[0], file, variant);
        }
        if (allOf.length > 0 || raw.properties !== undefined || raw.type === 'object' || raw.additionalProperties !== undefined) {
            return this._convertObject(raw, file, variant);
        }
        for (const keyword of ['oneOf', 'anyOf'] as const) {
            const branches = raw[keyword];
            if (Array.isArray(branches)) {
                const converted = branches.map(branch => this.convert(branch, file, variant));
                const propertyName = isObject(raw.discriminator) ? raw.discriminator.propertyName : undefined;
                return keyword === 'oneOf'
                    ? { oneOf: converted, ...(typeof propertyName === 'string' ? { discriminator: { propertyName } } : {}) }
                    : { anyOf: converted };
            }
        }
        if (raw.const !== undefined) return { const: raw.const as never };
        if (Array.isArray(raw.enum)) return { enum: raw.enum as never[] };
        if (Array.isArray(raw.type)) {
            return { anyOf: raw.type.map(type => this._convertStructure({ ...raw, type }, file, variant)) };
        }
        switch (raw.type) {
            case 'string':
            case 'file':
                return { type: 'string' };
            case 'integer':
                return typeof raw.format === 'string' ? { type: 'integer', format: raw.format } : { type: 'integer' };
            case 'number':
                return { type: 'number' };
            case 'boolean':
                return { type: 'boolean' };
            case 'null':
                return { type: 'null' };
            case 'array':
                return { type: 'array', items: this.convert(raw.items, file, variant) };
            default:
                return true;
        }
    }

    private _convertObject(raw: JsonObject, file: string, variant: Variant): LinkRpcJsonSchema {
        const properties = new Map<string, LinkRpcJsonSchema>();
        const required = new Set<string>();
        let additionalProperties: { raw: unknown; file: string } | undefined;
        const collect = (source: JsonObject, sourceFile: string, seen: ReadonlySet<string>) => {
            for (const part of Array.isArray(source.allOf) ? source.allOf : []) {
                if (!isObject(part)) continue;
                if (typeof part.$ref === 'string') {
                    const base = this._specs.deref(this._specs.resolve(part.$ref, sourceFile));
                    const id = `${base.file}#${base.pointer}`;
                    if (!seen.has(id) && isObject(base.value)) collect(base.value, base.file, new Set([...seen, id]));
                } else {
                    collect(part, sourceFile, seen);
                }
            }
            for (const [name, property] of Object.entries(isObject(source.properties) ? source.properties : {})) {
                if (variant === 'input' && !isWritable(property)) {
                    properties.delete(name);
                    required.delete(name);
                    continue;
                }
                properties.set(name, this.convert(property, sourceFile, variant));
            }
            for (const name of Array.isArray(source.required) ? source.required : []) {
                if (typeof name === 'string') required.add(name);
            }
            if (source.additionalProperties !== undefined) additionalProperties = { raw: source.additionalProperties, file: sourceFile };
        };
        collect(raw, file, new Set());
        const requiredNames = [...required].filter(name => properties.has(name));
        const schema: ObjectSchema = {
            type: 'object',
            additionalProperties: this._additionalProperties(additionalProperties, properties.size > 0, variant),
        };
        if (properties.size > 0) schema.properties = Object.fromEntries(properties);
        if (requiredNames.length > 0) schema.required = requiredNames;
        return schema;
    }

    private _additionalProperties(declared: { raw: unknown; file: string } | undefined, hasProperties: boolean, variant: Variant): LinkRpcJsonSchema | false {
        if (declared === undefined) return variant === 'input' && hasProperties ? false : true;
        if (declared.raw === false) return false;
        if (declared.raw === true || (isObject(declared.raw) && Object.keys(declared.raw).length === 0)) return true;
        return this.convert(declared.raw, declared.file, variant);
    }

    private _withDescription(schema: LinkRpcJsonSchema, raw: JsonObject): LinkRpcJsonSchema {
        const description = typeof raw.description === 'string' ? raw.description.trim() : '';
        if (!this._options.descriptions || description === '' || typeof schema === 'boolean') return schema;
        return { ...schema, description };
    }

    private _discriminatorOf(node: SpecNode, seen = new Set<string>()): string | undefined {
        const raw = node.value;
        if (!isObject(raw)) return undefined;
        if (typeof raw.discriminator === 'string') return raw.discriminator;
        if (isObject(raw.discriminator) && typeof raw.discriminator.propertyName === 'string') return raw.discriminator.propertyName;
        for (const parent of this._parents(node)) {
            const id = `${parent.file}#${parent.pointer}`;
            if (seen.has(id)) continue;
            seen.add(id);
            const discriminator = this._discriminatorOf(parent, seen);
            if (discriminator !== undefined) return discriminator;
        }
        return undefined;
    }

    private _discriminatorValue(node: SpecNode): string | undefined {
        const raw = node.value;
        if (!isObject(raw) || this._parents(node).length === 0) return undefined;
        if (typeof raw['x-ms-discriminator-value'] === 'string') return raw['x-ms-discriminator-value'];
        return definitionName(node);
    }

    private _parents(node: SpecNode): SpecNode[] {
        const raw = node.value;
        if (!isObject(raw) || !Array.isArray(raw.allOf)) return [];
        return raw.allOf.flatMap(part => isObject(part) && typeof part.$ref === 'string'
            ? [this._specs.deref(this._specs.resolve(part.$ref, node.file))]
            : []);
    }

    private _descendants(base: SpecNode): readonly SpecNode[] {
        const index = this._subtypeIndex();
        const result: SpecNode[] = [];
        const seen = new Set<string>();
        const visit = (node: SpecNode) => {
            for (const child of index.get(`${node.file}#${node.pointer}`) ?? []) {
                const id = `${child.file}#${child.pointer}`;
                if (seen.has(id)) continue;
                seen.add(id);
                result.push(child);
                visit(child);
            }
        };
        visit(base);
        return result;
    }

    private _subtypeIndex(): Map<string, readonly SpecNode[]> {
        if (this._subtypes !== undefined) return this._subtypes;
        const index = new Map<string, SpecNode[]>();
        for (const file of this._scopeFiles) {
            const document = this._specs.document(file);
            const containers: [string, unknown][] = [
                ['/definitions', document.definitions],
                ['/components/schemas', isObject(document.components) ? document.components.schemas : undefined],
            ];
            for (const [containerPointer, container] of containers) {
                if (!isObject(container)) continue;
                for (const [name, value] of Object.entries(container)) {
                    const node: SpecNode = { file, pointer: childPointer(containerPointer, name), value };
                    for (const parent of this._parents(node)) {
                        const id = `${parent.file}#${parent.pointer}`;
                        const children = index.get(id) ?? [];
                        children.push(node);
                        index.set(id, children);
                    }
                }
            }
        }
        this._subtypes = index;
        return index;
    }
}

function isWritable(property: unknown): boolean {
    if (!isObject(property)) return true;
    if (property.readOnly === true) return false;
    const mutability = property['x-ms-mutability'];
    return !Array.isArray(mutability) || mutability.includes('create') || mutability.includes('update');
}

function isObjectSchema(schema: LinkRpcJsonSchema): schema is Extract<LinkRpcJsonSchema, { type: 'object' }> {
    return typeof schema === 'object' && 'type' in schema && schema.type === 'object';
}

export function definitionName(node: SpecNode): string {
    const segments = node.pointer.split('/');
    return segments[segments.length - 1]!.replace(/~1/g, '/').replace(/~0/g, '~');
}

function typeName(node: SpecNode, variant: Variant, suffix: string): string {
    const base = definitionName(node).replace(/[^A-Za-z0-9_]/g, '_');
    return base + suffix + (variant === 'input' ? 'Input' : '');
}

function unique<T>(values: readonly T[]): T[] {
    return [...new Set(values)];
}
