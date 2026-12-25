/**
 * Issue #1727: a reset whose later pass authors no records must still leave a
 * committed writer state that later reads accept.
 *
 * `resetToSource` threads each pass's writer state into the next. When an
 * earlier pass authored records and a later pass authored none, the empty pass
 * used to pair the advanced writer head with the observed frontier alone, which
 * omits it, and `readCommittedWriterState` refused every later read of the
 * receiver. Each case builds two databases, pulls different nodes on each,
 * resets one to a held snapshot of the other through the production entry
 * point, and reads the receiver's committed writer state back.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { getRootDatabase, renderToFilesystem, scanFromFilesystem } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph } = require("../src/generators/incremental_graph");
const { readCommittedWriterState } = require("../src/generators/incremental_graph/journal_store");
const allEventsModule = require("../src/generators/individual/all_events/wrapper");
const { mergeEvents } = require("./all_events_test_helpers");
const { metaEventsComputor } = require("./meta_events_test_computor");
const eventContextComputor = require("../src/generators/individual/event_context/wrapper").computor;
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { resetJournalReceiverToSnapshot } = require("./merge_rules_helpers");

jest.setTimeout(120000);

const CREATOR = {
    name: "tester",
    uuid: "0f6c1a1e-0000-4000-8000-000000000000",
    version: "1.0.0",
    hostname: "host.example",
};

/**
 * @param {object} capabilities
 * @param {object} database
 * @param {string[]} events
 */
async function graphOf(capabilities, database, events) {
    const entries = events.map((original, index) => ({
        id: eventId.fromString("aaaaaaaa" + String.fromCharCode(97 + index) + ":1"),
        date: fromISOString("2020-01-01T09:00:00.000Z"),
        original,
        input: original,
        creator: CREATOR,
    }));
    const graph = await createIncrementalGraph(capabilities, database, [
        { output: "all_events", inputs: [], computor: allEventsModule.computor, merge: require("../src/generators/individual").allEvents.merge, isDeterministic: false, hasSideEffects: false },
        { output: "meta_events", inputs: ["all_events"], computor: metaEventsComputor, isDeterministic: true, hasSideEffects: false },
        { output: "event_context", inputs: ["meta_events"], computor: eventContextComputor, isDeterministic: true, hasSideEffects: false },
    ]);
    await mergeEvents(graph, entries);
    return graph;
}

function makeCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    return capabilities;
}

/**
 * @template T
 * @param {object} capabilities
 * @param {(database: any) => Promise<T>} body
 * @returns {Promise<T>}
 */
async function withDatabase(capabilities, body) {
    const database = await getRootDatabase(capabilities);
    try {
        return await body(database);
    } finally {
        await database.close();
    }
}

/**
 * Reset `receiver` to a held snapshot of `source`'s active replica.
 * @param {object} receiver
 * @param {object} source
 */
async function resetReceiverTo(receiver, source) {
    const held = fs.mkdtempSync(path.join(os.tmpdir(), "journal-reset-empty-pass-"));
    try {
        const snapshot = path.join(held, "snapshot");
        await withDatabase(source, (database) =>
            renderToFilesystem(source, database, snapshot, database.currentReplicaName())
        );
        await withDatabase(receiver, async (database) => {
            await scanFromFilesystem(receiver, database, snapshot, database.otherReplicaName());
            await resetJournalReceiverToSnapshot({
                database,
                capabilities: receiver,
                receiver: database.currentReplicaName(),
                source: database.otherReplicaName(),
            });
        });
    } finally {
        fs.rmSync(held, { recursive: true, force: true });
    }
}

/**
 * The receiver's committed writer state as a later open reads it.
 * @param {object} capabilities
 * @returns {Promise<string>}
 */
async function readBack(capabilities) {
    return await withDatabase(capabilities, async (database) => {
        const state = await readCommittedWriterState(
            database.getSchemaStorage().journal,
            database.getFingerprint(),
            false
        );
        return state instanceof Error ? state.message : "readable";
    });
}

describe("reset leaves a readable committed writer state", () => {
    test.each([
        ["receiver pulled meta_events only, source pulled event_context", "meta_events", "event_context"],
        ["both pulled event_context", "event_context", "event_context"],
        ["receiver pulled event_context, source pulled meta_events only", "event_context", "meta_events"],
    ])("%s", async (_label, receiverPull, sourcePull) => {
        const receiver = makeCapabilities();
        const source = makeCapabilities();
        await withDatabase(receiver, async (database) => {
            const graph = await graphOf(receiver, database, ["a1"]);
            await graph.pull(receiverPull);
        });
        await withDatabase(source, async (database) => {
            const graph = await graphOf(source, database, ["b1", "b2"]);
            await graph.pull(sourcePull);
        });

        await resetReceiverTo(receiver, source);

        expect(await readBack(receiver)).toBe("readable");
    });
});
