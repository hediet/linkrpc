import type { LinkRpcJsonSchema } from '@hediet/linkrpc';
import {
    typeRefPrefix,
    type CatalogIndex, type CompiledInterface, type CompiledMethod, type FinalStateVia, type HttpMethod,
    type InterfaceIndexEntry, type OperationBinding, type ParamBinding, type TypeTable,
} from './catalogFormat';
import { nodeRefPrefix, SchemaConverter } from './schemaConverter';
import { childPointer, isObject, type JsonObject, type SpecNode, type SpecSet } from './specSet';
import { mapRefs, TypeStore } from './typeStore';

/** One LinkRPC interface: the operations of some spec files. */
export interface InterfaceSource {
    readonly id: string;
    readonly title?: string;
    /** For example `package-2026-10-01 (2026-10-01)`. */
    readonly version: string;
    /** Spec files whose operations this interface serves, as paths of the {@link SpecSet}. */
    readonly files: readonly string[];
    /**
     * Hosts allowed for specs with a parameterized host (`x-ms-parameterized-host`), e.g.
     * `*.service.example.com`. Operations with a parameterized host are skipped without it.
     */
    readonly allowedHosts?: readonly string[];
    /** Copied to the index for the service's transport, e.g. `{ audience }`. */
    readonly transport?: Readonly<Record<string, string>>;
}

export interface CompileOptions {
    /** Query parameters whose value is fixed to the document's `info.version`, e.g. `api-version`. */
    readonly versionQueryParams?: readonly string[];
    /** Header parameters the transport sets itself (compared case-insensitively). */
    readonly ignoredHeaders?: readonly string[];
    readonly descriptions?: boolean;
    /** Maps an operation to a member name. Default: `Servers_ListByResourceGroup` → `servers.listByResourceGroup`. */
    readonly memberName?: (operation: { operationId?: string; method: HttpMethod; path: string }) => string;
}

export interface CompileResult {
    readonly index: CatalogIndex;
    readonly interfaces: readonly CompiledInterface[];
    readonly types: TypeTable;
    /** Operations left out, with the reason (e.g. form-data uploads). */
    readonly skipped: readonly { readonly interfaceId: string; readonly operation: string; readonly reason: string }[];
}

const defaultIgnoredHeaders = ['accept', 'accept-language', 'content-type', 'x-ms-client-request-id', 'authorization'];
const httpMethods = ['get', 'put', 'post', 'patch', 'delete', 'head', 'options'] as const;

/** Compiles OpenAPI 2/3 operations into LinkRPC interfaces whose named types are shared through one table. */
export function compileOpenApi(
    specs: SpecSet,
    sources: readonly InterfaceSource[],
    catalog: Pick<CatalogIndex, 'source' | 'load' | 'defaultEnabled'>,
    options: CompileOptions = {},
): CompileResult {
    const store = new TypeStore();
    const interfaces: CompiledInterface[] = [];
    const indexEntries: InterfaceIndexEntry[] = [];
    const skipped: { interfaceId: string; operation: string; reason: string }[] = [];
    for (const source of sources) {
        const compiler = new InterfaceCompiler(specs, source, options, (operation, reason) => skipped.push({ interfaceId: source.id, operation, reason }));
        let methods: Map<string, MethodDraft>;
        try {
            methods = compiler.compileMethods();
        } catch (error) {
            skipped.push({ interfaceId: source.id, operation: '*', reason: `interface failed: ${error instanceof Error ? error.message : String(error)}` });
            continue;
        }
        if (methods.size === 0) continue;
        const hashOf = store.add(compiler.converter.nodes);
        const toStored = (schema: LinkRpcJsonSchema) => mapRefs(schema, key => typeRefPrefix + hashOf.get(key)!);
        const storedMethods: Record<string, CompiledMethod> = {};
        for (const [name, method] of methods) {
            storedMethods[name] = {
                ...method,
                params: toStored(method.params),
                result: toStored(method.result),
                ...(method.progress === undefined ? {} : { progress: toStored(method.progress) }),
            };
        }
        interfaces.push({
            id: source.id,
            ...(source.title === undefined ? {} : { title: source.title }),
            description: `${source.title ?? source.id}, version ${source.version}. Generated from OpenAPI; each method is one HTTP operation.`,
            version: source.version,
            methods: storedMethods,
        });
        indexEntries.push({
            id: source.id,
            ...(source.title === undefined ? {} : { title: source.title }),
            version: source.version,
            ...(source.transport === undefined ? {} : { transport: source.transport }),
            methods: [...methods].map(([name, method]) => ({
                name,
                httpMethod: method.binding.method,
                path: method.binding.path,
                ...(method.summary === undefined ? {} : { summary: method.summary }),
            })),
        });
    }
    return {
        index: { formatVersion: 1, ...catalog, interfaces: indexEntries },
        interfaces,
        types: store.toTable(),
        skipped,
    };
}

