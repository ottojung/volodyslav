/**
 * Journal spec check: model-based check of the core replay invariant
 *
 *     semanticGraph(persistedGraph) == semanticGraph(project(retainedJournal))
 *
 * (incremental-graph-journal.md §Replay completeness, lowered per
 * incremental-graph-journal-replay.md §Lowering) over random sequences of
 * ordinary operations on a real IncrementalGraph with a small diamond schema.
 *
 * After every operation the probe runs the shipped migration-time checker
 * `verifyTargetReplica` against the ACTIVE replica: it validates the whole
 * retained Journal, projects it with the reference oracle, and compares
 * presence, payload, identifier, timestamps, freshness, validity edges and the
 * allocator watermark with the persisted graph sublevels. It also asserts the
 * committed invariant `selfProofReady(K) => fresh(K)`.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const { getRootDatabase, IDENTIFIERS_KEY, parseIdentifierLookup } = require("../src/generators/incremental_graph/database");
const { GRAPH_SCHEME_KEY } = require("../src/generators/incremental_graph/database/graph_scheme");
const { createIncrementalGraph, makeUnchanged } = require("../src/generators/incremental_graph");
const { projectRetainedJournal, verifyTargetReplica } = require("./merge_rules_helpers");
const { makeJournalAuthor } = require("../src/generators/incremental_graph/journal");
const { readCommittedWriterState } = require("../src/generators/incremental_graph/journal_store");
const { readRetainedJournal } = require("./retained_journal_helper");
const { makeReplicaSource } = require("../src/generators/incremental_graph/journal/oracle");
const { deriveInputPositions } = require("../src/generators/incremental_graph/database/graph_scheme");
const { nodeKeyStringToString, stringToNodeKeyString } = require("../src/generators/incremental_graph/database");
const { getMockedRootCapabilities } = require("./spies");
const { stubLogger, stubEnvironment, stubDatetime, stubSleeper, stubScheduler, stubRuntimeStateStorage } = require("./stubs");
const { textComputedValue } = require("./computed_value_fixture");

function makeRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

function testCapabilities() {
    fs.mkdtempSync(path.join(os.tmpdir(), "journal-spec-model-"));
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    stubSleeper(capabilities);
    stubScheduler(capabilities);
    stubRuntimeStateStorage(capabilities);
    return capabilities;
}

/**
 * Diamond: a, b sources; m(a); n(a,b); top(m,n).
 * Each source returns its box; derived nodes concatenate inputs, and with some
 * probability (driven by the box) return Unchanged when their old value exists.
 */
function makeNodes(state) {
    const text = (value) => (value === undefined ? "?" : value.description);
    const derived = (name) => async (inputs, oldValue) => {
        if (oldValue !== undefined && state.unchanged.has(name)) {
            return makeUnchanged();
        }
        return textComputedValue(name + "(" + inputs.map(text).join(",") + ")");
    };
    return [
        { output: "a", inputs: [], computor: async () => textComputedValue("a" + state.a), isDeterministic: false, hasSideEffects: false },
        { output: "b", inputs: [], computor: async () => textComputedValue("b" + state.b), isDeterministic: false, hasSideEffects: false },
        { output: "m", inputs: ["a"], computor: derived("m"), isDeterministic: false, hasSideEffects: false },
        { output: "n", inputs: ["a", "b"], computor: derived("n"), isDeterministic: false, hasSideEffects: false },
        { output: "top", inputs: ["m", "n"], computor: derived("top"), isDeterministic: false, hasSideEffects: false },
    ];
}

async function checkActiveReplica(db) {
    const storage = db.getSchemaStorage();
    const lookup = parseIdentifierLookup(await storage.global.get(IDENTIFIERS_KEY), "probe");
    const graphScheme = await storage.global.get(GRAPH_SCHEME_KEY);
    const localWriter = makeJournalAuthor(db.getFingerprint());
    await verifyTargetReplica(storage, lookup, graphScheme, localWriter, "active");
    // selfProofReady(K) => fresh(K) on the committed projection.
    const committed = await readCommittedWriterState(storage.journal, db.getFingerprint());
    const replica = await readRetainedJournal(storage.journal, committed);
    const projection = await projectRetainedJournal({
        source: makeReplicaSource(replica),
        localWriter,
        currentInputKeysOfNode: (keyText) => {
            try {
                return deriveInputPositions(graphScheme, stringToNodeKeyString(keyText)).map(nodeKeyStringToString);
            } catch {
                return [];
            }
        },
    });
    if (projection instanceof Error) {
        throw projection;
    }
    return {
        unmarked: [...projection.unmarkedPropagatedStaleness],
        present: projection.occurrences.length,
        stale: projection.occurrences.filter((o) => !o.fresh).length,
    };
}

const NAMES = ["a", "b", "m", "n", "top"];

describe("Journal spec: persisted graph equals project(Journal) after random ordinary operations", () => {
    const seeds = [11, 23, 37, 41, 59, 73];
    test.each(seeds)("seed %i", async (seed) => {
        const random = makeRandom(seed);
        const capabilities = testCapabilities();
        const db = await getRootDatabase(capabilities);
        try {
            const state = { a: 0, b: 0, unchanged: new Set() };
            const graph = await createIncrementalGraph(capabilities, db, makeNodes(state));
            const log = [];
            let invalidations = 0;
            let staleSeen = 0;
            let presentAtEnd = 0;
            for (let step = 0; step < 25; step++) {
                const choice = random();
                const name = NAMES[Math.floor(random() * NAMES.length)];
                state.unchanged = new Set(NAMES.filter(() => random() < 0.3));
                if (choice < 0.45) {
                    log.push("pull " + name);
                    await graph.pull(name);
                } else if (choice < 0.75) {
                    if (random() < 0.5) {
                        state.a += 1;
                    } else {
                        state.b += 1;
                    }
                    log.push("invalidate " + name);
                    try {
                        await graph.invalidate(name);
                        invalidations++;
                    } catch (error) {
                        log.push("  (invalidate threw: " + error.name + ")");
                        continue;
                    }
                } else {
                    log.push("pull top");
                    await graph.pull("top");
                }
                let unmarked;
                try {
                    const checked = await checkActiveReplica(db);
                    unmarked = checked.unmarked;
                    staleSeen += checked.stale;
                    presentAtEnd = checked.present;
                } catch (error) {
                    throw new Error("after [" + log.join("; ") + "]: " + error.message);
                }
                expect({ after: log.join("; "), unmarked }).toEqual({ after: log.join("; "), unmarked: [] });
            }
            // Non-vacuity: the run really invalidated, really saw stale nodes,
            // and ended with a materialized graph.
            expect(invalidations).toBeGreaterThan(0);
            expect(staleSeen).toBeGreaterThan(0);
            expect(presentAtEnd).toBeGreaterThan(0);
        } finally {
            await db.close();
        }
    }, 60000);
});
