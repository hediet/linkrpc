# `@hediet/linkrpc-infra`

Reusable infrastructure protocols and adapters built on LinkRPC.

## Approval clients

[`@hediet/linkrpc-infra/approval`](src/approval/README.md) provides observable
approval clients, manifest aggregation, and permission/discovery helpers.
It depends on core LinkRPC, not the hub package. The CLI and hub consume these
helpers directly; terminal prompting remains outside infra.

## Process consoles (`linkrpc.console`)

`@hediet/linkrpc-infra/console` defines the console protocol as the interface
template `linkrpc.console.v1` (`ConsoleTemplate`), and `ConsoleHost`, a
server-side implementation for one console. Like JSON-RPC connection
forwarding, the template has a `params` schema argument that selects the
console: a service with one console uses `{}`, a process manager uses an
address. Instantiating the template tags the containing interface with
`linkrpc.console`. Generic clients such as `linkrpc attach <serviceId>` find
consoles through these directory tags, read the instance's wire methods and
params schema from the reflected template metadata, and work with every
implementation.

- `info({ params })` reports the mode (`pipe` or `tty`), TTY size, deliverable
  signals, and whether a process runs.
- `attach({ params, interactive?, size?, replay? })` is one bidirectional
  stream. The server sends `console` first, then
  the replay (`output` chunks for pipes, one `screen` for TTYs), then `live`,
  followed by live `output`, `started`, `exit`, `resized`, and `notice` events.
  The client sends `input` bytes, `resize`, and `signal`. Data is base64-encoded
  bytes, so terminal escape sequences and partial UTF-8 characters survive.
- Multiple attachments share input and observe the same output. Read-only
  attachments (`interactive: false`) cannot send input. A TTY adopts the size of
  the most recent interactive attachment.
- Cancelling an attachment detaches; it never stops the process. `attach`
  completes when no process runs and none is pending, returning the last exit.

A single console can use the standalone `consoleInterface` (`linkrpc.console`,
with wire methods `info` and `attach` and empty params):

```ts
import { ConsoleHost } from '@hediet/linkrpc-infra/console';

const processConsole = new ConsoleHost({
    mode: 'pipe',
    signals: ['SIGINT', 'SIGKILL'],
    backend: { write: data => child.stdin.write(data), resize: () => {}, signal: s => child.kill(s) },
});
processConsole.register(connection, 'my/service');
processConsole.started(child.pid);
child.stdout.on('data', data => processConsole.output('stdout', data));
child.on('exit', (code, signal) => { processConsole.exited({ code, signal }); processConsole.finish(); });
```

A service with several consoles embeds the template in its own interface and
routes `params` with `consoleHandlers`:

```ts
import { ConsoleTemplate, consoleHandlers } from '@hediet/linkrpc-infra/console';

const workers = defineInterface({ id: 'example.workers' }, {
    consoles: ConsoleTemplate({ params: z.object({ worker: z.string() }) }),
    // ...other members
});
connection.register(workers, {
    consoles: consoleHandlers(({ worker }) => consolesByWorker.get(worker) ?? fail(worker)),
});
```

`ConsoleHost` retains up to 1 MiB of recent output for replay by default. TTY
implementations supply a screen-based `ConsoleHistory`; the hub daemon uses a
headless xterm terminal. Lifetime ownership (stopping a process when its
launcher disconnects) is deliberately not part of this protocol; see the hub
daemon's `linkrpc.managedEndpoints` `run` call.

## Observable values (`linkrpc.observableValue`)

`@hediet/linkrpc-infra/observable-value` defines a value that changes over time
as the interface template `linkrpc.observableValue.v1`
(`ObservableValueTemplate`), with a `value` schema argument:

- `get({})` returns `{ value }`.
- `watch({})` streams `{ value }`: the current value first, then every change,
  until cancelled. Rapid changes may be coalesced; the latest value always
  arrives.

Instantiate it once per value. Without a member mapping, instance `x` has the
wire methods `x$get` and `x$watch`. Instantiating the template tags the
containing interface with `linkrpc.observableValue`, so generic clients
(dashboards, a Stream Deck) find values through directory tags and the
reflected template metadata and can show any of them.
`observableValueHandlers(source, { minIntervalMs? })` implements both methods
for a source with `get()` and `subscribe(listener)`:

