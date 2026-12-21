/**
 * Journal spec check: sequential pull/invalidate/Unchanged sequences keep
 * persisted graph == project(retained Journal) after every step, checked with the
 * production verifier. This is the property the emission law states; no existing test
 * asserts it over the real pull/invalidate path after each operation.
 */
const { makeSpecGraph, checkGraphEqualsReplay, makeUnchanged, value } = require("./journal_spec_graph_helpers");

describe("Journal spec: sequential operations keep graph == replay", () => {
    test("pull, invalidate, Unchanged, re-pull on a diamond", async () => {
        let source = 1;
        let wUnchanged = false;
        const { db, graph } = await makeSpecGraph([
            { output: "d", inputs: [], computor: async () => value(source), isDeterministic: false, hasSideEffects: false },
            { output: "w", inputs: ["d"], computor: async ([d], old) => (wUnchanged && old !== undefined ? makeUnchanged() : value(d.value * 2)), isDeterministic: true, hasSideEffects: false },
            { output: "e", inputs: ["d"], computor: async ([d]) => value(d.value + 1), isDeterministic: true, hasSideEffects: false },
            { output: "z", inputs: ["w", "e"], computor: async ([w, e]) => value(w.value + e.value), isDeterministic: true, hasSideEffects: false },
        ]);
        try {
            const steps = [
                async () => graph.pull("z"),
                async () => graph.invalidate("d"),
                async () => graph.pull("w"),
                async () => graph.pull("z"),
                async () => { source = 5; await graph.invalidate("d"); },
                async () => { wUnchanged = true; await graph.pull("z"); },
                async () => graph.invalidate("w"),
                async () => graph.pull("e"),
                async () => graph.pull("z"),
            ];
            for (const step of steps) {
                await step();
                await expect(checkGraphEqualsReplay(db, graph)).resolves.toBeUndefined();
            }
        } finally {
            await db.close();
        }
    });
});
