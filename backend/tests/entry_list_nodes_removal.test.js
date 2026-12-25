/**
 * Upgrading a database of a Journal release which still had the nodes that stored the
 * entry list (`retired_list_nodes.js`): the migration deletes them, whether the
 * database is on the device or comes back from its Git branch, and the list the user
 * sees stays the same.
 */
const fs = require("fs");

const { createDefaultGraphDefinition } = require("../src/generators/interface/default_graph");
const { createIncrementalGraph, getRootDatabase, runMigrationUnsafe } = require("../src/generators/incremental_graph");
const { serialize } = require("../src/event");
const individual = require("../src/generators/individual");
const { getEntries } = require("../src/entry");
const { makeEvent } = require("./sorted_events_test_helpers");
const { RETIRED_LIST_HEADS, retiredListNodeDefs } = require("./retired_list_nodes");
const {
    addEntry, liveDatabase, makeRemote, preJournalDevice, publishLiveDatabase, runRelease, start, stop, sync,
} = require("./pre_journal_upgrade_helpers");

jest.setTimeout(120000);

const ENTRIES = [
    makeEvent("b", "2024-01-02T00:00:00.000Z"),
    makeEvent("a", "2024-01-01T00:00:00.000Z"),
    makeEvent("gone", "2024-01-03T00:00:00.000Z"),
    makeEvent("c", "2024-01-02T00:00:00.000Z"),
];

/** A stopped device whose database a release with the list nodes wrote. */
async function deviceWithListNodes() {
    const remote = await makeRemote();
    const device = await preJournalDevice("phone", remote);
    fs.rmSync(liveDatabase(device), { recursive: true });
    const database = await getRootDatabase(device);
    const nodeDefs = [
        ...createDefaultGraphDefinition(
            device, individual.config.makeBox(), individual.diarySummary.makeBox(), individual.ontology.makeBox()
        ),
        ...retiredListNodeDefs(),
    ];
    await runMigrationUnsafe(device, database, nodeDefs, async () => {});
    const graph = await createIncrementalGraph(device, database, nodeDefs);
    await graph.merge("all_events", { put: ENTRIES.map((entry) => serialize(device, entry)), remove: [] });
    await graph.merge("deleted_entries", { put: ["gone"], remove: [] });
    await graph.pull("last_entries", [100]);
    await graph.pull("first_entries", [100]);
    await graph.pull("event", ["a"]);
    const heads = (await graph.listMaterializedNodes()).map(([/** @type {string} */ head]) => head);
    expect(heads).toEqual(expect.arrayContaining(RETIRED_LIST_HEADS));
    await database.close();
    return device;
}

/**
 * What the upgraded device has and shows, before and after one more entry.
 * @param {*} device
 */
async function stateOf(device) {
    const heads = (await device.interface.listMaterializedNodes()).map(([/** @type {string} */ head]) => head);
    const shown = await getEntries(device, { page: 1, limit: 10 });
    await addEntry(device, "added after the upgrade");
    await sync(device);
    const later = await getEntries(device, { page: 1, limit: 10, order: "dateAscending" });
    return {
        listNodes: heads.filter((/** @type {string} */ head) => RETIRED_LIST_HEADS.includes(head)),
        hasOtherNodes: heads.includes("event"),
        shown: shown.results.map((entry) => entry.input),
        later: later.results.map((entry) => entry.input),
    };
}

const UPGRADED = {
    listNodes: [],
    hasOtherNodes: true,
    shown: ["Event c", "Event b", "Event a"],
    later: ["Event a", "Event b", "Event c", "added after the upgrade"],
};

describe("a database which holds the entry list in nodes", () => {
    test("loses them at the next upgrade and shows the same list", async () => {
        const device = await deviceWithListNodes();
        runRelease(device, "v0.1.0-9999-gnext");
        await start(device);
        expect(await stateOf(device)).toEqual(UPGRADED);
        await stop(device);
        await start(device);
        await stop(device);
    });

    test("is restored from its Git branch by a release without them", async () => {
        const device = await deviceWithListNodes();
        await publishLiveDatabase(device);
        fs.rmSync(liveDatabase(device), { recursive: true });
        runRelease(device, "v0.1.0-9999-gnext");
        await start(device);
        expect(await stateOf(device)).toEqual(UPGRADED);
        await stop(device);
    });
});
