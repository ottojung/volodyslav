/**
 * Journal spec check. `incremental-graph-journal-locking.md` §Journal completeness: an
 * ordinary user operation which reserved node identifiers but staged no Journal intent
 * fails `JournalPublicationError` and commits nothing, because its identifier-map and
 * `last_node_index` writes would be durable with no record that explains them.
 */
const {
    IDENTIFIERS_KEY,
    LAST_NODE_INDEX_KEY,
    serializeNodeKey,
} = require("../src/generators/incremental_graph/database");
const { getOrAllocateNodeIdentifier } = require("../src/generators/incremental_graph/graph_state");
const { isJournalPublicationError } = require("../src/generators/incremental_graph/journal");
const { makeSpecGraph, checkGraphEqualsReplay, value } = require("./journal_spec_graph_helpers");

const NODES = [
    { output: "A", inputs: [], computor: async () => value(1), isDeterministic: true, hasSideEffects: false },
    { output: "B", inputs: ["A"], computor: async (i) => value(i[0].value + 1), isDeterministic: true, hasSideEffects: false },
];

describe("Journal spec: an operation that only reserves identifiers", () => {
    test("is refused and commits nothing", async () => {
        const { db, graph } = await makeSpecGraph(NODES);
        try {
            await graph.pull("A");
            const global = db.getSchemaStorage().global;
            const mapBefore = JSON.stringify(await global.get(IDENTIFIERS_KEY));
            const indexBefore = await global.get(LAST_NODE_INDEX_KEY);

            const error = await graph.storage.withUserOperation(async (operation) => {
                getOrAllocateNodeIdentifier(operation.transaction, db, serializeNodeKey({ head: "B", args: [] }));
            }).catch((e) => e);

            expect(isJournalPublicationError(error)).toBe(true);
            expect(JSON.stringify(await global.get(IDENTIFIERS_KEY))).toBe(mapBefore);
            expect(await global.get(LAST_NODE_INDEX_KEY)).toEqual(indexBefore);

            // The refused reservation is given up, so a real pull still works and the
            // graph still equals replay of its Journal.
            expect((await graph.pull("B")).value).toBe(2);
            await checkGraphEqualsReplay(db, graph);
        } finally {
            await db.close();
        }
    });
});
