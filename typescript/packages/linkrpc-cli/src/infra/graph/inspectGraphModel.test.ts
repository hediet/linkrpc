import { describe, expect, it } from "vitest";
import { createGraphTree, graphRefKey, GraphObjectCache, type GraphRef } from "./inspectGraphModel";

describe("graph tree rendering", () => {
    const root: GraphRef = { kind: "node", id: "root" };
    const child: GraphRef = { kind: "node", id: "child" };

    it("renders cycles and shared references without duplicating subtrees", () => {
        const cache = new GraphObjectCache();
        cache.put([
            { ref: root, value: { first: child, second: child } },
            { ref: child, value: { parent: root, title: "Child" } },
        ]);
        const expanded = new Set([graphRefKey(root), graphRefKey(child)]);

        expect(createGraphTree(root, cache, expanded).map((line) => line.text))
            .toMatchInlineSnapshot(`
              [
                "$ → node:root",
                "$.first → node:child",
                "$.first.parent → node:root ↩ cycle to $",
                "$.first.title = "Child"",
                "$.second → node:child ↗ shared with $.first",
              ]
            `);
    });

    it("keeps unloaded references visible and expandable after they arrive", () => {
        const cache = new GraphObjectCache();
        cache.put([{ ref: root, value: { child } }]);
        const expanded = new Set([graphRefKey(root), graphRefKey(child)]);

        expect(createGraphTree(root, cache, expanded).map((line) => line.text)).toEqual([
            "$ → node:root",
            "$.child → node:child [not loaded]",
        ]);

        cache.put([{ ref: child, value: { title: "Loaded" } }]);
        expect(createGraphTree(root, cache, expanded).map((line) => line.text)).toEqual([
            "$ → node:root",
            "$.child → node:child",
            '$.child.title = "Loaded"',
        ]);
    });
});
