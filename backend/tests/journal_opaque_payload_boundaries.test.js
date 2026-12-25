/**
 * Where an opaque Journal value meets the code that knows what it is.
 *
 * The Journal holds node values as opaque JSON, so a value another device wrote can
 * be any JSON. These tests pin down the places where such a value is handed to code
 * that knows what node values are:
 *
 * - a migration's codec carries values as opaque JSON, so a superseded record no
 *   replay selects does not block a migration, while a value a migration lowers
 *   into the target graph is still checked, with the reason in the error;
 * - a merge rule is handed raw JSON and refuses one that is not a value of its node
 *   cleanly, and the Journal turns that into a `JournalProjectionError`;
 * - bootstrap refuses a pre-Journal replica whose value the graph does not accept
 *   with the unsupported-source error, before it restates or records the value.
 */

const {
    encodeJournalRecord,
    isJournalProjectionError,
    isJournalVersionCompatibilityError,
    makeAuthorityTime,
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeValidateEvent,
    makeValueEvent,
    nodeKeyToCanonicalString,
    restatedValue,
    validateJournalReplica,
} = require("../src/generators/incremental_graph/journal");
const { makeReplicaSource } = require("../src/generators/incremental_graph/journal/oracle");
const { makeHistoryRewriter } = require("../src/generators/incremental_graph/journal_rewrite");
const {
    makeIdentityJournalFormatCodec,
    makeJournalFormatCodec,
} = require("../src/generators/incremental_graph/migration_codec");
const { mergeRequestOf } = require("../src/generators/incremental_graph/journal_reset/pass1_merge");
const { readPreJournalSourceState } = require("../src/generators/incremental_graph/journal_bootstrap_source");
const { runMigration } = require("../src/generators/incremental_graph/migration_runner");
const { createIncrementalGraph } = require("../src/generators/incremental_graph");
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { allEvents, deletedEntries } = require("../src/generators/individual");
const { numberComputedValue } = require("./computed_value_fixture");
const { projectRetainedJournal } = require("./merge_rules_helpers");
const { makeJournalRecordKey } = require("../src/generators/incremental_graph/journal_store");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.mock("../src/generators/incremental_graph/database", () => ({
    ...jest.requireActual("../src/generators/incremental_graph/database"),
    checkpointMigration: jest.fn(),
}));
const { checkpointMigration: mockCheckpointMigration } = require("../src/generators/incremental_graph/database");

jest.setTimeout(120000);

const NOW = "2020-01-01T00:00:00.000Z";
const WRITER_A = "aaaaaaaaa";
const WRITER_B = "bbbbbbbbb";
const COUNT = { head: "count", args: [] };
const ALL_EVENTS = { head: "all_events", args: [] };

/** @param {unknown} value */
function required(value) {
    if (value instanceof Error) {
        throw value;
    }
    return value;
}

/**
 * @param {string} sequence
 * @param {Array<[string, string]>} context
 * @param {object} node
 * @param {unknown} payload
 * @param {number} physical
 */
function valueAt(sequence, context, node, payload, physical) {
    return required(makeValueEvent(
        {
            id: WRITER_A + ":" + sequence,
            context: makeJournalFrontierFromText(context),
            authorityTime: makeAuthorityTime(physical, "0"),
            node,
        },
        "1-" + WRITER_A,
        payload,
        NOW,
        NOW,
        "compute"
    ));
}

/**
 * @param {string} sequence
 * @param {string} valueSequence
 * @param {object} node
 * @param {number} physical
 */
function certificateAt(sequence, valueSequence, node, physical) {
    return required(makeValidateEvent(
        {
            id: WRITER_A + ":" + sequence,
            context: makeJournalFrontierFromText([[WRITER_A, valueSequence]]),
            authorityTime: makeAuthorityTime(physical, "0"),
            node,
        },
        WRITER_A + ":" + valueSequence,
        [],
        "compute"
    ));
}

/** @param {object} node */
function onlyNode(node) {
    return (nodeKeyString) => (nodeKeyString === nodeKeyToCanonicalString(node) ? [] : undefined);
}

function capabilities() {
    const caps = getMockedRootCapabilities();
    stubLogger(caps);
    stubDatetime(caps);
    stubEnvironment(caps);
    return caps;
}

