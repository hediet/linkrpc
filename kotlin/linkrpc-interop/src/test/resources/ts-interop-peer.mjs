import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const repoRoot = process.argv[2];
if (!repoRoot) {
  console.error("Usage: node ts-interop-peer.mjs <repoRoot>");
  process.exit(1);
}

const linkrpcPath = resolve(repoRoot, "typescript/packages/linkrpc/dist/index.js");
const linkrpcNodePath = resolve(repoRoot, "typescript/packages/linkrpc/dist/node.js");
const linkrpcSigningPath = resolve(repoRoot, "typescript/packages/linkrpc/dist/signing.js");
const zodPath = resolve(repoRoot, "typescript/packages/linkrpc/node_modules/zod/v4/index.js");

const linkrpc = await import(pathToFileURL(linkrpcPath).href);
const linkrpcNode = await import(pathToFileURL(linkrpcNodePath).href);
const linkrpcSigning = await import(pathToFileURL(linkrpcSigningPath).href);
const { z } = await import(pathToFileURL(zodPath).href);

const { defineInterface, requestType, serveOnStdio } = linkrpcNode;

const interopInterface = defineInterface(
  {
    id: "test.ts.interop",
    description: "Kotlin <-> TypeScript interop test interface",
  },
  {
    echo: requestType(
      z.object({ text: z.string() }),
      z.object({ echoed: z.string(), from: z.string() }),
    ),
    streamEcho: requestType(
      z.object({ prefix: z.string() }),
      z.object({ count: z.number() }),
    ).withStream({
      client: z.object({ item: z.string() }),
      server: z.object({ out: z.string() }),
    }),
    callBackToKotlin: requestType(
      z.object({ value: z.number() }),
      z.object({ doubled: z.number() }),
    ),
  },
);

const kotlinCallbackInterface = defineInterface(
  {
    id: "test.kotlin.callback",
  },
  {
    double: requestType(
      z.object({ value: z.number() }),
      z.object({ doubled: z.number() }),
    ),
  },
);

const conn = await serveOnStdio();
conn.enableReflection();

conn.register(interopInterface, {
  echo: async ({ text }) => ({ echoed: text, from: "typescript" }),
  streamEcho: ({ prefix }, _ctx, stream) =>
    new Promise((resolve) => {
      let count = 0;
      stream.onMessage(async (msg) => {
        count++;
        await stream.send({ out: `${prefix}:${msg.item}` });
        if (count >= 2) {
          resolve({ count });
        }
      });
    }),
  callBackToKotlin: async ({ value }) => {
    const res = await conn.get(kotlinCallbackInterface).double({ value });
    return { doubled: res.doubled };
  },
});

process.stdin.on("end", () => {
  conn.dispose();
  process.exit(0);
});
