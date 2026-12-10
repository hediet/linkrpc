# LinkRPC

**Typed, multiplexed, bidirectional JSON-RPC 2.0** — with service routing,
built-in reflection, streaming, and optional identity & capabilities.
Implemented in **TypeScript** and **Rust** against a shared language-neutral
[specification](./spec).

Every message on the wire is valid JSON-RPC 2.0. LinkRPC adds a small set of
additive conventions so many strongly-typed services can share one connection —
or route across a tree of hubs.

## Protocol basics

### Method names & routing

```text
orders/eu::com.acme.pizza::order
└── service ID ──┘  └── interface ID ──┘  └─ method
```

- **Method grammar:** `service::interface::method` (or `interface::method` on a
  direct single-service connection).
- **Interfaces:** typed collections of requests, notifications, and
  bidirectional streams, each content-hashed from its schema (`id@hash`) so
  clients and servers agree on exact wire compatibility.
- **Routing:** a **Hub** forwards calls by **longest matching service-ID
  prefix** — `orders/eu/...` routes to the participant that claimed `orders/eu`,
  which may itself be another hub.
- **Reflection:** call `enableReflection()` on any connection to expose
  `hubrpc.directory` (what services/interfaces exist), `hubrpc.schemas` (full
  JSON Schemas), and `hubrpc.defaults` — so CLIs, UIs, code generators, and
  agents can discover and call any service without prior configuration.
- **Additive layers:** streaming (`$stream::send`), Ed25519 caller signatures,
  and delegated capabilities ride in reserved `$hubrpc` fields. A minimal node
  and a capability-gated hub interoperate cleanly on ungated calls.

## TypeScript in 20 lines

```ts
// shared.ts — define once with Zod
import { defineInterface, requestType } from '@hediet/linkrpc';
import { z } from 'zod';

export const greeter = defineInterface(
  { id: 'example.greeter', description: 'Greets people.' },
  { hello: requestType(z.object({ name: z.string() }), z.object({ greeting: z.string() })) },
);
```

```ts
// server.ts
import { LinkRpcConnection, startEndpoint } from '@hediet/linkrpc/node';
import { greeter } from './shared.js';

await startEndpoint({
  endpoint: 'listen:ws://127.0.0.1:7878',
  onConnection(peer) {
    const conn = new LinkRpcConnection(peer.channel);
    conn.register(greeter, { hello: async ({ name }) => ({ greeting: `Hi, ${name}!` }) });
    conn.enableReflection();
  },
});
```

```ts
// client.ts
import { connectToHub } from '@hediet/linkrpc/node';
import { greeter } from './shared.js';

const { connection } = await connectToHub({ endpoint: 'ws://127.0.0.1:7878' });
const { greeting } = await connection.get(greeter).hello({ name: 'world' }); // "Hi, world!"
```

See [TypeScript README](./typescript/README.md) and
[`@hediet/linkrpc`](./typescript/packages/linkrpc/README.md).

## Rust in 20 lines

```rust
use linkrpc::prelude::*;
use std::sync::Arc;

#[link_rpc_interface(id = "example.greeter")]
pub trait Greeter {
    async fn hello(name: String) -> Result<String, JsonRpcError>;
}

// Implement `Greeter`, then serve + call over any transport (in-memory pair shown):
let (a, b) = transport_pair();
let server = LinkRpcConnection::new(Box::new(b));
server.register(Arc::new(greeter::interface()), Arc::new(GreeterServer::new(Arc::new(MyGreeter))), RegisterOptions::default())?;
server.enable_reflection();

let client = LinkRpcConnection::new(Box::new(a));
let greeting = GreeterClient::new(client.clone()).hello("world".into()).await?;
```

See the [`linkrpc` crate README](./rust/crates/linkrpc/README.md) and
[`linkrpc-codegen`](./rust/docs/codegen-cli.md) for generating Rust bindings
from any LinkRPC schema or live service.

## Explore & call anything with the CLI

```sh
npm i -g @hediet/linkrpc-cli@next

linkrpc --endpoint ws://127.0.0.1:7878 ls                                        # discover services & methods
linkrpc --endpoint ws://127.0.0.1:7878 call example.greeter::hello --param name=world
linkrpc --endpoint ws://127.0.0.1:7878 ui                                        # interactive TUI
linkrpc --endpoint ws://127.0.0.1:7878 codegen --lang ts                         # generate typed client
```

See [`@hediet/linkrpc-cli`](./typescript/packages/linkrpc-cli/README.md).

## Example use case: a personal machine mesh

Because hubs nest and route by service-ID prefix, you can run a
[per-user hub daemon](./typescript/packages/linkrpc-hub-daemon) on each of your
machines, manage it with [LinkRPC Studio](https://github.com/hediet/linkrpc-studio/tree/main/apps/linkrpc-studio),
and join hubs over private Dev Tunnels (`@hediet/linkrpc-devtunnel`). Every
machine's commands, files, ports, and VS Code Agent Host sessions become typed,
signed RPC services under one namespace (`alice/desktop/compute`,
`alice/laptop/ahp/...`).

See the [VS Code AHP mesh setup guide](./docs/vscode-ahp-mesh-setup.md).

## Repository layout

| Directory | Content |
| --- | --- |
| [`spec/`](./spec) | Language-neutral protocol specification |
| [`conformance/`](./conformance) | Shared fixtures, vectors, and behavioral scenarios |
| [`typescript/`](./typescript) | TypeScript runtime, Hub, daemon, CLI, compute node, Dev Tunnels, and MCP bridge |
| [`rust/`](./rust) | Rust core, procedural macros, Tokio transports, codegen CLI, and examples |
| [`interop/`](./interop) | Cross-language TypeScript ↔ Rust interoperability tests |
| [`docs/`](./docs) | Guides ([VS Code AHP mesh setup](./docs/vscode-ahp-mesh-setup.md), [releases](./docs/releases.md)) |

## Releases

See [package artifacts and releases](./docs/releases.md) for stable/next
version reservations and the ArtifactGate release contract.