describe("a migration's codec carries values as opaque JSON", () => {
    beforeEach(() => {
        mockCheckpointMigration.mockReset();
        mockCheckpointMigration.mockImplementation(async (_caps, _db, _pre, _post, callback) => await callback());
    });

    test("a superseded record with a malformed value is carried unchanged, and no replay selects it", async () => {
        const bad = valueAt("1", [], COUNT, { type: "events_count", count: "one" }, 1000);
        const good = valueAt("2", [[WRITER_A, "1"]], COUNT, { type: "events_count", count: 2 }, 2000);
        const replica = makeJournalReplica([[WRITER_A, [bad, good, certificateAt("3", "2", COUNT, 2001)]]]);
        expect(validateJournalReplica(replica)).toBeUndefined();

        const projection = required(await projectRetainedJournal({
            source: makeReplicaSource(replica),
            localWriter: makeJournalAuthor(WRITER_B),
            currentInputKeysOfNode: onlyNode(COUNT),
        }));
        expect(projection.occurrences.map((occurrence) => occurrence.payload))
            .toEqual([{ type: "events_count", count: 2 }]);

        const text = encodeJournalRecord(bad);
        const key = String(required(makeJournalRecordKey(bad.id.author, bad.id.sequence)));
        expect(makeHistoryRewriter(makeIdentityJournalFormatCodec()).recordText(text, key)).toBe(text);
        const declared = required(makeJournalFormatCodec({ rewriteComputedValue: (_key, payload) => payload }));
        expect(makeHistoryRewriter(declared).recordText(text, key)).toBe(text);
    });

    test("a value a migration transports into the target graph is still checked, with the reason", async () => {
        const caps = capabilities();
        const defs = [{
            output: "A", inputs: [], computor: async () => numberComputedValue(1),
            isDeterministic: true, hasSideEffects: false,
        }];
        let db;
        try {
            db = await getRootDatabase(caps);
            const graph = await createIncrementalGraph(caps, db, defs);
            await graph.pull("A");
            await db.getSchemaStorage().global.put("version", "1");
            const activeBefore = db.currentReplicaName();
            await db.close();

            const malformed = required(makeJournalFormatCodec({
                rewriteComputedValue: (_key, payload) => ({ ...payload, value: "one" }),
            }));
            db = await getRootDatabase(caps);
            const error = await runMigration(caps, db, defs, async (storage) => {
                for await (const identifier of storage.listMaterializedNodes()) {
                    await storage.keep(identifier);
                }
            }, malformed).then(() => undefined, (thrown) => thrown);
            expect(error).toBeInstanceOf(Error);
            expect(String(error)).toContain("is not a computed value");
            expect(String(error)).toContain("payload.value");
            expect(db.currentReplicaName()).toBe(activeBefore);
        } finally {
            if (db) await db.close();
        }
    });
});

describe("a merge rule is handed raw JSON and refuses what is not a value of its node", () => {
    const allEventsPayloads = [
        null,
        [1],
        "text",
        { events: [] },
        { type: "all_events", events: "abc" },
        { type: "all_events", events: [null] },
        { type: "all_events", events: ["abc"] },
    ];
    const deletedPayloads = [null, [1], { ids: [] }, { type: "deleted_entries", ids: [null] }];

    test.each([
        ...allEventsPayloads.map((payload) => ["all_events", payload, allEvents.merge]),
        ...deletedPayloads.map((payload) => ["deleted_entries", payload, deletedEntries.merge]),
    ])("%s refuses %j with an error naming the node", (name, payload, merge) => {
        let thrown;
        try {
            merge.toward(undefined, payload);
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect(thrown).not.toBeInstanceOf(TypeError);
        expect(String(thrown)).toContain(name);
    });

    test.each(allEventsPayloads.map((payload) => [payload]))(
        "restating %j, as bootstrap and migration do, is a projection error",
        (payload) => {
            expect(() => restatedValue(allEvents.merge, payload, nodeKeyToCanonicalString(ALL_EVENTS)))
                .toThrow(expect.objectContaining({ name: "JournalProjectionError" }));
        }
    );

    test.each(allEventsPayloads.map((payload) => [payload]))(
        "a reset toward a source value %j is a projection error",
        (payload) => {
            const entry = {
                nodeKeyString: nodeKeyToCanonicalString(ALL_EVENTS),
                selection: undefined,
                target: { nodeKey: ALL_EVENTS, payload, modifiedAt: NOW },
            };
            let thrown;
            try {
                mergeRequestOf(entry, undefined, allEvents.merge, true);
            } catch (error) {
                thrown = error;
            }
            expect(isJournalProjectionError(thrown)).toBe(true);
        }
    );

    test.each(allEventsPayloads.map((payload) => [payload]))(
        "a selected ValueEvent of all_events holding %j does not project",
        async (payload) => {
            const replica = makeJournalReplica([[WRITER_A, [
                valueAt("1", [], ALL_EVENTS, payload, 1000),
                certificateAt("2", "1", ALL_EVENTS, 1001),
            ]]]);
            const projection = await projectRetainedJournal({
                source: makeReplicaSource(replica),
                localWriter: makeJournalAuthor(WRITER_A),
                currentInputKeysOfNode: onlyNode(ALL_EVENTS),
            }).then((result) => result, (thrown) => thrown);
            expect(isJournalProjectionError(projection)).toBe(true);
        }
    );
});

describe("bootstrap checks a pre-Journal replica's values", () => {
    test("a legacy value the graph does not accept is an unsupported source", async () => {
        const caps = capabilities();
        const defs = [{
            output: "count", inputs: [], computor: async () => ({ type: "events_count", count: 1 }),
            isDeterministic: true, hasSideEffects: false,
        }];
        const db = await getRootDatabase(caps);
        try {
            const graph = await createIncrementalGraph(caps, db, defs);
            await graph.pull("count");
            const storage = db.getSchemaStorage();
            const operations = [];
            for await (const key of storage.journal.keys()) {
                operations.push(storage.journal.delOp(key));
            }
            const identifier = db.getActiveIdentifierLookup().keyToId.get(nodeKeyToCanonicalString(COUNT));
            expect(identifier).toBeDefined();
            operations.push(storage.values.putOp(identifier, { type: "events_count", count: "one" }));
            await storage.batch(operations);

            const read = await readPreJournalSourceState(storage, defs);
            expect(isJournalVersionCompatibilityError(read)).toBe(true);
            expect(String(read)).toContain("not a node value the graph accepts");
            expect(String(read)).toContain("payload.count must be a number");
        } finally {
            await db.close();
        }
    });
});
