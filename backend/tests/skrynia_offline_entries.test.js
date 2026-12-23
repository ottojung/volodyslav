/**
 * Two devices that each add an entry while offline (`docs/specs/skrynia-testing.md`,
 * layer 3, last property).
 *
 * The entry list is one value node: a device that adds an entry sets the whole list
 * (its current list plus the new entry) and recomputes it, as
 * `event_log_storage/transaction.js` does for `all_events`. This test asks what both
 * devices hold after they synchronize.
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isSourceSnapshotIncorporated,
    skryniaSync,
    syncJournalReceiverFromHeld,
} = require("../src/generators/incremental_graph");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld } = require("./skrynia_helpers");

jest.setTimeout(120000);

const OPTIONS = { journalSourceIncorporated: isSourceSnapshotIncorporated, journalSyncFromHeld: syncJournalReceiverFromHeld };

/** @param {{ value: Array<string> }} box */
function nodeDefs(box) {
    return [
        {
            output: "entries", inputs: [],
            computor: async () => ({ type: "entry_description", description: JSON.stringify(box.value) }),
            isDeterministic: false, hasSideEffects: false,
        },
    ];
}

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
    return { capabilities, box: { value: /** @type {Array<string>} */ ([]) } };
}

/**
 * @param {*} host
 * @returns {Promise<Array<string>>}
 */
async function entriesOf(host) {
    const db = await getRootDatabase(host.capabilities);
    try {
        const graph = await createIncrementalGraph(host.capabilities, db, nodeDefs(host.box));
        const value = await graph.pull("entries", []);
        return JSON.parse(String(value?.description));
    } finally {
        await db.close();
    }
}

/**
 * Add an entry the way the entry transaction does: the current list plus the new one.
 * @param {*} host
 * @param {string} entry
 */
async function addEntry(host, entry) {
    const current = await entriesOf(host);
    const db = await getRootDatabase(host.capabilities);
    try {
        const graph = await createIncrementalGraph(host.capabilities, db, nodeDefs(host.box));
        await graph.invalidate("entries", []);
        host.box.value = [...current, entry];
        await graph.pull("entries", []);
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
    test("both devices end with the same list after they synchronize", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        const b = await makeHost(world, "b");
        await entriesOf(b);
        await addEntry(a, "first");
        await sync(a);
        await sync(b);
        await sync(a);
        expect(await entriesOf(b)).toEqual(["first"]);

        // Both go offline and each adds one entry.
        await addEntry(a, "from a");
        await addEntry(b, "from b");

        // Each device keeps using its graph between synchronizations, as the app does.
        /** @type {Array<[Array<string>, Array<string>]>} */
        const seen = [];
        for (let round = 0; round < 4; round += 1) {
            await sync(a);
            const onA = await entriesOf(a);
            await sync(b);
            const onB = await entriesOf(b);
            seen.push([onA, onB]);
        }
        const [onA, onB] = seen[seen.length - 1] ?? [[], []];
        expect({ seen, onA }).toEqual({ seen, onA: onB });
        expect(onA[0]).toBe("first");
    });

    // The entry list is one value, so concurrent additions are concurrent writes of
    // that value, and the Journal keeps one of them (`incremental-graph-journal-replay.md`,
    // semantic value head). The other device's entry is no longer in the list. This is
    // the same with Git; it is recorded here as a known failure until the entry list
    // keeps concurrent additions.
    test.failing("both entries are in the list after they synchronize", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        const b = await makeHost(world, "b");
        await entriesOf(b);
        await addEntry(a, "first");
        await sync(a);
        await sync(b);
        await sync(a);

        await addEntry(a, "from a");
        await addEntry(b, "from b");

        for (let round = 0; round < 2; round += 1) {
            await sync(a);
            await sync(b);
        }
        expect((await entriesOf(a)).sort()).toEqual(["first", "from a", "from b"]);
    });
});
