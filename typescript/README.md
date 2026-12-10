# LinkRPC for TypeScript

## Quick start

```sh
npm install @hediet/linkrpc zod
```

Define an interface once with Zod — you get a type-checked server, a typed
client, runtime validation, and built-in reflection:

```ts
import { defineInterface, LinkRpcConnection, requestType, TransportPair } from '@hediet/linkrpc';
import { z } from 'zod';

const math = defineInterface(
    { id: 'example.math' },
    { add: requestType(z.object({ a: z.number(), b: z.number() }), z.object({ sum: z.number() })) },
);

const pair = new TransportPair();
const server = LinkRpcConnection.fromTransport(pair.b);
server.register(math, { add: async ({ a, b }) => ({ sum: a + b }) });
server.enableReflection();

const client = LinkRpcConnection.fromTransport(pair.a);
const { sum } = await client.get(math).add({ a: 2, b: 3 }); // 5
```

For real transports (WebSocket, Unix sockets, Windows named pipes, stdio, HTTP),
see [`@hediet/linkrpc`](./packages/linkrpc/README.md).

## Packages

| Directory | Package | Role |
| --- | --- | --- |
| [`packages/linkrpc/`](./packages/linkrpc) | `@hediet/linkrpc` | Core runtime, schemas, reflection, streaming, signing, capabilities |
| [`packages/linkrpc-infra/`](./packages/linkrpc-infra) | `@hediet/linkrpc-infra` | Reusable building blocks: approvals, compute node, consoles, graphs, HTTP/JSON-RPC export, LSP, OpenAPI |
| [`packages/linkrpc-hub/`](./packages/linkrpc-hub) | `@hediet/linkrpc-hub` | Longest-prefix routing Hub and participant host helpers |
| [`packages/linkrpc-hub-daemon/`](./packages/linkrpc-hub-daemon) | `@hediet/linkrpc-hub-daemon` | Per-user background Hub daemon with hot-reloaded config and OS autostart |
| [`packages/linkrpc-cli/`](./packages/linkrpc-cli) | `@hediet/linkrpc-cli` | Generic CLI (`linkrpc`, `rpc`, `hub`), TUI, codegen, `http-export`, `json-rpc-export`, `compute-node` |
| [`packages/linkrpc-devtunnel/`](./packages/linkrpc-devtunnel) | `@hediet/linkrpc-devtunnel` | Connect per-user Hubs across machines over private Dev Tunnels |
| [`packages/linkrpc-compute-node/`](./packages/linkrpc-compute-node) | `@hediet/linkrpc-compute-node` | Standalone compute-node launcher (shell, files, HTTP, TCP, power) |
| [`packages/linkrpc-mcp/`](./packages/linkrpc-mcp) | `@hediet/linkrpc-mcp` | MCP bridge for AI agents |
| [`packages-private/linkrpc-client-internal/`](./packages-private/linkrpc-client-internal) | *(private)* | Shared first-party CLI/client helpers (inlined at build time) |

## Development

```sh
pnpm install
pnpm build
pnpm test
```

## Publishing

The [package artifacts workflow](../.github/workflows/package-artifacts.yml)
builds npm tarballs for the public packages on pushes to `main` and on manual
runs. ArtifactGate picks up these workflow artifacts and publishes them after
the publication is approved.
