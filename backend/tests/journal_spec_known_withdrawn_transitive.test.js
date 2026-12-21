/**
 * KNOWN DEPARTURE: the test below is declared with `test.failing` because the
 * current code does not yet follow the cited spec rule. Jest reports it as passing
 * while the code still departs from the rule. When the code is fixed, Jest reports
 * it as failing: change `test.failing` to `test` then.
 *
 * Journal spec check: `publishWithdrawnProofs` (graph_state.js) writes potentially-outdated
 * freshness for every node it transitions, but stages a value-scoped InvalidateEvent only
 * for the directly withdrawn dependents (`becameStale = withdrawn.filter(...)`), not for
 * their transitively transitioned dependents.
 *
 * emission.md §Propagated persistent staleness requires an InvalidateEvent
 * value(currentValueId(D)) for every persisted fresh -> stale transition; storage.md
 * §Persistent stale records explains why: otherwise a later upstream `Unchanged`
 * silently erases the stored stale transition in replay.
 *
 * Construction (no clock tricks, deterministic computors):
 *   d (source) -> w -> z, and d -> a.
 *   1. pull z; invalidate d (d, w, z stale, markers authored).
 *   2. pull a starts: recomputes d (clear valid[d] staged), then a's computor waits.
 *   3. pull z runs concurrently: recomputes d, w, z and commits w, z up-to-date with
 *      edges d -> w and w -> z.
 *   4. pull a commits: its clear of valid[d] withdraws w (committed by step 3);
 *      propagation transitions w AND z to potentially-outdated; only w gets a record.
 *   5. pull w: w's computor answers Unchanged, so w is fresh again.
 * Now replay: z's certificate names w's current occurrence, w is fresh, and nothing
 * invalidates z's occurrence => z fresh. Graph: z potentially-outdated.
 */
const { makeSpecGraph, replayDisagreement, deferred, until, makeUnchanged, value } = require("./journal_spec_graph_helpers");

describe("Journal spec: staleness propagated from a withdrawn proof", () => {
    test.failing("every fresh -> stale transition written at the commit seam has its value-scoped record", async () => {
        let dVersion = 0;
        let wAnswersUnchanged = false;
        let aEntered = false;
        const gateA = deferred();
        let blockA = false;
        const { db, graph } = await makeSpecGraph([
            { output: "d", inputs: [], isDeterministic: true, hasSideEffects: false, computor: async () => value(++dVersion) },
            {
                output: "w", inputs: ["d"], isDeterministic: true, hasSideEffects: false,
                computor: async ([d], old) => (wAnswersUnchanged && old !== undefined ? makeUnchanged() : value(d.value * 10)),
            },
            { output: "z", inputs: ["w"], isDeterministic: true, hasSideEffects: false, computor: async ([w]) => value(w.value + 1) },
            {
                output: "a", inputs: ["d"], isDeterministic: true, hasSideEffects: false,
                computor: async ([d]) => { if (blockA) { aEntered = true; await gateA.promise; } return value(d.value + 1000); },
            },
        ]);
        try {
            await graph.pull("z");
            await graph.invalidate("d");
            expect(await replayDisagreement(db, graph)).toBeUndefined();

            blockA = true;
            const pullA = graph.pull("a");
            await until(() => aEntered, "a's computor");
            await graph.pull("z"); // commits d, w, z while pull(a) is still open
            expect(await replayDisagreement(db, graph)).toBeUndefined();
            gateA.resolve();
            await pullA;
            expect(await graph.getFreshness("w")).toBe("potentially-outdated");
            expect(await graph.getFreshness("z")).toBe("potentially-outdated");
            expect(await replayDisagreement(db, graph)).toBeUndefined();

            wAnswersUnchanged = true;
            await graph.pull("w");
            expect(await graph.getFreshness("w")).toBe("up-to-date");
            expect(await graph.getFreshness("z")).toBe("potentially-outdated");
            // The rule: persisted graph == project(retained Journal).
            expect(await replayDisagreement(db, graph)).toBeUndefined();
        } finally {
            await db.close();
        }
    });
});
