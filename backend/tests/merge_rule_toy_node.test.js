/**
 * The Journal treats a merge node's changes and values as opaque: a node whose
 * merge rule the Journal has never heard of syncs, replays and is retained as the
 * default graph's keyed sets are.
 *
 * The node here is a tally defined only in this test's schema: each change adds a
 * whole number, and the value is the sum of every change it received, each counted
 * once. Two devices each add to it while apart; once one synchronizes from the
 * other, the tally holds both additions, its dependent recomputes from it, the
 * graph equals the replay of its Journal, and the retained replay state agrees
 * with that replay.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const {
    getRootDatabase,
    renderToFilesystem,
    scanFromFilesystem,
} = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, mergeOfNodeDefs } = require("../src/generators/incremental_graph");
const {
    makeJournalAuthor,
    makeReplicaSource,
    projectRetainedJournal,
} = require("../src/generators/incremental_graph/journal");
const { readCommittedWriterState, readRetainedReplayState } = require("../src/generators/incremental_graph/journal_store");
const { readRetainedJournal } = require("./retained_journal_helper");
const { loadRetainedHeadRecords, projectRetainedReplay } = require("../src/generators/incremental_graph/journal_retained");
const { syncJournalReceiverToSource } = require("../src/generators/incremental_graph/journal_publish");
const { makeCurrentInputKeysOfNode, verifyTargetReplica } = require("../src/generators/incremental_graph/migration_verification");
const { makeUnchanged } = require("../src/generators/incremental_graph");
const { fromISOString } = require("../src/datetime");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { tallyRule } = require("./merge_rule_toy_rules");

jest.setTimeout(120000);

/** The test schema: a tally and a node that doubles it. */
const NODE_DEFS = [
    {
        output: "tally",
        inputs: [],
        computor: async (_inputs, oldValue) => (oldValue === undefined ? tallyRule.valueOf(undefined) : makeUnchanged()),
        merge: tallyRule,
        isDeterministic: false,
        hasSideEffects: false,
    },
    {
        output: "doubled",
        inputs: ["tally"],
        computor: async ([tally]) => ({ type: "events_count", count: 2 * tally.count }),
        isDeterministic: true,
        hasSideEffects: false,
    },
];

const MERGE_OF = mergeOfNodeDefs(NODE_DEFS);

/** @param {string} label */
function capabilitiesFor(label) {
    fs.mkdtempSync(path.join(os.tmpdir(), `merge-rule-toy-${label}-`));
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    return capabilities;
}

/**
 * A device whose tally received the given additions, one merge each, with its
 * dependent pulled after each.
 * @param {object} capabilities
 * @param {number[]} additions
 */
async function deviceWith(capabilities, additions) {
    const db = await getRootDatabase(capabilities);
    const graph = await createIncrementalGraph(capabilities, db, NODE_DEFS);
    for (const addition of additions) {
        await graph.merge("tally", addition);
        await graph.pull("doubled");
    }
    return { db, graph };
}

/**
 * Copy `source`'s active replica into `receiver`'s inactive one.
 * @param {object} capabilities
 * @param {object} source
 * @param {object} receiver
 */
async function holdSnapshotOf(capabilities, source, receiver) {
    const workTree = await capabilities.creator.createTemporaryDirectory();
    try {
        const directory = path.join(workTree, "r");
        await renderToFilesystem(capabilities, source, directory, source.currentReplicaName());
        await scanFromFilesystem(capabilities, receiver, directory, receiver.otherReplicaName());
    } finally {
        await capabilities.deleter.deleteDirectory(workTree);
    }
}

/**
 * The value and modification time of every occurrence, by node.
 * @param {{occurrences: ReadonlyArray<{nodeKeyString: string, payload: object, modifiedAt: string, fresh: boolean}>}} projection
 */
function occurrencesOf(projection) {
    return Object.fromEntries(projection.occurrences.map((occurrence) => [
        occurrence.nodeKeyString,
        { payload: occurrence.payload, modifiedAt: occurrence.modifiedAt, fresh: occurrence.fresh },
    ]));
}

describe("a merge node whose rule only the schema knows", () => {
    test("keeps both devices' changes across a synchronization, and replay, graph and retained state agree", async () => {
        const capabilitiesA = capabilitiesFor("a");
        const capabilitiesB = capabilitiesFor("b");
        const a = await deviceWith(capabilitiesA, [2]);
        const b = await deviceWith(capabilitiesB, [3, 4]);
        try {
            expect(await a.graph.pull("tally")).toEqual({ type: "events_count", count: 2 });
            expect(await b.graph.pull("tally")).toEqual({ type: "events_count", count: 7 });

            capabilitiesA.datetime.setDateTime(fromISOString("2024-01-02T00:00:00.000Z"));
            await holdSnapshotOf(capabilitiesA, b.db, a.db);
            const changed = await syncJournalReceiverToSource({
                database: a.db,
                capabilities: capabilitiesA,
                receiver: a.db.currentReplicaName(),
                source: a.db.otherReplicaName(),
                mergeOf: MERGE_OF,
            });
            expect(changed).toBe(true);

            const reopened = await createIncrementalGraph(capabilitiesA, a.db, NODE_DEFS);
            expect(await reopened.pull("tally")).toEqual({ type: "events_count", count: 9 });
            expect(await reopened.pull("doubled")).toEqual({ type: "events_count", count: 18 });

            // The graph equals the replay of its Journal under the schema's rules.
            const localWriter = makeJournalAuthor(a.db.getFingerprint());
            if (localWriter instanceof Error) throw localWriter;
            const storage = a.db.getSchemaStorage();
            await verifyTargetReplica(
                storage, a.db.getActiveIdentifierLookup(), reopened.graphScheme, localWriter, "active", MERGE_OF
            );

            // The retained replay state projects what replay does.
            const currentInputKeysOfNode = makeCurrentInputKeysOfNode(reopened.graphScheme);
            const committed = await readCommittedWriterState(storage.journal, a.db.getFingerprint());
            if (committed instanceof Error) throw committed;
            const records = await readRetainedJournal(storage.journal, committed);
            if (records instanceof Error) throw records;
            const replayed = await projectRetainedJournal({
                source: makeReplicaSource(records), localWriter, currentInputKeysOfNode, mergeOf: MERGE_OF,
            });
            if (replayed instanceof Error) throw replayed;
            const retained = await readRetainedReplayState(storage.journal, {
                localWriter, currentInputKeysOfNode, mergeOf: MERGE_OF,
            });
            if (retained === undefined || retained instanceof Error) throw new Error("no retained state");
            // A cold read keeps head headers only; the payloads come from the journal.
            const loaded = await loadRetainedHeadRecords(retained, makeReplicaSource(records));
            if (loaded !== undefined) throw loaded;
            const projected = projectRetainedReplay(retained);
            if ("error" in projected) throw projected.error;
            expect(occurrencesOf(projected)).toEqual(occurrencesOf(replayed));
            expect(occurrencesOf(replayed)[JSON.stringify({ head: "tally", args: [] })].payload)
                .toEqual({ type: "events_count", count: 9 });
        } finally {
            await a.db.close();
            await b.db.close();
        }
    });

    test("a change the rule refuses is refused by the graph and writes nothing", async () => {
        const capabilities = capabilitiesFor("refused");
        const { db, graph } = await deviceWith(capabilities, [5]);
        try {
            await expect(graph.merge("tally", "five")).rejects.toThrow();
            expect(await graph.pull("tally")).toEqual({ type: "events_count", count: 5 });
        } finally {
            await db.close();
        }
    });
});
