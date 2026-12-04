import type { LinkRpcJsonSchema } from '@hediet/linkrpc';

/**
 * The output of {@link import('./compiler.js').compileOpenApi}: a directory with
 *
 * - `catalog.json` ({@link CatalogIndex}): every interface with its method names, small enough to search in memory,
 * - `interfaces/<interfaceId>.json` ({@link CompiledInterface}): one file per interface, read when it is enabled,
 * - `types.json` ({@link TypeTable}): every named type once, keyed by its content hash and shared by all interfaces.
 *
 * Stored schemas refer to types with `{ "$ref": "type:<hash>" }`; {@link import('./runtime/catalog.js').Catalog}
 * expands them into ordinary `#/components/schemas/<name>` references of one self-contained interface.
 */
export interface CatalogIndex {
    readonly formatVersion: 1;
    /** Which specs this catalog was compiled from, e.g. a repository and commit. */
    readonly source: Readonly<Record<string, string>>;
    /** `all`: serve every interface. `onDemand`: serve `defaultEnabled` and what callers enable. */
    readonly load: 'all' | 'onDemand';
    readonly defaultEnabled: readonly string[];
    readonly interfaces: readonly InterfaceIndexEntry[];
}

export interface InterfaceIndexEntry {
    readonly id: string;
    readonly title?: string;
    /** For example the spec's tag and api-versions. Part of the interface's description, so it changes its hash. */
    readonly version: string;
    /** Opaque settings for the service's transport, e.g. a token audience. */
    readonly transport?: Readonly<Record<string, string>>;
    readonly methods: readonly MethodIndexEntry[];
}

export interface MethodIndexEntry {
    readonly name: string;
    readonly httpMethod: HttpMethod;
    readonly path: string;
    readonly summary?: string;
}

export interface CompiledInterface {
    readonly id: string;
    readonly title?: string;
    readonly description: string;
    readonly version: string;
    readonly methods: Readonly<Record<string, CompiledMethod>>;
}

export interface CompiledMethod {
    readonly description?: string;
    readonly deprecated?: boolean;
    readonly params: StoredSchema;
    readonly result: StoredSchema;
    /** Present for long-running operations: the progress messages streamed while waiting. */
    readonly progress?: StoredSchema;
    readonly binding: OperationBinding;
}

export type HttpMethod = 'GET' | 'PUT' | 'PATCH' | 'POST' | 'DELETE' | 'HEAD' | 'OPTIONS';

/** How a call's params become an HTTP request, and how its response becomes the result. */
export interface OperationBinding {
    readonly method: HttpMethod;
    /**
     * Present when the spec takes the host as a parameter (`x-ms-parameterized-host`): the base URL is
     * built from `template` and `host` params and must be https on one of `allowedHosts`
     * (`*.example.com` matches any subdomain). Otherwise the adapter's base URL is used.
     */
    readonly host?: { readonly template: string; readonly allowedHosts: readonly string[] };
    /** Path template relative to the base URL, e.g. `/subscriptions/{subscriptionId}/...`. */
    readonly path: string;
    /** Query parameters with fixed values, e.g. `{ "api-version": "2026-10-01" }`. */
    readonly fixedQuery: Readonly<Record<string, string>>;
    readonly params: readonly ParamBinding[];
    readonly lro?: { readonly finalStateVia: FinalStateVia };
    /** The result is a list: follow `nextLinkName` (if any) and return `{ value, truncated }`. */
    readonly pageable?: { readonly itemName: string; readonly nextLinkName: string | null };
}

export type FinalStateVia = 'azure-async-operation' | 'location' | 'original-uri' | 'operation-location';

export interface ParamBinding {
    /** Key in the call's params. */
    readonly name: string;
    readonly in: 'host' | 'path' | 'query' | 'header' | 'body';
    /** Name on the wire. */
    readonly wireName: string;
    readonly skipEncoding?: boolean;
    /** How query arrays are sent: joined with commas (default) or repeated. */
    readonly explode?: boolean;
}

/** A {@link LinkRpcJsonSchema} whose `$ref`s are `type:<hash>` keys of the {@link TypeTable}. */
export type StoredSchema = LinkRpcJsonSchema;

export type TypeHash = string;

export type TypeTable = Readonly<Record<TypeHash, StoredType>>;

export interface StoredType {
    readonly name: string;
    readonly schema: StoredSchema;
}

export const typeRefPrefix = 'type:';

export const catalogFiles = {
    index: 'catalog.json',
    types: 'types.json',
    interfaceFile: (interfaceId: string) => `interfaces/${interfaceId}.json`,
} as const;
