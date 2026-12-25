/**
 * Two devices that each add an entry while offline (`docs/specs/skrynia-testing.md`,
 * layer 3, last property).
 *
 * Entries reach the real `all_events` node as merges, as the entry transaction
 * merges them (`IncrementalGraph.merge`), and the node's merge rule keeps every
 * entry id. Both devices synchronize through the Skrynia transport and must end
 * with both entries.
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isSourceSnapshotIncorporated,
    mergeOfNodeDefs,
    skryniaSync,
    syncJournalReceiverFromHeld,
} = require("../src/generators/incremental_graph");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld } = require("./skrynia_helpers");
const { allEventsNodeDef, mergeEvents } = require("./all_events_test_helpers");

jest.setTimeout(120000);

const NODE_DEFS = [allEventsNodeDef()];
const MERGE_OF = mergeOfNodeDefs(NODE_DEFS);
const OPTIONS = {
    journalSourceIncorporated: isSourceSnapshotIncorporated,
    journalSyncFromHeld: (request) => syncJournalReceiverFromHeld({ ...request, mergeOf: MERGE_OF }),
};
const CREATOR = { name: "tester", uuid: "0f6c1a1e-0000-4000-8000-000000000000", version: "1.0.0" };

/**
 * @param {*} world
 * @param {string} name
 */
async function makeHost(world, name) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    await joinHost(capabilities, world, name);
    return { capabilities };
}

/**
 * The originals of the entries `host` holds, sorted.
 * @param {*} host
 * @returns {Promise<Array<string>>}
 */
async function entriesOf(host) {
    const db = await getRootDatabase(host.capabilities);
    try {
        const graph = await createIncrementalGraph(host.capabilities, db, NODE_DEFS);
        const value = await graph.pull("all_events", []);
        return (value?.events ?? []).map((event) => String(event.original)).sort();
    } finally {
        await db.close();
    }
}

/**
 * Add an entry the way the entry transaction does: as a merge into `all_events`.
 * @param {*} host
 * @param {string} id
 * @param {string} text
 */
async function addEntry(host, id, text) {
    const db = await getRootDatabase(host.capabilities);
    try {
        const graph = await createIncrementalGraph(host.capabilities, db, NODE_DEFS);
        await mergeEvents(graph, [{
            id: eventId.fromString(id), date: fromISOString("2026-12-25T09:00:00.000Z"),
            original: text, input: text, creator: CREATOR,
        }]);
    } finally {
        await db.close();
    }
}

/** @param {*} host */
async function sync(host) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(host.capabilities, OPTIONS);
}

describe("entries added on two devices while offline", () => {
    test("both entries are in the list on both devices after they synchronize", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        const b = await makeHost(world, "b");
        await entriesOf(b);
        await addEntry(a, "aaaaaaaaa:1", "first");
        await sync(a);
        await sync(b);
        await sync(a);
        expect(await entriesOf(b)).toEqual(["first"]);

        // Both go offline and each adds one entry.
        await addEntry(a, "aaaaaaaaa:2", "from a");
        await addEntry(b, "bbbbbbbbb:1", "from b");

        // Each device keeps using its graph between synchronizations, as the app does.
        for (let round = 0; round < 3; round += 1) {
            await sync(a);
            await entriesOf(a);
            await sync(b);
            await entriesOf(b);
        }
        expect(await entriesOf(a)).toEqual(["first", "from a", "from b"]);
        expect(await entriesOf(b)).toEqual(["first", "from a", "from b"]);
    });
});