interface MethodDraft extends CompiledMethod {
    readonly summary?: string;
}

class InterfaceCompiler {
    readonly converter: SchemaConverter;
    private readonly _versionQueryParams: ReadonlySet<string>;
    private readonly _ignoredHeaders: ReadonlySet<string>;

    constructor(
        private readonly _specs: SpecSet,
        private readonly _source: InterfaceSource,
        private readonly _options: CompileOptions,
        private readonly _skip: (operation: string, reason: string) => void,
    ) {
        this.converter = new SchemaConverter(_specs, _source.files, { descriptions: _options.descriptions ?? true });
        this._versionQueryParams = new Set(_options.versionQueryParams ?? ['api-version']);
        this._ignoredHeaders = new Set((_options.ignoredHeaders ?? defaultIgnoredHeaders).map(name => name.toLowerCase()));
    }

    compileMethods(): Map<string, MethodDraft> {
        const methods = new Map<string, MethodDraft>();
        for (const file of this._source.files) {
            const document = this._specs.document(file);
            const basePath = typeof document.basePath === 'string' && document.basePath !== '/' ? document.basePath.replace(/\/$/, '') : '';
            for (const pathsKey of ['paths', 'x-ms-paths']) {
                const paths = document[pathsKey];
                if (!isObject(paths)) continue;
                for (const [path, pathItem] of Object.entries(paths)) {
                    if (!isObject(pathItem)) continue;
                    for (const method of httpMethods) {
                        const operation = pathItem[method];
                        if (!isObject(operation)) continue;
                        const httpMethod = method.toUpperCase() as HttpMethod;
                        const label = typeof operation.operationId === 'string' ? operation.operationId : `${httpMethod} ${path}`;
                        try {
                            const draft = this._compileOperation(document, file, basePath + path, httpMethod, pathItem, operation,
                                childPointer('', pathsKey, path));
                            const name = uniqueName(methods, (this._options.memberName ?? defaultMemberName)({
                                ...(typeof operation.operationId === 'string' ? { operationId: operation.operationId } : {}),
                                method: httpMethod,
                                path,
                            }));
                            methods.set(name, draft);
                        } catch (error) {
                            if (!(error instanceof UnsupportedOperation)) throw error;
                            this._skip(label, error.message);
                        }
                    }
                }
            }
        }
        return methods;
    }

