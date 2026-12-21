/**
 * Journal spec check: concurrent pulls and nested-pull commits.
 *
 * Rules:
 * - `incremental-graph-volatile-consistency.md` P11 and `incremental-graph-locking-design.md`
 *   §pull step 4: every nested pull opens its own transaction and commits before the parent
 *   computor runs, so a dependency's progress survives a parent failure.
 * - `incremental-graph-journal-locking.md` §Fundamental publication invariant: after every
 *   commit the persisted graph equals project(retained Journal).
 * - `incremental-graph-journal-emission.md` §Validation basis finalization: a fresh
 *   certificate describes the computation that committed, so a fresh node was computed from
 *   the input occurrences its certificate names.
 *
 * The three scenarios below interleave pulls the way the HTTP handlers do (several pulls
 * open at once, sharing an upstream node). With nested pulls sharing the parent's one
 * transaction, each of them produced either graph != replay or a fresh node computed from a
 * superseded input.
 */
const { makeSpecGraph, replayDisagreement, checkGraphEqualsReplay, deferred, until, makeUnchanged, value } = require("./journal_spec_graph_helpers");

/**
 * @param {ReturnType<typeof import("../src/generators/incremental_graph/database").getRootDatabase> extends Promise<infer T> ? T : never} db
 * @param {string} head
 * @returns {string | undefined}
 */
function identifierOf(db, head) {
    const id = db.getActiveIdentifierLookup().keyToId.get(JSON.stringify({ head, args: [] }));
    return id === undefined ? undefined : JSON.stringify(id);
}

/**
 * An up-to-date node must still be listed by every input's validity set.
 * @param {*} db
 * @param {*} graph
 * @param {string} dependent
 * @param {string} input
 * @returns {Promise<boolean>}
 */
async function freshImpliesProven(db, graph, dependent, input) {
    if ((await graph.getFreshness(dependent)) !== "up-to-date") {
        return true;
    }
    const inputId = db.getActiveIdentifierLookup().keyToId.get(JSON.stringify({ head: input, args: [] }));
    const listed = ((await db.getSchemaStorage().valid.get(inputId)) ?? []).map((id) => JSON.stringify(id));
    return listed.includes(identifierOf(db, dependent));
}

describe("Journal spec: concurrent pulls", () => {
    test("a node published fresh was computed from the input occurrence that committed", async () => {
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

            const pullA = graph.pull("a");
            await until(() => aEntered, "a's computor");
            const pullB = graph.pull("b");
            await until(() => bEntered, "b's computor");
            gateA.resolve();
            await pullA;
            gateB.resolve();
            await pullB;

            await expect(checkGraphEqualsReplay(db, graph)).resolves.toBeUndefined();
            expect(await graph.getFreshness("b")).toBe("up-to-date");
            expect(bSawD).toEqual(await graph.getValue("d"));
            expect(await graph.getValue("b")).toEqual(value(/** @type {{value: number}} */ (await graph.getValue("d")).value + 200));
        } finally {
            await db.close();
        }
    });

    test("staleness and proofs stay consistent when pulls of one upstream node overlap", async () => {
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

            blockA = true;
            const pullA = graph.pull("a");
            await until(() => aEntered, "a's computor");
            await graph.pull("z");
            expect(await replayDisagreement(db, graph)).toBeUndefined();
            gateA.resolve();
            await pullA;
            expect(await replayDisagreement(db, graph)).toBeUndefined();

            wAnswersUnchanged = true;
            await graph.pull("w");
            expect(await replayDisagreement(db, graph)).toBeUndefined();
            await graph.pull("z");
            expect(await replayDisagreement(db, graph)).toBeUndefined();
            expect(await freshImpliesProven(db, graph, "w", "d")).toBe(true);
            expect(await freshImpliesProven(db, graph, "z", "w")).toBe(true);
            expect(await graph.getValue("z")).toEqual(value(/** @type {{value: number}} */ (await graph.getValue("w")).value + 1));
        } finally {
            await db.close();
        }
    });

    test("a node restored to fresh keeps the proof it relies on while another pull recomputes its input", async () => {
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
            await graph.invalidate("a");

            blockA = true;
            const pullA = graph.pull("a");
            await until(() => aEntered, "a's computor");
            await graph.pull("y");
            gateA.resolve();
            await pullA;

            await expect(checkGraphEqualsReplay(db, graph)).resolves.toBeUndefined();
            expect(await freshImpliesProven(db, graph, "x", "d")).toBe(true);
            expect(await freshImpliesProven(db, graph, "a", "x")).toBe(true);
            expect(await freshImpliesProven(db, graph, "y", "d")).toBe(true);
        } finally {
            await db.close();
        }
    });
});

