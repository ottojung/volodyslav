/**
 * KNOWN DEPARTURE: the test below is declared with `test.failing` because the
 * current code does not yet follow the cited spec rule. Jest reports it as passing
 * while the code still departs from the rule. When the code is fixed, Jest reports
 * it as failing: change `test.failing` to `test` then.
 *
 * Journal spec check: a cache revalidation staged by one open transaction is published after a
 * concurrent commit withdrew the proof it relied on.
 *
 * `x` is restored to up-to-date through the cache predicate (every incoming validity edge
 * present, recompute.js `allIncomingValidityPresent`) while pull(a) is still open. The
 * restoration writes only `freshness[x] = up-to-date` plus a ValidateEvent whose basis is
 * the d occurrence committed at staging time. A concurrent pull(y) then recomputes d
 * (new occurrence D1), clearing valid[d] (withdrawing x) and committing. pull(a) commits
 * last: its blind freshness write makes x up-to-date again although valid[d] no longer
 * holds x and d's selected occurrence is no longer the one x's certificate names.
 *
 * The withdrawn-proof machinery in graph_state.js only handles clears made by the
 * committing transaction itself, not evidence another commit withdrew from under it.
 *
 * Rule (locking.md §Fundamental publication invariant, emission.md §Emission law):
 * persisted graph == project(retained Journal) after every commit.
 */
const { makeSpecGraph, replayDisagreement, deferred, until, makeUnchanged, value } = require("./journal_spec_graph_helpers");

describe("Journal spec: concurrent pulls, revalidation vs withdrawal", () => {
    test.failing("a restored-fresh node whose proof a concurrent commit withdrew", async () => {
        let dCalls = 0;
        const gateA = deferred();
        let blockA = false;
        let aEntered = false;
        const { db, graph } = await makeSpecGraph([
            {
                output: "d", inputs: [], isDeterministic: false, hasSideEffects: false,
                computor: async () => {
                    dCalls++;
                    if (dCalls === 1) return value(0);
                    if (dCalls === 2) return makeUnchanged();
                    return value(1);
                },
            },
            { output: "x", inputs: ["d"], isDeterministic: true, hasSideEffects: false, computor: async ([d]) => value(d.value + 10) },
            {
                output: "a", inputs: ["x"], isDeterministic: true, hasSideEffects: false,
                computor: async ([x]) => { if (blockA) { aEntered = true; await gateA.promise; } return value(x.value + 100); },
            },
            { output: "y", inputs: ["d"], isDeterministic: true, hasSideEffects: false, computor: async ([d]) => value(d.value + 20) },
        ]);
        try {
            await graph.pull("a");
            await graph.pull("y");
            await graph.invalidate("d");
            // make `a` itself need recomputation so that its computor (and the gate) runs
            await graph.invalidate("a");
            expect(await replayDisagreement(db, graph)).toBeUndefined();

            blockA = true;
            const pullA = graph.pull("a"); // d Unchanged -> x restored by the cache predicate
            await until(() => aEntered, "a's computor");
            await graph.pull("y");        // d recomputed (D1), valid[d] cleared, commits
            expect(await replayDisagreement(db, graph)).toBeUndefined();
            gateA.resolve();
            await pullA;

            expect(await graph.getValue("d")).toEqual(value(1));
            const xFresh = await graph.getFreshness("x");
            // Graph claims x (and a) up to date, yet valid[d] no longer lists x.
            const xId = db.getActiveIdentifierLookup().keyToId.get(JSON.stringify({ head: "x", args: [] }));
            const dId = db.getActiveIdentifierLookup().keyToId.get(JSON.stringify({ head: "d", args: [] }));
            expect(xId).toBeDefined(); expect(dId).toBeDefined();
            const dDependents = ((await db.getSchemaStorage().valid.get(dId)) ?? []).map((id) => JSON.stringify(id));
            expect({ xFresh, dListsX: dDependents.includes(JSON.stringify(xId)) }).toEqual({ xFresh: "up-to-date", dListsX: false });
            // The rule: persisted graph == project(retained Journal).
            const disagreement = await replayDisagreement(db, graph);
            expect({ xFresh, disagreement }).toEqual({ xFresh: expect.anything(), disagreement: undefined });
        } finally {
            await db.close();
        }
    });
});