    private _compileOperation(
        document: JsonObject, file: string, pathTemplate: string, method: HttpMethod,
        pathItem: JsonObject, operation: JsonObject, pathPointer: string,
    ): MethodDraft {
        const isOpenApi3 = typeof document.openapi === 'string';
        const [path, inlineQuery] = splitInlineQuery(pathTemplate);
        const fixedQuery: Record<string, string> = { ...inlineQuery };
        const properties: Record<string, LinkRpcJsonSchema> = {};
        const required: string[] = [];
        const bindings: ParamBinding[] = [];
        const usedKeys = new Set<string>();
        const addParam = (binding: Omit<ParamBinding, 'name'>, schema: LinkRpcJsonSchema, isRequired: boolean) => {
            const preferred = binding.wireName.replace(/^\$/, '');
            const name = usedKeys.has(preferred) ? binding.wireName : preferred;
            if (usedKeys.has(name)) throw new UnsupportedOperation(`duplicate parameter ${name}`);
            usedKeys.add(name);
            properties[name] = schema;
            if (isRequired) required.push(name);
            bindings.push({ ...binding, name });
        };

        const host = this._parameterizedHost(document, file);
        if (host !== undefined) {
            for (const parameter of host.parameters) {
                const raw = parameter.value as JsonObject;
                addParam({
                    in: 'host',
                    wireName: String(raw.name),
                    ...(raw['x-ms-skip-url-encoding'] === true ? { skipEncoding: true } : {}),
                }, this._describe(this.converter.convert(raw, parameter.file, 'input'), raw.description), true);
            }
        }

        for (const parameter of this._parameters(file, pathItem, operation, pathPointer, method)) {
            const raw = parameter.value as JsonObject;
            const where = raw.in;
            const wireName = String(raw.name);
            if (where === 'formData') throw new UnsupportedOperation('form-data parameters');
            if (where === 'body') {
                this._assertJsonBody(document, operation);
                addParam({ in: 'body', wireName: 'body' }, this.converter.convert(raw.schema, parameter.file, 'input'), raw.required === true);
                continue;
            }
            if (where === 'query' && this._versionQueryParams.has(wireName)) {
                fixedQuery[wireName] = versionOf(document, raw);
                continue;
            }
            if (where === 'header' && this._ignoredHeaders.has(wireName.toLowerCase())) continue;
            if (where === 'cookie') throw new UnsupportedOperation('cookie parameters');
            if (where !== 'path' && where !== 'query' && where !== 'header') continue;
            const schemaSource = isOpenApi3 ? raw.schema : raw;
            const schema = this._describe(this.converter.convert(schemaSource, parameter.file, 'input'), raw.description);
            const explode = isOpenApi3 ? raw.explode !== false : raw.collectionFormat === 'multi';
            addParam({
                in: where,
                wireName,
                ...(raw['x-ms-skip-url-encoding'] === true || raw.allowReserved === true ? { skipEncoding: true } : {}),
                ...(where === 'query' && explode ? { explode: true } : {}),
            }, schema, where === 'path' || raw.required === true);
        }
        if (isOpenApi3 && operation.requestBody !== undefined) {
            const body = this._specs.deref({ file, pointer: childPointer(pathPointer, method.toLowerCase(), 'requestBody'), value: operation.requestBody });
            const content = isObject(body.value) ? jsonContent(body.value.content) : undefined;
            if (content === undefined) throw new UnsupportedOperation('non-JSON request body');
            addParam({ in: 'body', wireName: 'body' }, this.converter.convert(content.schema, body.file, 'input'),
                isObject(body.value) && body.value.required === true);
        }

        const lroOptions = isObject(operation['x-ms-long-running-operation-options']) ? operation['x-ms-long-running-operation-options'] : {};
        const isLro = operation['x-ms-long-running-operation'] === true;
        const pageable = isObject(operation['x-ms-pageable']) ? operation['x-ms-pageable'] : undefined;
        const binding: OperationBinding = {
            method,
            ...(host === undefined ? {} : { host: { template: host.template, allowedHosts: host.allowedHosts } }),
            path,
            fixedQuery,
            params: bindings,
            ...(isLro ? { lro: { finalStateVia: finalStateVia(lroOptions['final-state-via'], method) } } : {}),
            ...(pageable !== undefined ? {
                pageable: {
                    itemName: typeof pageable.itemName === 'string' ? pageable.itemName : 'value',
                    nextLinkName: pageable.nextLinkName === null ? null : typeof pageable.nextLinkName === 'string' ? pageable.nextLinkName : 'nextLink',
                },
            } : {}),
        };

        const description = typeof operation.description === 'string' ? operation.description.trim()
            : typeof operation.summary === 'string' ? operation.summary.trim() : undefined;
        const summary = typeof operation.summary === 'string' ? operation.summary.trim() : description === undefined ? undefined : firstSentence(description);
        return {
            ...(description ? { description } : {}),
            ...(summary ? { summary } : {}),
            ...(operation.deprecated === true ? { deprecated: true } : {}),
            params: { type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false },
            result: this._result(file, operation, pathPointer, method, isOpenApi3, lroOptions, binding),
            ...(isLro ? { progress: progressSchema } : {}),
            binding,
        };
    }

