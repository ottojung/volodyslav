/**
 * KNOWN DEPARTURE: the test below is declared with `test.failing` because the
 * current code does not yet follow the cited spec rule. Jest reports it as passing
 * while the code still departs from the rule. When the code is fixed, Jest reports
 * it as failing: change `test.failing` to `test` then.
 *
 * Journal spec check: the validation basis is resolved while the transaction body runs, not
 * inside serialized finalization (emission.md §Staging and serialized finalization step 4,
 * §Validation basis finalization; locking.md §Ordinary graph operations steps 2-3).
 *
 * Two concurrent top-level pulls `a` and `b` share the stale source `d`. Pull `a`
 * recomputes `d` (new occurrence D1) and its transaction stays open while `a`'s
 * computor runs. Pull `b` then takes telescope(d), sees `d` still stale in committed
 * state, its (non-deterministic) computor answers Unchanged, so `b` stages a revalidation
 * of the committed occurrence D0 and a certificate for `b` naming D0. `a` commits, then
 * `b` commits: the graph now holds d = D1's payload, and `b` up-to-date with a valid
 * edge d -> b, although `b` was computed from D0's payload and its certificate names D0.
 *
 * Expected by the spec: the persisted basis describes the actual committed computation
 * (b was computed from D0), or the operation retries/recomputes/fails.
 * Observed: `b`'s basis is resolved only after its computor returns, from whatever is
 * committed then, so it names D1 although b's computor saw D0's payload. Graph and
 * replay agree (both say b is fresh), and both are wrong: an up-to-date b serves a
 * value computed from a superseded input. The validity edge d -> b is likewise added
 * at commit against the newer d.
 */
const { makeSpecGraph, replayDisagreement, deferred, until, makeUnchanged, value } = require("./journal_spec_graph_helpers");

describe("Journal spec: concurrent pulls sharing a stale dependency", () => {
    test.failing("a certificate staged against a superseded input occurrence is published as fresh", async () => {
        let dCalls = 0;
        const gateA = deferred();
        const gateB = deferred();
        let aEntered = false;
        let bEntered = false;
        /** @type {unknown} */
        let bSawD;
        const { db, graph } = await makeSpecGraph([
            {
                output: "d", inputs: [], isDeterministic: false, hasSideEffects: false,
                computor: async () => {
                    dCalls++;
                    if (dCalls === 1) return value(0);
                    if (dCalls === 2) return value(1);
                    return makeUnchanged();
                },
            },
            {
                output: "a", inputs: ["d"], isDeterministic: true, hasSideEffects: false,
                computor: async ([d]) => { aEntered = true; await gateA.promise; return value(d.value + 100); },
            },
            {
                output: "b", inputs: ["d"], isDeterministic: true, hasSideEffects: false,
                computor: async ([d]) => { bSawD = d; bEntered = true; await gateB.promise; return value(d.value + 200); },
            },
        ]);
        try {
            await graph.pull("d");
            await graph.invalidate("d");
            expect(await replayDisagreement(db, graph)).toBeUndefined();

            const pullA = graph.pull("a");
            await until(() => aEntered, "a's computor");
            const pullB = graph.pull("b");
            await until(() => bEntered, "b's computor");
            gateA.resolve();
            await pullA;
            gateB.resolve();
            await pullB;

            // Graph and replay agree with each other here (the Journal mirrors the graph)...
            expect(await replayDisagreement(db, graph)).toBeUndefined();
            // ...but both state something false: `b` was computed from d's superseded
            // payload (d = 0, occurrence D0) while the published certificate names the
            // occurrence pull(a) committed (D1, payload d = 1), and `b` is up to date.
            expect(bSawD).toEqual(value(0));
            expect(await graph.getValue("d")).toEqual(value(1));
            // The rule (emission.md §Validation basis finalization): a fresh certificate
            // must describe the computation that actually committed. A fresh `b` must
            // therefore have been computed from the current d.
            const bFresh = (await graph.getFreshness("b")) === "up-to-date";
            const bComputedFromCurrentD = JSON.stringify(bSawD) === JSON.stringify(await graph.getValue("d"));
            expect({ bFresh, bComputedFromCurrentD }).not.toEqual({ bFresh: true, bComputedFromCurrentD: false });
        } finally {
            await db.close();
        }
    });
});