describe("Journal spec: nested pulls commit on their own", () => {
    test("P11: a dependency recomputed by a failing parent pull stays committed", async () => {
        let failParent = true;
        const { db, graph } = await makeSpecGraph([
            { output: "d", inputs: [], isDeterministic: true, hasSideEffects: false, computor: async () => value(1) },
            {
                output: "p", inputs: ["d"], isDeterministic: true, hasSideEffects: false,
                computor: async ([d]) => { if (failParent) throw new Error("parent failed"); return value(d.value + 1); },
            },
        ]);
        try {
            await expect(graph.pull("p")).rejects.toThrow("parent failed");
            await expect(checkGraphEqualsReplay(db, graph)).resolves.toBeUndefined();
            expect(await graph.getFreshness("d")).toBe("up-to-date");
            expect(await graph.getValue("d")).toEqual(value(1));
            expect(await graph.getFreshness("p")).toBeUndefined();

            failParent = false;
            await expect(graph.pull("p")).resolves.toEqual(value(2));
            await expect(checkGraphEqualsReplay(db, graph)).resolves.toBeUndefined();
        } finally {
            await db.close();
        }
    });
});

/**
 * @param {number} seed
 * @returns {() => number}
 */
function prng(seed) {
    let s = seed >>> 0;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

const DAG = [
    { output: "s1", inputs: [] },
    { output: "s2", inputs: [] },
    { output: "m", inputs: ["s1", "s2"] },
    { output: "n", inputs: ["s1"] },
    { output: "p", inputs: ["m", "n"] },
    { output: "q", inputs: ["p", "s2"] },
    { output: "r", inputs: ["n"] },
];

/**
 * Rounds of 2-3 concurrent pulls over a small DAG with computors that wait a few
 * milliseconds and return a new value or `Unchanged`, separated by invalidations.
 * @param {number} seed
 * @param {number} rounds
 * @returns {Promise<string | undefined>} the first disagreement, or undefined.
 */
async function runConcurrentSeed(seed, rounds) {
    const rand = prng(seed);
    const defs = DAG.map((node) => ({
        output: node.output, inputs: node.inputs, isDeterministic: false, hasSideEffects: false,
        computor: async (/** @type {Array<{value: number}>} */ inputs, /** @type {unknown} */ old) => {
            await new Promise((r) => setTimeout(r, Math.floor(rand() * 4)));
            const sum = inputs.reduce((acc, v) => acc + v.value, 0);
            if (old !== undefined && rand() < 0.4) return makeUnchanged();
            return value(sum + Math.floor(rand() * 3));
        },
    }));
    const { db, graph } = await makeSpecGraph(defs);
    const log = [];
    try {
        for (let i = 0; i < rounds; i++) {
            const count = 2 + Math.floor(rand() * 2);
            const targets = [];
            for (let k = 0; k < count; k++) targets.push(DAG[Math.floor(rand() * DAG.length)].output);
            log.push("pull[" + targets.join("|") + "]");
            await Promise.all(targets.map((t) => graph.pull(t)));
            let disagreement = await replayDisagreement(db, graph);
            if (disagreement !== undefined) return "seed " + seed + " after " + log.join(", ") + ": " + disagreement;
            const inv = DAG[Math.floor(rand() * DAG.length)].output;
            if ((await graph.getFreshness(inv)) !== undefined) {
                log.push("invalidate(" + inv + ")");
                await graph.invalidate(inv);
                disagreement = await replayDisagreement(db, graph);
                if (disagreement !== undefined) return "seed " + seed + " after " + log.join(", ") + ": " + disagreement;
            }
        }
        return undefined;
    } finally {
        await db.close();
    }
}

describe("Journal spec: random concurrent pull rounds", () => {
    test("graph == project(Journal) after every round (30 seeds x 12 rounds)", async () => {
        const failures = [];
        for (let seed = 1; seed <= 30; seed++) {
            const failure = await runConcurrentSeed(seed, 12);
            if (failure !== undefined) failures.push(failure);
        }
        expect(failures).toEqual([]);
    }, 120000);
});