    private _parameterizedHost(document: JsonObject, file: string): { template: string; allowedHosts: readonly string[]; parameters: SpecNode[] } | undefined {
        const raw = document['x-ms-parameterized-host'];
        if (!isObject(raw) || typeof raw.hostTemplate !== 'string') return undefined;
        const allowedHosts = this._source.allowedHosts ?? [];
        if (allowedHosts.length === 0) throw new UnsupportedOperation('parameterized host without allowed hosts');
        const parameters = (Array.isArray(raw.parameters) ? raw.parameters : []).map((value, index) =>
            this._specs.deref({ file, pointer: childPointer('/x-ms-parameterized-host/parameters', index), value }));
        const template = (raw.useSchemePrefix === false ? '' : 'https://') + raw.hostTemplate;
        return { template, allowedHosts, parameters };
    }

    private _parameters(file: string, pathItem: JsonObject, operation: JsonObject, pathPointer: string, method: HttpMethod): SpecNode[] {
        const byKey = new Map<string, SpecNode>();
        const add = (list: unknown, pointer: string) => {
            if (!Array.isArray(list)) return;
            list.forEach((value, index) => {
                const node = this._specs.deref({ file, pointer: childPointer(pointer, index), value });
                if (!isObject(node.value)) return;
                byKey.set(`${node.value.in}|${node.value.name}`, node);
            });
        };
        add(pathItem.parameters, childPointer(pathPointer, 'parameters'));
        add(operation.parameters, childPointer(pathPointer, method.toLowerCase(), 'parameters'));
        return [...byKey.values()];
    }

    private _result(
        file: string, operation: JsonObject, pathPointer: string, method: HttpMethod, isOpenApi3: boolean,
        lroOptions: JsonObject, binding: OperationBinding,
    ): LinkRpcJsonSchema {
        if (method === 'HEAD') return { type: 'boolean', description: 'Whether the resource exists (2xx rather than 404).' };
        const responses = isObject(operation.responses) ? operation.responses : {};
        const success: { code: number; schema: { raw: unknown; file: string } | undefined }[] = [];
        for (const [code, value] of Object.entries(responses)) {
            const status = Number(code);
            if (!(status >= 200 && status < 300)) continue;
            const response = this._specs.deref({ file, pointer: childPointer(pathPointer, method.toLowerCase(), 'responses', code), value });
            const raw = !isObject(response.value) ? undefined
                : isOpenApi3 ? jsonContent(response.value.content)?.schema
                : response.value.schema;
            success.push({ code: status, schema: raw === undefined ? undefined : { raw, file: response.file } });
        }
        success.sort((a, b) => a.code - b.code);
        let chosen: { raw: unknown; file: string } | undefined;
        if (binding.lro !== undefined && typeof lroOptions['final-state-schema'] === 'string') {
            chosen = { raw: { $ref: lroOptions['final-state-schema'] }, file };
        } else {
            const preferred = binding.lro !== undefined ? [200, 201] : [200, 201, 202, 203, 206];
            chosen = preferred.map(code => success.find(entry => entry.code === code)?.schema).find(schema => schema !== undefined);
            // A long-running POST that only declares 202 returns its final operation status.
            if (chosen === undefined && binding.lro !== undefined && method === 'POST') chosen = success.find(entry => entry.code === 202)?.schema;
        }
        if (method === 'DELETE' && binding.lro !== undefined && chosen === undefined) return { type: 'null' };
        if (chosen === undefined) return { type: 'null' };
        const schema = this.converter.convert(chosen.raw, chosen.file, 'output');
        if (binding.pageable !== undefined) {
            return {
                type: 'object',
                properties: {
                    value: { type: 'array', items: this._itemsOf(schema, binding.pageable.itemName) },
                    truncated: { type: 'boolean', description: 'More items exist than the service returns in one call.' },
                },
                required: ['value', 'truncated'],
                additionalProperties: false,
            };
        }
        const mayBeEmpty = binding.lro === undefined && success.some(entry => entry.schema === undefined);
        return mayBeEmpty ? { anyOf: [schema, { type: 'null' }] } : schema;
    }