```ts
import { ObservableValueTemplate, observableValueHandlers } from '@hediet/linkrpc-infra/observable-value';

const usage = defineInterface({ id: 'example.usage' }, {
    tokensPerSecond: ObservableValueTemplate({ value: z.number() }),
});
connection.register(usage, {
    tokensPerSecond: observableValueHandlers(tokensPerSecond, { minIntervalMs: 500 }),
});
// Client: usage.tokensPerSecond.watch({}, { onMessage: ({ value }) => show(value) })
```

## Observable queries and logs (`linkrpc.observableQuery`, `linkrpc.observableLog`)

Two parameterized relatives of the observable value, for things a client wants
to wait for (the state of a pull request, its comments, a chat channel). Both
are built so that a client that was disconnected can catch up without missing
anything:

- `@hediet/linkrpc-infra/observable-query`: `ObservableQueryTemplate({ params, value })`
  is a family of changing values, one per `params`. `get({ params })` returns
  `{ value }`; `watch({ params })` streams `{ value }`, current value first.
  The value is the whole state, so a missed update is harmless: read it again.
  Served by `observableQueryHandlers(source)` for a source with `get(params)`
  (may be async) and `subscribe(params, listener)`.
- `@hediet/linkrpc-infra/observable-log`: `ObservableLogTemplate({ params, entry })`
  is a family of append-only logs. Entries have opaque, ordered cursors.
  `read({ params, after?, limit? })` returns a page `{ entries, gap, cursor? }`;
  `follow({ params, after? })` streams such pages, starting with one right away
  (only new entries when `after` is omitted). Store the last `cursor` to
  resume; `gap: true` says entries after `after` are no longer retained, so
  the loss is visible. Served by `observableLogHandlers(source)` for a source
  with `read(params, after, limit)`, `latest(params)` and
  `subscribe(params, listener)`.

Instances are tagged `linkrpc.observableQuery` / `linkrpc.observableLog`, so a
generic client (for example a service that wakes agent sessions on changes)
finds them through directory tags and the reflected template metadata.

```ts
const github = defineInterface({ id: 'example.github' }, {
    pullRequest: ObservableQueryTemplate({ params: z.object({ repo: z.string(), number: z.number() }), value: zPullRequestState }),
    pullRequestActivity: ObservableLogTemplate({ params: z.object({ repo: z.string(), number: z.number() }), entry: zActivity }),
});
connection.register(github, {
    pullRequest: observableQueryHandlers(pullRequests),
    pullRequestActivity: observableLogHandlers(activity),
});
// Client: github.pullRequestActivity.follow({ params, after: storedCursor }, { onMessage: page => ... })
```

## Compute nodes

