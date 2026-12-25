/**
 * Journal spec check. `incremental-graph-journal-replay.md` §Dependency closure: for
 * a node whose family is not in the current schema, `currentInputEdges(K)` is empty.
 * A selected ValueEvent of such a node projects as present with no current inputs;
 * its historical certificate, whose basis names an input, is not current-shape
 * compatible, so the node is stale. A zero-input node of a removed family keeps an
 * eligible certificate with an empty basis and stays fresh.
 */
const { readCommittedWriterState } = require("../src/generators/incremental_graph/journal_store");
const { readRetainedJournal } = require("./retained_journal_helper");
const { makeJournalAuthor, makeReplicaSource } = require("../src/generators/incremental_graph/journal");
const { parseGraphScheme } = require("../src/generators/incremental_graph/database");
const { makeCurrentInputKeysOfNode } = require("../src/generators/incremental_graph/migration_verification");
const { makeSpecGraph, value } = require("./journal_spec_graph_helpers");
const { projectRetainedJournal } = require("./merge_rules_helpers");

const NODES = [
    { output: "A", inputs: [], computor: async () => value(1), isDeterministic: true, hasSideEffects: false },
    { output: "B", inputs: ["A"], computor: async (i) => value(i[0].value + 1), isDeterministic: true, hasSideEffects: false },
    { output: "Z", inputs: [], computor: async () => value(7), isDeterministic: true, hasSideEffects: false },
];

describe("Journal spec: a present node whose family left the current schema", () => {
    test("projects as present with no current inputs; stale if its proof named inputs", async () => {
        const { db, graph } = await makeSpecGraph(NODES);
        try {
            await graph.pull("B");
            await graph.pull("Z");
            const author = makeJournalAuthor(db.getFingerprint());
            if (author instanceof Error) throw author;
            const committed = await readCommittedWriterState(db.getSchemaStorage().journal, db.getFingerprint());
            const retained = await readRetainedJournal(db.getSchemaStorage().journal, committed);
            if (retained instanceof Error) throw retained;
            // A current schema in which only A remains.
            const onlyA = parseGraphScheme(JSON.stringify({ format: 1, nodes: [{ head: "A", arity: 0, inputTemplates: [] }] }));
            const projection = await projectRetainedJournal({
                source: makeReplicaSource(retained),
                localWriter: author,
                currentInputKeysOfNode: makeCurrentInputKeysOfNode(onlyA),
            });
            if (projection instanceof Error) throw projection;
            const byHead = new Map(projection.occurrences.map((o) => [o.nodeKey.head, o]));
            expect([...byHead.keys()].sort()).toEqual(["A", "B", "Z"]);
            expect(byHead.get("A").fresh).toBe(true);
            expect(byHead.get("B").validInputs.size).toBe(0);
            expect(byHead.get("B").fresh).toBe(false);
            expect(byHead.get("B").payload.value).toBe(2);
            expect(byHead.get("Z").fresh).toBe(true);
        } finally {
            await db.close();
        }
    });
});