    /** The item schema of a page's `itemName` array property, following references to named types. */
    private _itemsOf(page: LinkRpcJsonSchema, itemName: string): LinkRpcJsonSchema {
        let current: LinkRpcJsonSchema | undefined = page;
        for (let depth = 0; depth < 10 && typeof current === 'object' && '$ref' in current; depth++) {
            current = this.converter.nodes.get(current.$ref.slice(nodeRefPrefix.length))?.schema;
        }
        if (typeof current !== 'object' || !('properties' in current) || current.properties === undefined) return true;
        let property: LinkRpcJsonSchema | undefined = current.properties[itemName];
        for (let depth = 0; depth < 10 && typeof property === 'object' && '$ref' in property; depth++) {
            property = this.converter.nodes.get(property.$ref.slice(nodeRefPrefix.length))?.schema;
        }
        return typeof property === 'object' && 'items' in property && property.items !== undefined && property.items !== false
            ? property.items
            : true;
    }

    private _assertJsonBody(document: JsonObject, operation: JsonObject): void {
        const consumes = Array.isArray(operation.consumes) ? operation.consumes : Array.isArray(document.consumes) ? document.consumes : ['application/json'];
        if (!consumes.some(type => typeof type === 'string' && /json/i.test(type))) throw new UnsupportedOperation('non-JSON request body');
    }

    private _describe(schema: LinkRpcJsonSchema, description: unknown): LinkRpcJsonSchema {
        if (this._options.descriptions === false || typeof description !== 'string' || description.trim() === '' || typeof schema === 'boolean') return schema;
        return { ...schema, description: description.trim() };
    }
}

class UnsupportedOperation extends Error { }

const progressSchema: LinkRpcJsonSchema = {
    type: 'object',
    properties: {
        status: { type: 'string', description: 'For example InProgress, Succeeded, Failed.' },
        percentComplete: { type: 'number' },
    },
    required: ['status'],
    additionalProperties: false,
};

export function defaultMemberName(operation: { operationId?: string; method: HttpMethod; path: string }): string {
    if (operation.operationId === undefined) {
        const words = operation.path.split(/[^A-Za-z0-9]+/).filter(word => word !== '');
        return camel([operation.method.toLowerCase(), ...words]);
    }
    const [group, ...rest] = operation.operationId.split('_').filter(part => part !== '');
    if (rest.length === 0) return lowerFirst(group ?? operation.method.toLowerCase());
    return `${lowerFirst(group!)}.${lowerFirst(rest.join(''))}`;
}

function uniqueName(existing: ReadonlyMap<string, unknown>, name: string): string {
    if (!existing.has(name)) return name;
    for (let i = 2; ; i++) {
        if (!existing.has(`${name}${i}`)) return `${name}${i}`;
    }
}

function camel(words: readonly string[]): string {
    return words.map((word, index) => index === 0 ? word.toLowerCase() : word[0]!.toUpperCase() + word.slice(1)).join('');
}

function lowerFirst(value: string): string {
    return value.length === 0 ? value : value[0]!.toLowerCase() + value.slice(1);
}

function firstSentence(text: string): string {
    const sentence = /^[\s\S]*?[.!?](\s|$)/.exec(text)?.[0]?.trim() ?? text;
    return sentence.length > 200 ? `${sentence.slice(0, 197)}...` : sentence;
}

function splitInlineQuery(pathTemplate: string): [string, Record<string, string>] {
    const index = pathTemplate.indexOf('?');
    if (index === -1) return [pathTemplate, {}];
    return [pathTemplate.slice(0, index), Object.fromEntries(new URLSearchParams(pathTemplate.slice(index + 1)))];
}

function versionOf(document: JsonObject, parameter: JsonObject): string {
    if (Array.isArray(parameter.enum) && parameter.enum.length === 1) return String(parameter.enum[0]);
    if (isObject(parameter.schema) && typeof parameter.schema.default === 'string') return parameter.schema.default;
    const info = isObject(document.info) ? document.info : {};
    if (typeof info.version !== 'string') throw new UnsupportedOperation('no version for the version query parameter');
    return info.version;
}

function finalStateVia(value: unknown, method: HttpMethod): FinalStateVia {
    if (value === 'azure-async-operation' || value === 'location' || value === 'original-uri' || value === 'operation-location') return value;
    return method === 'PUT' || method === 'PATCH' ? 'original-uri' : 'location';
}

function jsonContent(content: unknown): { schema: unknown } | undefined {
    if (!isObject(content)) return undefined;
    const key = Object.keys(content).find(type => /json/i.test(type));
    const value = key === undefined ? undefined : content[key];
    return isObject(value) ? { schema: value.schema } : undefined;
}