`@hediet/linkrpc-infra/compute-node` defines browser-safe interfaces for
remote machine access: `linkrpc.computeNode.status`, `.command` (streamed
output and stdin), `.filesystem`, `.http`, `.tcpForward` (multiplexed TCP
with credit-based flow control), `.power` (`keepAwake` prevents sleep while
the call stays open; `sleep`, `restart`, and `shutdown`), and `.session`
(`lock`); see the
[compute node package](../linkrpc-compute-node/README.md#keeping-the-machine-awake)).

`@hediet/linkrpc-infra/compute-node/node` implements them on Node.js.
`registerComputeNode(registrar)` registers all of these interfaces on anything with
`register(iface, handlers)`, such as `connection.service(id)`:

```ts
import { registerComputeNode } from '@hediet/linkrpc-infra/compute-node/node';

registerComputeNode(connection.service('my-hub/compute'));
```

Compute nodes grant full shell and file system access as the hosting user.
Only expose them to trusted principals.

## Observable graphs (experimental)

Use `@hediet/linkrpc-infra/graph` for a one-way, partially replicated model.
`linkrpc.graph` synchronizes **addresses a consumer reads**, not the
transitive closure of a moving root. LinkRPC's interface hash identifies
the contract. Producers and readers must upgrade together; there is no
fallback to the former root-watch and object-store templates.
A value is ordinary JSON with explicit `GraphLink` edges:

- Inline fields change together in one immutable snapshot.
- A `fixed` link names one immutable version. Give a new version a new ID.
  Use these for pages, files, tool results and other skippable payloads.
- A `live` link names a changing cell. Updates do not invalidate a parent
  containing only its address. Keep an activity count separate from a token
  rate and both separate from individual responses.

```ts
import { GraphSyncClient, ObservableGraph, registerGraphSource } from '@hediet/linkrpc-infra/graph';
import { autorun, observableValue } from '@vscode/observables';

const graph = new ObservableGraph();
const running = observableValue('running', 100);
const text = observableValue('text', '');
const result = graph.fixed('result/42', signal => readToolOutput(42, signal));
const activity = graph.live('activity', r => ({ running: running.read(r) }));
const head = graph.live('chat/a', r => ({ text: text.read(r), result }),
    { field: 'text', epoch: () => 'turn-42' });
graph.live('root', () => ({ activity, head }));
const registration = registerGraphSource(serverConnection, graph, { maxUpdatesPerSecond: 3 });

// The client can start at live:root or a bookmarked address.
const client = new GraphSyncClient(browserConnection);
const badge = client.observe({ mode: 'live', id: 'activity' });
const watch = autorun(r => renderBadge(badge.read(r)));
// No subscription to the root or the chat, no tool reads.
watch.dispose();
client.dispose();
registration.dispose();
```

An untracked `get()` alone does not subscribe. Tracked reads of the same
address share demand. On last release the server stops observing or cancels
the fixed load. The client exposes `loading`, `ready`, `stale` and `error`;
ready and stale states carry `{ data, links: [{ at, to }] }` snapshots.
Each `at` is an array of property names or decimal array indexes pointing to a
unique `null` placeholder (`[]` means the entire value). `mapGraphLinks` can
replace these edges for display. JSON that looks like an address is just data.

For a parameterized watch, share a `GraphQuery` between producer and consumer.
Return an ordinary link with example parameters to make the query discoverable:

```ts
import { GraphLink, GraphQuery, ObservableGraph } from '@hediet/linkrpc-infra/graph';
import { z } from 'zod';

const search = new GraphQuery('search', z.strictObject({ query: z.string(), limit: z.int().min(1).max(50) }));
const graph = new ObservableGraph(ref => search.resolve(ref, (reader, { query, limit }) =>
    titles.read(reader).filter(title => title.includes(query)).slice(0, limit)));
graph.live('root', () => ({ search: new GraphLink(search.ref({ query: '', limit: 10 })) }));
const results = client.observe(search.ref({ query: 'build', limit: 10 }));
```

Only live addresses take `params`, a JSON object of at most 4,096 characters
in canonical form. Its contents, not property order, participate in identity.
Different parameter sets are independent watches; the server validates them
before running the projection. A query is a read, not a command.

For an ordered collection, return a `GraphPage` from a live or fixed node.
Each entry has a stable string key unique within the collection. `next` is
an ordinary link to another page; omit it at the end. `total` is optional.

```ts
import { GraphPage } from '@hediet/linkrpc-infra/graph';

const earlier = graph.fixed('entries/earlier', () => new GraphPage([['2', { title: 'Earlier' }]]));
const entries = graph.live('entries', () => new GraphPage(
    [['10', { title: 'Latest', result }]], { next: earlier, total: 2 }));

for await (const { key, snapshot } of client.items(entries.ref, signal)) {
    renderRow(key, snapshot); // '10', then '2'; the result link stays closed
}
```

The iterator requests the next page only as needed. Breaking out releases
demand; an `AbortSignal` also cancels an in-progress read. For manual paging,
use `GraphSyncClient.pages()` or `readGraphPage(snapshot)`. Only explicit
`pageKeys` on the snapshot give `data.items` its order and list semantics.
Ordinary JSON with `items` and `next` is not treated as a collection.
The walk rejects repeated keys, continuation loops and incompatible pages.
Without collection metadata a change to the observed head also ends the walk.
Use fixed pages for an export that requires snapshot isolation.

### Loading and observing a collection

`collection()` keeps the loaded prefix on the **client**. Loading rows does
not keep them live. The producer can cap each page independently of the UI.
For a viewport that only needs the current rows, observe `window` instead:

```ts
const sessions = client.collection({ mode: 'live', id: 'sessions' });
const window = sessions.window(400, 20);
const view = autorun(reader => renderRows(window.read(reader)));
view.dispose();                               // never loaded the first 400 rows

// Alternatively, accumulate a contiguous prefix and refresh selected rows.
await sessions.ensureLoaded(500);             // up to 500, or the end
const visible = sessions.observeRange(40, 20); // zero-based rows 40..59
await sessions.loadMore(25);                  // same live range
visible.dispose();                            // keep the local rows
sessions.dispose();                           // release watches and rows
```

Read `items`, `hasMore` and `state` (including `loading` and `error`) as
observables. `all(signal)` starts a separate walk from the head, not from
the end of the loaded prefix. `readOnce(ref, signal)` shares an active
watch or releases its temporary slot after the first verified answer. For
random access, `readOnce(graphRange(ref, 400, 20))` reads one indexed page
without first loading 400 rows.

To opt in, return `new GraphPage(entries, { collection: { kind, revision },
next, total })` from a live address. Handle a positive `first` and return at
most that many rows. Put the exclusive, opaque `after` cursor and any query
filters in the next live link's `params`. The reader can change `first` on
that link. Resolve cursors and row links independently of earlier page
subscriptions. Reject expired cursors instead of silently starting over.

- `indexed`: support `offset` for current positional watches. Keep the
  revision on row edits, change it when membership or ordering changes.
  `window(offset, count)` follows positions across a reorder. `observeRange`
  starts within the accumulated prefix; after a reorder it can reread the
  prefix up to that range, discarding incompatible cached rows. An expired
  cursor fails explicitly rather than joining different revisions.
- `prepend`: newest first. Watch only the head; older rows are immutable.
  Keep the revision and older cursors valid across prepends and sealing.
  `window(0, count)` keeps only the latest rows. For an accumulated prefix,
  overlapping heads merge by key. If a new head misses the old first key,
  the default is to publish the new head immediately and report the old key
  in `state.gap`. Continue with `loadMore` on demand, or opt into a bounded
  catch-up with `client.collection(ref, { maxBackfillPages: 2 })`.
  Truncation or reordering requires a new revision.

Pass `trace: payload => ...` in the client options to inspect the initial
`sync` parameters, outgoing changes (`through`) and incoming frames (`seq`).
This observes the shared stream, not individual reads. Treat payloads as
read-only and potentially sensitive; they contain the graph data but no
transport or Hub signing metadata.

For large or dynamic models, implement `ObservableGraphSource.resolve` rather
than preallocating a cell per object. Resolve and authorize each address
independently, including on a cache hit; read observable dependencies before
any `await`. `composeObservableGraphs`
mounts sources below a stable root, qualifying IDs and links with the escaped
mount name. Pass `reader => hosts.read(reader)` instead of a fixed record for
discovery: live watches follow arrivals, removals and replacements. Mounts
and fixed IDs must not be recycled for unrelated data.

### Sync and reconnect

One duplex `sync` call carries fresh, increasing slots in `add`, released
slots in `drop`, and the highest applied frame in `through`. Each active
slot gets a snapshot, a cache confirmation, a text suffix, a JSON patch or
an explicit failure. Fixed slots read once and can retain the version until dropped.
The server coalesces dirtied slots, not a log of events. It allows 1,024
slots, four unacknowledged frames and at most 256 updates / 1 MiB per frame.
`maxBatchObjects` and `maxBatchBytes` can lower those frame limits (minimum
128 bytes). Oversized values return an error, not a truncated snapshot.
`maxUpdatesPerSecond` batches live refreshes per call, not per address.
Invalidations mark a slot dirty instead of rebuilding its value on every
mutation. The server reads the latest projection when preparing a frame.
First answers, including page reads, need not wait for the next refresh.
They still obey frame limits, credit and seal ordering. Omit the rate to
flush on the next microtask. Frame application is atomic locally, not a
transaction across independent sources.

The client negotiates `patchJson: true` by default. A live update can carry
`{ slot, base, patch, append? }`: `base` is the sequence of the last frame
**for that slot on this stream**. Edits use JSON Pointers relative to the
snapshot, including `data` and `links`. The server uses a snapshot if no
base is available, more than 128 edits are needed, or the patch is not
smaller. It retains at most 8 MiB of serialized base sizes per stream.
Generic patches do not imply a reconnect log. Pass `{ patchJson: false }`
to the client to compare against snapshot delivery with text appends.

The optional append codec sends `{ field, n }` with a snapshot, where `n`
counts UTF-16 code units. A suffix is exactly `[slot, previousLength, newLength, text]`;
both lengths use the same units. The producer's `epoch` is local to the projection. **Within an epoch,
only append to the specified top-level string.** Start a new epoch on any
other change, including changed links or a rewrite. The client rejects gaps,
duplicate active slots and bad patch bases before publishing any part of a frame.

When a live value becomes immutable, its producer can return `sealed: true`
on the final reading and expose the same value at `sealedGraphAddress(ref)`
(same ID and kind, now `fixed`). Only unparameterized live addresses can
seal; never reuse the ID for a different version. The final update can be a
patch. It precedes parent redirects, so the client can offer the reconstructed
value on the fixed read. The server still checks access and availability
before confirming a hit. A cold reader gets the full value on demand.

On disconnect the owner supplies `client.setConnection(nextConnection)`.
The reader reattaches active addresses with their last verified bases. For
a live value it offers a SHA-256 hash of canonical `{ snapshot, field? }`
and, for appendable text, the cached length. The server can confirm a hit
or send up to 16,384 new code units if the **entire** reconstructed prefix
(including links and other fields) matches. Otherwise it sends a snapshot.
This does not require a retained server session or the same projection epoch.
Idle fixed and appendable values share an LRU (2,048 objects / 16 MiB by
default). Changing `serviceId` clears the cache and disposes collections.
Use a new client when the authority, authorization scope or projection
changes; the cache is in memory only.

To measure actual LinkRPC traffic, build the TypeScript packages and run
`node --expose-gc test/graphStress.ts` here with Node 24. It compares uncapped
and 3 Hz delivery over uncompressed loopback WebSockets, excluding setup and
initial snapshots. It verifies every visible value and zero hidden, tool or
root reads for 100 staggered 1 Hz producers and 20 followed addresses.

### Shared declarative presentation

Pass `{ presentation }` to `registerGraphSource` to advertise a
`GraphPresentation` containing per-kind `label` and `secondary` fallback
candidates. This is metadata, not a replacement for graph values or property
names. Registration exposes a separate optional `graphPresentationInterface`
(`linkrpc.graph.presentation`);
its `get({})` request returns the rules without changing the graph protocol hash.
Old servers without this interface remain valid graph sources.

```ts
import {
    evaluateGraphPresentation, graphPresentationInterface,
    type GraphPresentation,
} from '@hediet/linkrpc-infra/graph';

const presentation: GraphPresentation = { rules: {
    item: { label: [{ path: ['displayName'] }, { path: ['name'] }] },
    wrapper: { label: [{ path: ['item'], presentation: 'label' }] },
} };
const result = evaluateGraphPresentation(ref, presentation, ref => cache.get(ref), {
    fields: ['label'], // omit to evaluate label and secondary
});
```

Each path is an explicit array of property names (array indices are strings).
Intermediate references are dereferenced only when needed. A terminal
`presentation` field delegates to that referenced object's kind rule. Only
nonblank strings are display text; objects, numbers, missing properties, and
empty strings fall through. There are no implicit title fields, property-position
heuristics, scripts, or rich expressions in the evaluator.

The synchronous read callback returns `{ value }` or `undefined` when not cached.
`pending` lists object-only dependencies to load; an unresolved candidate blocks
later fallbacks until it is available. Re-evaluate after loading those objects.
`dependencies` includes all reads, ready and pending, so viewport consumers can
observe and retain exactly the objects their labels use. The evaluator never
fetches itself or requests a closure. `limited` reports cycles or exhaustion of
`maxDepth` (default 32) / `maxWork` (default 256); both limits must be positive
integers. Requesting only `label` does not evaluate `secondary`.

Use `mergeGraphPresentations(...rules)` to combine declarations when
registering a composed graph. Conflicting rules for the same kind throw
explicitly. Candidate order is significant. Declarations should remain
stable for a source's lifetime.

The CLI graph view discovers this companion interface on the selected service,
loads only presentation paths for displayed rows, and renders labels/descriptions
alongside their original property paths. JSON snapshots remain graph data.

## Inspection

The `@hediet/linkrpc-infra/inspection` entry point provides node identity,
topology, and traffic clients, graph merging, and multi-service query/watch
orchestration. `TopologyNetworkClient` can discover topology providers through
the directory; `NetworkInspectionClient` combines explicitly selected sources
and their traffic watches.

The wire contracts and endpoint-side filtering/buffering stay in
`@hediet/linkrpc/inspection`. A `LinkRpcConnection` can still enable inspection
without depending on this package. The low-level channel only exposes raw
inbound/outbound message observation.

Inspection clients previously exported by `@hediet/linkrpc/hub/client` are now
exported here. Inspection contracts and subscription helpers previously in
`@hediet/linkrpc/hub/common` are now in `@hediet/linkrpc/inspection`.

## JSON documents

The `@hediet/linkrpc-infra/json-document` entry point provides revisioned
document events and atomic `set`, `remove`, `append`, `splice`, and `insert`
operations addressed by RFC 6901 JSON Pointers.

## JSON-RPC

Browser consumers that only need the generated connection and bridge contracts
can import `@hediet/linkrpc-infra/json-rpc/protocol`. It exports the same
`jsonRpcConnectionInterface` and `createJsonRpcBridgeInterface` identities as the parent
entrypoint, without importing stdio, `node:readline`, or Node transports.

The `@hediet/linkrpc-infra/json-rpc` entry point provides:

- `jsonRpcConnectionInterface`, a transparent duplex JSON-RPC transport
- client and server adapters for the interface
- a message-oriented `JsonRpcTransport` abstraction
- an NDJSON stdio transport
- a generic adapter from parsed JSON-RPC frames to a LinkRPC message transport
- `jsonRpcConnectionFactoryInterface` (also exported as
  `jsonRpcManagedConnectionInterface`) and `registerJsonRpcConnectionFactory`
  for persistent/ephemeral connections, idle/TTL expiry, reverse requests,
  event polling, and optional initialization
- `createJsonRpcBridgeInterface` to expose typed LinkRPC application methods
  over JSON-RPC (including optional acknowledged notifications)

The original `jsonRpcConnectionInterface` retains its raw-only wire contract;
the managed interface has a separate ID so existing clients remain compatible.
The factory also registers the raw interface on the same service. Pass
`{ source, bridge }` in `profile.interfaces` to use an acknowledged-notification
bridge, or pass the source interface directly for ordinary methods. A method
without `jsonRpcConnectionId` opens an ephemeral connection. Applications remain
responsible for JSON-RPC method semantics and authorization.

### CDP/LSP proof of concept (test-only)

The CDP and LSP importers, adapters, and integration harnesses live under
[`test/protocols`](./test/protocols/). They are **not production APIs**, are not
exported by this package, and are not included in published JavaScript,
declarations, or source maps. They exercise the generic library primitives
against real external protocols.

The test helpers `importCdpProtocol(browserProtocol, jsProtocol)` and
`importLspProtocol(metaModel)` return `{ interfaces, bindings, diagnostics,
metadata }`. Interfaces have local member names; bindings separately record the
exact wire method, interface/member, request or notification kind, and message
direction. CDP domains and LSP method prefixes therefore need not become part of
each member's name.

Use `createProtocolInterfaceDefinition(schema)` to construct recursive Zod
validators from an imported interface. Unlike the generic reflection fallback
`interfaceFromSchema`, this validates the imported structural contract.
Non-normative specialization constraints are exported separately through the
core `materializeJsonSchema` helper; they are not automatically enforced by
these structural validators. Review importer diagnostics before treating an
approximation as an exact protocol model.

Bundle an interface with its external prefix using the core
`bareInterfaceTarget` helper. The same target supplies incoming routing at
registration time and outgoing client addressing:

```ts
const cdpRuntime = bareInterfaceTarget(cdpRuntimeInterface, { prefix: 'Runtime.' });
const registration = connection.register(cdpRuntime, handlers);
const runtime = connection.get(cdpRuntime);
```

Registration installs the implementation and its bare route together;
`registration.dispose()` removes both. Native interface-qualified addressing
remains available. To mount the implementation under a named service, pass
`{ serviceId: 'browser-1' }` as the third registration argument, or use
`connection.service('browser-1').register(cdpRuntime, handlers)`. Prefixes
remain unique across the whole connection, not per service.

The immutable target contains the interface, bare-addressing mode, and prefix;
it does not change the interface schema or hash. The existing
`connection.getBare(definition, { prefix })` API remains available. A CDP
Runtime contract uses `Runtime.`, while an LSP text-document contract uses
`textDocument/`. The empty prefix covers lifecycle methods such as `initialize`.
Protocol-specific targets stay in the POC; they are not package exports.
Some LSP methods have nested suffixes, such as `semanticTokens/full`, which
the importer flattens to local names containing `__`. Those methods need
explicit wire-name mapping in addition to a prefix; the live tests cover
prefix-compatible members, not universal LSP name routing.

The longest matching binding wins. Duplicate prefixes are rejected, and an
unknown member in the selected interface never falls through to another
binding. Bindings are reflected by `hubrpc.defaults::listBindings` on the
LinkRPC endpoint; external CDP and LSP peers need not support reflection.
Bare clients do not send LinkRPC hashes, handshake messages, or native stream
controls. External cancellation and progress use the external protocol's own
notifications.

### POC transports and live verification

`createLspChildProcessTransport(child)` adapts the child's stdout/stdin using
LSP framing; the caller still owns process startup, protocol initialization,
shutdown, and termination. `createCdpWebSocketTransport(openSocket)` exposes
`.root` and `.session(sessionId)` transports, remaps outgoing request IDs to
isolate sessions, and translates CDP envelopes without adding a LinkRPC
handshake. Closing one session does not terminate other sessions.

The pinned CDP and LSP schema corpora, provenance, and licenses live under
[`conformance/protocols`](../../../conformance/protocols/). Deterministic tests
read these local snapshots rather than downloading schemas. Update the pins
explicitly when updating a protocol version.

Run the live integration tests from the TypeScript workspace:

```sh
pnpm --filter @hediet/linkrpc-infra test:interop
```

These tests execute the generated TypeScript interfaces and their validators against
an unmodified Node inspector and the pinned `vscode-json-languageserver`.
The workspace overrides this test server's `vscode-languageserver` dependency to
`10.1.2`, which is available in the downstream Azure release feed; its original
`7.0.0` dependency returns 404 there. The live LSP test checks compatibility with
the overridden version.
They exercise evaluation and CDP events, LSP initialization, document symbols,
diagnostics, and graceful shutdown. The tests spawn only local processes and
clean them up; schema or server downloads are not performed during the tests.
CI runs these tests through `pnpm check`. Core and infra tests are uncached:
their conformance fixtures live outside the TypeScript workspace's cache root,
and live interoperability must run even when package builds are cached.

### Generated client/server cross-language checks

```sh
pnpm --filter @hediet/linkrpc-infra test:generated-interop
```

This requires a Rust toolchain in addition to Node. It regenerates all CDP/LSP
interfaces from the pinned source documents, compiles all 74 TypeScript
interfaces and Rust clients/provider traits/server adapters, and runs both
TypeScript-client/Rust-server and Rust-client/TypeScript-server combinations.
Rust generation uses `GenerateRustOptions { generate_server: true,
..Default::default() }`, producing a typed `Service` trait and `Server` adapter
alongside the client. The adapters retain the imported schema and hash rather
than reconstructing them through the Rust trait macro.
The cross-language cases use selected real CDP DOM and LSP text-document
methods, including recursive results, notifications, application errors, and
schema-hash reflection. They are not substitutes for implementing every
protocol method.

The Rust peer and its Cargo crate live under `test/protocols/rust`; generated
Rust and build artifacts stay under the repository's `rust/target` directory.
Code-generation approximation diagnostics are reported and snapshot-tested so
new fallbacks require explicit review. Some LSP numeric enums and standalone
constants still lower to `serde_json::Value`; successful compilation does not
imply that every source constraint has an exact native Rust type. The
cross-language transport is native JSON-RPC NDJSON over child-process stdio,
with `DOM.` and `textDocument/` bindings, not CDP WebSocket or LSP
Content-Length framing. The separate external-server smoke tests cover those
external transports from TypeScript.

## Logging

The `@hediet/linkrpc-infra/logging` entry point defines the protocol-only
`linkrpc.logging` interface and its revisioned structured-log schemas.
Implementations remain responsible for storage, retention, and sinks. For
example, the [hub daemon](../linkrpc-hub-daemon/README.md#call-log) serves its
persistent call log through it at `<hubServiceId>/daemon`.
