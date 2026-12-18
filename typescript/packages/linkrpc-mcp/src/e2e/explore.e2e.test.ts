import { describe, expect, it } from "vitest";
import type { McpExploreCall } from "../server";
import {
  createTestDisposableStore,
  llmResult,
  makeGatedHarness,
  makeGatedHub,
} from "./harness";

describe("LinkRpcMcpServer e2e (con.explore against a gated hub)", () => {
  it("browses visible interfaces and reports gated directories", async ({ onTestFinished }) => {
    const d = createTestDisposableStore(onTestFinished);
    const exploreCalls: McpExploreCall[] = [];
    const client = await makeGatedHarness(
      await makeGatedHub(d),
      d,
      { onExploreCall: (call) => exploreCalls.push(call) },
    );

    const response = await client.callTool({
      name: "runLinkRpcScript",
      arguments: { code: `async ({ con }) => con.explore({ kind: "browse" })` },
    });

    expect(llmResult(response)).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "json": {
              "endpoint": "id:key:mx3wi1wn_P8F3Cd-s6dnch4dczAwXL47uHfF5tNpla8",
              "logs": [],
              "result": {
                "entries": [
                  {
                    "documentId": "linkrpc://$root/hubAccess@5560868beca678de.ts",
                    "interfaceHash": "5560868beca678de",
                    "interfaceId": "hubAccess",
                    "serviceId": "",
                  },
                  {
                    "documentId": "linkrpc://$root/hubGrantedServiceId@0729860c2fd54fc9.ts",
                    "interfaceHash": "0729860c2fd54fc9",
                    "interfaceId": "hubGrantedServiceId",
                    "serviceId": "",
                  },
                ],
                "inaccessible": [
                  {
                    "hint": "Repeat this explore call with \`requestPermission: true\` to search all gated directories.",
                    "reason": "capability required but none provided",
                    "serviceId": "hub",
                  },
                ],
                "kind": "browse",
                "total": 2,
              },
              "status": "completed",
            },
            "type": "text",
          },
        ],
      }
    `);
    expect(exploreCalls).toMatchObject([
      {
    arguments: { kind: "browse" },
    result: { kind: "browse", total: 2 },
      },
    ]);
  });

  it("unlocks gated directories and pages a stable sorted listing", async ({ onTestFinished }) => {
    const d = createTestDisposableStore(onTestFinished);
    const client = await makeGatedHarness(await makeGatedHub(d), d);

    const firstResponse = await client.callTool({
      name: "runLinkRpcScript",
      arguments: {
        code: `async ({ con }) => con.explore({ kind: "browse", requestPermission: true, limit: 3 })`,
      },
    });
    expect(llmResult(firstResponse)).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "json": {
              "endpoint": "id:key:mx3wi1wn_P8F3Cd-s6dnch4dczAwXL47uHfF5tNpla8",
              "logs": [],
              "result": {
                "entries": [
                  {
                    "documentId": "linkrpc://$root/hubAccess@5560868beca678de.ts",
                    "interfaceHash": "5560868beca678de",
                    "interfaceId": "hubAccess",
                    "serviceId": "",
                  },
                  {
                    "documentId": "linkrpc://$root/hubGrantedServiceId@0729860c2fd54fc9.ts",
                    "interfaceHash": "0729860c2fd54fc9",
                    "interfaceId": "hubGrantedServiceId",
                    "serviceId": "",
                  },
                  {
                    "documentId": "linkrpc://hello/greeter@6a089c5e05cb0b9c.ts",
                    "interfaceHash": "6a089c5e05cb0b9c",
                    "interfaceId": "greeter",
                    "serviceId": "hello",
                  },
                ],
                "kind": "browse",
                "nextCursor": "3",
                "total": 5,
              },
              "status": "completed",
            },
            "type": "text",
          },
        ],
      }
    `);

    const secondResponse = await client.callTool({
      name: "runLinkRpcScript",
      arguments: {
        code: `async ({ con }) => con.explore({ kind: "browse", requestPermission: true, limit: 3, cursor: "3" })`,
      },
    });
    expect(llmResult(secondResponse)).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "json": {
              "endpoint": "id:key:mx3wi1wn_P8F3Cd-s6dnch4dczAwXL47uHfF5tNpla8",
              "logs": [],
              "result": {
                "entries": [
                  {
                    "documentId": "linkrpc://hub/hubServiceIdLease@2ef06807303760fc.ts",
                    "interfaceHash": "2ef06807303760fc",
                    "interfaceId": "hubServiceIdLease",
                    "serviceId": "hub",
                  },
                  {
                    "documentId": "linkrpc://hub/hubServiceIdRegistry@3089bc85428190dd.ts",
                    "interfaceHash": "3089bc85428190dd",
                    "interfaceId": "hubServiceIdRegistry",
                    "serviceId": "hub",
                  },
                ],
                "kind": "browse",
                "total": 5,
              },
              "status": "completed",
            },
            "type": "text",
          },
        ],
      }
    `);
  });

  it("supports exact service/interface filters and explicit internal interfaces", async ({ onTestFinished }) => {
    const d = createTestDisposableStore(onTestFinished);
    const client = await makeGatedHarness(await makeGatedHub(d), d);

    const response = await client.callTool({
      name: "runLinkRpcScript",
      arguments: {
        code: `async ({ con }) => con.explore({
                    kind: "browse",
                    requestPermission: true,
                    serviceId: "hello",
                    includeInternal: true,
                })`,
      },
    });

    expect(llmResult(response)).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "json": {
              "endpoint": "id:key:mx3wi1wn_P8F3Cd-s6dnch4dczAwXL47uHfF5tNpla8",
              "logs": [],
              "result": {
                "entries": [
                  {
                    "documentId": "linkrpc://hello/greeter@6a089c5e05cb0b9c.ts",
                    "interfaceHash": "6a089c5e05cb0b9c",
                    "interfaceId": "greeter",
                    "serviceId": "hello",
                  },
                  {
                    "documentId": "linkrpc://hello/hubrpc.defaults@4a6e3a1c5d66ba45.ts",
                    "interfaceHash": "4a6e3a1c5d66ba45",
                    "interfaceId": "hubrpc.defaults",
                    "serviceId": "hello",
                  },
                  {
                    "documentId": "linkrpc://hello/hubrpc.directory@fde86a77878692e3.ts",
                    "interfaceHash": "fde86a77878692e3",
                    "interfaceId": "hubrpc.directory",
                    "serviceId": "hello",
                  },
                  {
                    "documentId": "linkrpc://hello/hubrpc.schemas@e12e0c013a3dbd24.ts",
                    "interfaceHash": "e12e0c013a3dbd24",
                    "interfaceId": "hubrpc.schemas",
                    "serviceId": "hello",
                  },
                ],
                "kind": "browse",
                "total": 4,
              },
              "status": "completed",
            },
            "type": "text",
          },
        ],
      }
    `);
  });

  it("greps literal text in generated defineInterface source", async ({ onTestFinished }) => {
    const d = createTestDisposableStore(onTestFinished);
    const client = await makeGatedHarness(await makeGatedHub(d), d);

    const response = await client.callTool({
      name: "runLinkRpcScript",
      arguments: {
        code: `async ({ con }) => con.explore({
                    kind: "grep",
                    requestPermission: true,
                    pattern: "greeting",
                    syntax: "literal",
                })`,
      },
    });

    expect(llmResult(response)).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "json": {
              "endpoint": "id:key:mx3wi1wn_P8F3Cd-s6dnch4dczAwXL47uHfF5tNpla8",
              "logs": [],
              "result": {
                "entries": [
                  {
                    "documentId": "linkrpc://hello/greeter@6a089c5e05cb0b9c.ts",
                    "interfaceHash": "6a089c5e05cb0b9c",
                    "interfaceId": "greeter",
                    "matches": [
                      {
                        "lineRange": [
                          22,
                          24,
                        ],
                        "member": "hello",
                        "searchResult": "            z.object({
                      greeting: z.string(),
                  }),",
                      },
                    ],
                    "serviceId": "hello",
                  },
                ],
                "kind": "grep",
                "pattern": "greeting",
                "syntax": "literal",
                "total": 1,
              },
              "status": "completed",
            },
            "type": "text",
          },
        ],
      }
    `);
  });

  it("greps regex alternatives across document metadata and schema source", async ({ onTestFinished }) => {
    const d = createTestDisposableStore(onTestFinished);
    const client = await makeGatedHarness(await makeGatedHub(d), d);

    const response = await client.callTool({
      name: "runLinkRpcScript",
      arguments: {
        code: `async ({ con }) => con.explore({
                    kind: "grep",
                    requestPermission: true,
                    serviceId: "hello",
                    pattern: "Greets|greeting",
                    contextLines: 0,
                })`,
      },
    });

    expect(llmResult(response)).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "json": {
              "endpoint": "id:key:mx3wi1wn_P8F3Cd-s6dnch4dczAwXL47uHfF5tNpla8",
              "logs": [],
              "result": {
                "entries": [
                  {
                    "documentId": "linkrpc://hello/greeter@6a089c5e05cb0b9c.ts",
                    "interfaceHash": "6a089c5e05cb0b9c",
                    "interfaceId": "greeter",
                    "matches": [
                      {
                        "lineRange": [
                          10,
                          10,
                        ],
                        "searchResult": " * Greets by name.",
                      },
                      {
                        "lineRange": [
                          15,
                          15,
                        ],
                        "searchResult": "        description: "Greets by name.",",
                      },
                      {
                        "lineRange": [
                          23,
                          23,
                        ],
                        "member": "hello",
                        "searchResult": "                greeting: z.string(),",
                      },
                    ],
                    "serviceId": "hello",
                  },
                ],
                "kind": "grep",
                "pattern": "Greets|greeting",
                "syntax": "regex",
                "total": 1,
              },
              "status": "completed",
            },
            "type": "text",
          },
        ],
      }
    `);
  });

  it("inspects the complete generated virtual document", async ({ onTestFinished }) => {
    const d = createTestDisposableStore(onTestFinished);
    const client = await makeGatedHarness(await makeGatedHub(d), d);

    const response = await client.callTool({
      name: "runLinkRpcScript",
      arguments: {
        code: `async ({ con }) => con.explore({
                    kind: "inspect",
                    requestPermission: true,
                    serviceId: "hello",
                    interfaceId: "greeter",
                })`,
      },
    });

    expect(llmResult(response)).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "json": {
              "endpoint": "id:key:mx3wi1wn_P8F3Cd-s6dnch4dczAwXL47uHfF5tNpla8",
              "logs": [],
              "result": {
                "documentId": "linkrpc://hello/greeter@6a089c5e05cb0b9c.ts",
                "format": "source",
                "interfaceHash": "6a089c5e05cb0b9c",
                "interfaceId": "greeter",
                "kind": "inspect",
                "serviceId": "hello",
                "source": "// virtualDocument: "linkrpc://hello/greeter@6a089c5e05cb0b9c.ts"
      // serviceId: "hello"
      // interfaceId: "greeter"
      // interfaceHash: "6a089c5e05cb0b9c"
      // discoveredFrom: "hello"
      import { defineInterface, notificationType, requestType } from "@hediet/linkrpc";
      import { z } from "zod";

      /**
       * Greets by name.
       */
      export const greeterInterface = defineInterface(
          {
              id: "greeter",
              description: "Greets by name.",
          },
          {
              hello: requestType(
                  z.object({
                      name: z.string(),
                  }),
                  z.object({
                      greeting: z.string(),
                  }),
              ),
          },
      );
      ",
              },
              "status": "completed",
            },
            "type": "text",
          },
        ],
      }
    `);
  });

  it("inspects the exact raw wire schema", async ({ onTestFinished }) => {
    const d = createTestDisposableStore(onTestFinished);
    const client = await makeGatedHarness(await makeGatedHub(d), d);

    const response = await client.callTool({
      name: "runLinkRpcScript",
      arguments: {
        code: `async ({ con }) => con.explore({
                    kind: "inspect",
                    requestPermission: true,
                    serviceId: "hello",
                    interfaceId: "greeter",
                    format: "schema",
                })`,
      },
    });

    expect(llmResult(response)).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "json": {
              "endpoint": "id:key:mx3wi1wn_P8F3Cd-s6dnch4dczAwXL47uHfF5tNpla8",
              "logs": [],
              "result": {
                "documentId": "linkrpc://hello/greeter@6a089c5e05cb0b9c.ts",
                "format": "schema",
                "interfaceHash": "6a089c5e05cb0b9c",
                "interfaceId": "greeter",
                "kind": "inspect",
                "schema": {
                  "description": "Greets by name.",
                  "hash": "6a089c5e05cb0b9c",
                  "id": "greeter",
                  "methods": {
                    "hello": {
                      "params": {
                        "additionalProperties": false,
                        "properties": {
                          "name": {
                            "type": "string",
                          },
                        },
                        "required": [
                          "name",
                        ],
                        "type": "object",
                      },
                      "result": {
                        "additionalProperties": false,
                        "properties": {
                          "greeting": {
                            "type": "string",
                          },
                        },
                        "required": [
                          "greeting",
                        ],
                        "type": "object",
                      },
                    },
                  },
                },
                "serviceId": "hello",
              },
              "status": "completed",
            },
            "type": "text",
          },
        ],
      }
    `);
  });

  it("rejects missing kinds and invalid regular expressions", async ({ onTestFinished }) => {
    const d = createTestDisposableStore(onTestFinished);
    const exploreCalls: McpExploreCall[] = [];
    const client = await makeGatedHarness(
      await makeGatedHub(d),
      d,
      { onExploreCall: (call) => exploreCalls.push(call) },
    );

    const missingKind = await client.callTool({
      name: "runLinkRpcScript",
      arguments: { code: `async ({ con }) => con.explore({})` },
    });
    expect(llmResult(missingKind)).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "text": "runLinkRpcScript failed: explore requires \`kind: "browse" | "grep" | "inspect"\`.
          at <anonymous> (eval.js:2)
          at <eval> (eval.js:13)
      ",
            "type": "text",
          },
        ],
        "isError": true,
      }
    `);

    const invalidRegex = await client.callTool({
      name: "runLinkRpcScript",
      arguments: {
        code: `async ({ con }) => con.explore({ kind: "grep", pattern: "[" })`,
      },
    });
    expect(llmResult(invalidRegex)).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "text": "runLinkRpcScript failed: Invalid grep regular expression: Invalid regular expression: /[/iu: Unterminated character class
          at <anonymous> (eval.js:2)
          at <eval> (eval.js:13)
      ",
            "type": "text",
          },
        ],
        "isError": true,
      }
    `);
    expect(exploreCalls).toEqual([
      {
        arguments: {},
        error: "explore requires `kind: \"browse\" | \"grep\" | \"inspect\"`.",
      },
      {
        arguments: { kind: "grep", pattern: "[" },
        error: expect.stringContaining("Invalid grep regular expression"),
      },
    ]);
  });
});
