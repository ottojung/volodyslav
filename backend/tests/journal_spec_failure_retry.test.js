/**
 * Journal spec check: a publication that fails at the durable write, at a non-empty history and
 * with new identifiers allocated, leaves graph == project(Journal) and a hole-free writer
 * stream after the retry (emission.md §Atomicity and allocator safety, locking.md step 9,
 * "failed transactions consume no durable sequence coordinate"). The existing tests inject
 * the failure only into the very first publication of an empty database.
 */
const { makeSpecGraph, checkGraphEqualsReplay, value } = require("./journal_spec_graph_helpers");
const { readCommittedWriterState } = require("../src/generators/incremental_graph/journal_store");
const { readRetainedJournal } = require("./retained_journal_helper");
const { journalSequenceToString, validateJournalReplica } = require("../src/generators/incremental_graph/journal");

describe("Journal spec: failed publication after history exists", () => {
    test("failure then retry keeps graph == replay and a contiguous stream", async () => {
        let n = 0;
        const { db, graph } = await makeSpecGraph([
            { output: "d", inputs: [], isDeterministic: false, hasSideEffects: false, computor: async () => value(++n) },
            { output: "x", inputs: ["d"], isDeterministic: true, hasSideEffects: false, computor: async ([d]) => value(d.value + 1) },
            { output: "fresh_node", inputs: ["x"], isDeterministic: true, hasSideEffects: false, computor: async ([x]) => value(x.value + 1) },
        ]);
        try {
            await graph.pull("x");
            await graph.invalidate("d");
            await checkGraphEqualsReplay(db, graph);

            const storage = db.getSchemaStorage();
            const original = storage.batch;
            storage.batch = async () => { throw new Error("injected failure"); };
            try {
                await expect(graph.pull("fresh_node")).rejects.toThrow("injected failure");
            } finally {
                storage.batch = original;
            }
            await checkGraphEqualsReplay(db, graph);
            expect(await graph.getFreshness("fresh_node")).toBeUndefined();

            await graph.pull("fresh_node");
            await checkGraphEqualsReplay(db, graph);

            const journal = db.getSchemaStorage().journal;
            const replica = await readRetainedJournal(journal);
            expect(validateJournalReplica(replica)).toBeUndefined();
            const state = await readCommittedWriterState(journal, db.getFingerprint());
            const sequences = [...replica.values()].flat().map((r) => Number(journalSequenceToString(r.id.sequence))).sort((a, b) => a - b);
            expect(sequences).toEqual(sequences.map((_, i) => i + 1));
            expect(journalSequenceToString(state.writerHead)).toBe(String(sequences.length));
        } finally {
            await db.close();
        }
    });
});
