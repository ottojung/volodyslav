/**
 * Journal spec check: random sequential sequences of pull / invalidate over
 * a small DAG whose computors randomly return a new value or Unchanged. After every
 * operation the persisted graph must equal project(retained Journal) (emission law), as
 * checked by the production verifier. No property library is a dependency, so this uses a
 * seeded PRNG; a failing seed and step are reported.
 */
const { makeSpecGraph, replayDisagreement, makeUnchanged, value } = require("./journal_spec_graph_helpers");

function prng(seed) {
    let s = seed >>> 0;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

const NODES = [
    { output: "s1", inputs: [] },
    { output: "s2", inputs: [] },
    { output: "m", inputs: ["s1", "s2"] },
    { output: "n", inputs: ["s1"] },
    { output: "p", inputs: ["m", "n"] },
    { output: "q", inputs: ["p", "s2"] },
];

async function runSeed(seed, steps) {
    const rand = prng(seed);
    const defs = NODES.map((node) => ({
        output: node.output, inputs: node.inputs, isDeterministic: false, hasSideEffects: false,
        computor: async (inputs, old) => {
            if (old !== undefined && rand() < 0.4) return makeUnchanged();
            const sum = inputs.reduce((acc, v) => acc + v.value, 0);
            return value(sum + Math.floor(rand() * 3));
        },
    }));
    const { db, graph } = await makeSpecGraph(defs);
    const log = [];
    try {
        for (let i = 0; i < steps; i++) {
            const node = NODES[Math.floor(rand() * NODES.length)].output;
            const materialized = (await graph.getFreshness(node)) !== undefined;
            const op = materialized && rand() < 0.45 ? "invalidate" : "pull";
            log.push(op + "(" + node + ")");
            if (op === "pull") await graph.pull(node); else await graph.invalidate(node);
            const disagreement = await replayDisagreement(db, graph);
            if (disagreement !== undefined) {
                return "seed " + seed + " after " + log.join(", ") + ": " + disagreement;
            }
        }
        return undefined;
    } finally {
        await db.close();
    }
}

describe("Journal spec: random sequential operation sequences", () => {
    test("graph == replay after every operation (40 seeds x 30 ops)", async () => {
        const failures = [];
        for (let seed = 1; seed <= 40; seed++) {
            const failure = await runSeed(seed, 30);
            if (failure !== undefined) failures.push(failure);
        }
        expect(failures).toEqual([]);
    }, 240000);
});
