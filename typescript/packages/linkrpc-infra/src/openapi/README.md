# OpenAPI → LinkRPC

Compiles OpenAPI 2/3 specs into typed LinkRPC interfaces and serves them over an HTTP transport,
loading interfaces on demand. It knows nothing about any particular API: credentials, hosts and
which specs to compile come from the caller.

```text
spec files ──compileOpenApi──▶ catalog directory ──Catalog + OpenApiService──▶ hub
                               catalog.json      index: interfaces, methods, summaries (searchable)
                               interfaces/*.json one file per interface, read when enabled
                               types.json        every named type once, keyed by content hash
```

- `@hediet/linkrpc-infra/openapi`: the catalog format, `expandInterface`, the HTTP runtime
  (`invokeOperation`, `HttpTransport`), `openapi.catalog` and the `openapi.httpError` error.
- `@hediet/linkrpc-infra/openapi/node`: everything that touches files: `compileOpenApi` with
  `SpecSet`, `writeCatalog`, `Catalog` and `OpenApiService`.

## Compiling

`compileOpenApi(specs, interfaces, catalogOptions)` maps each operation to one request method:

- **Names:** `operationId` `Servers_ListByResourceGroup` → member `servers.listByResourceGroup`.
- **Params:** one flat object: path, query and header parameters by name (a leading `$` is dropped,
  e.g. `filter`), the body as `body`. Path parameters are required. Query parameters such as
  `api-version` are fixed to the document's version, so a new version is a new interface hash.
  Flat params let capabilities pin values, e.g. `resourceGroupName: { exact: "rg" }`.
- **Hosts:** specs with `x-ms-parameterized-host` get the host as a param (e.g. `endpoint`). They
  are only compiled with `allowedHosts` (e.g. `*.example.com`); calls with other hosts are rejected
  as invalid params before any request, so credentials never leave the allowed hosts.
- **Schemas:** `allOf` is flattened; a base type with a discriminator becomes a `oneOf` of its
  subtypes. Request schemas (`…Input`) are closed objects without read-only properties; response
  schemas are open, because specs underdeclare responses.
- **Results:** the 200/201 schema; for `x-ms-long-running-operation` the final-state schema; for
  `x-ms-pageable` `{ value, truncated }`; for `HEAD` a boolean.
- **Types:** stored once per structure. A type's hash covers everything it references (partition
  refinement, then a canonical traversal), so it does not depend on what else is compiled.
- Operations with form-data or non-JSON bodies are skipped and reported in `skipped`.

## Serving

`OpenApiService.create({ catalog, adapterFor, statePath })`, then `attach(services)` per hub connection:

- `openapi.catalog` is always registered: `search`, `listInterfaces`, `describe` (the full schema
  and hash of any interface, enabled or not), `enable`, `disable`.
- Generated interfaces are registered while enabled: all of them for `load: "all"`, otherwise
  `defaultEnabled` plus what callers enable. `persist: true` writes the choice to `statePath`.
  Calling an interface that is not enabled fails with "method not found".
- `adapterFor(entry)` returns the `HttpTransport` (which adds credentials) and base URL per
  interface; `entry.transport` carries per-interface settings from compilation, e.g. a token audience.
- A call validates its params, sends the request (only to the origin it addressed, including next
  links and polling URLs), waits for long-running operations (`azure-asyncoperation`,
  `operation-location`, `location`, or `provisioningState`; progress is streamed), follows pages up
  to `maxItems`, and returns HTTP errors as the application error `openapi.httpError`.
