/**
 * Journal spec check. `incremental-graph-journal-replay.md` §Dependency closure and
 * §Freshness: `currentInputEdges(K)` is the set of K's distinct direct input keys. A
 * node which names one input at two positions has one input edge, one basis entry and
 * one validity row for it, so after a pull the graph and replay of its Journal agree
 * that it is fresh, and after an invalidation that it is stale.
 */
const { makeSpecGraph, checkGraphEqualsReplay, value } = require("./journal_spec_graph_helpers");

describe("Journal spec: a node that names one input twice", () => {
    test("graph equals replay after a pull, an invalidation and a second pull", async () => {
        let base = 1;
        const { db, graph } = await makeSpecGraph([
            { output: "b", inputs: [], computor: async () => value(base), isDeterministic: false, hasSideEffects: false },
            { output: "f", inputs: ["b", "b"], computor: async (i) => value(i[0].value + i[1].value), isDeterministic: true, hasSideEffects: false },
        ]);
        try {
            expect((await graph.pull("f")).value).toBe(2);
            expect(await graph.getFreshness("f")).toBe("up-to-date");
            await checkGraphEqualsReplay(db, graph);
            base = 5;
            await graph.invalidate("b");
            await checkGraphEqualsReplay(db, graph);
            expect((await graph.pull("f")).value).toBe(10);
            await checkGraphEqualsReplay(db, graph);
        } finally {
            await db.close();
        }
    });
});
