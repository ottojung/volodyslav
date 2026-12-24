/**
 * Upgrading two devices from the release before merge records existed.
 *
 * That release wrote `all_events` as one whole value per change, so two devices which
 * added entries while offline from each other held two different whole lists, and
 * synchronization kept only the list with the greater authority. The migration keeps
 * `all_events` and authors one merge record per device that puts every entry the
 * device holds, so once both devices have upgraded, their first synchronization meets
 * the two merge records and both devices' entries survive.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const { makeInterface } = require("../src/generators/interface");
const { createDefaultGraphDefinition } = require("../src/generators/interface/default_graph");
const { getRootDatabase, createIncrementalGraph } = require("../src/generators/incremental_graph");
const {
    synchronizeNoLock,
} = require("../src/generators/incremental_graph/database");
const {
    isSourceSnapshotIncorporated,
} = require("../src/generators/incremental_graph");
const { serialize } = require("../src/event");
const individual = require("../src/generators/individual");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { ensureLiveDatabaseDirectory, stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { syncJournalReceiverFromHeld, syncJournalReceiverToSource } = require("./merge_rules_helpers");

jest.setTimeout(180000);

const PREVIOUS_VERSION = "0.0.0-previous";

const SYNC_OPTIONS = () => ({
    journalSync: syncJournalReceiverToSource,
    journalSourceIncorporated: isSourceSnapshotIncorporated,
    journalSyncFromHeld: syncJournalReceiverFromHeld,
});

/**
 * @param {string} id
 * @param {string} date
 * @returns {object}
 */
function makeEvent(id, date) {
    return {
        id: eventId.fromString(id),
        date: fromISOString(date),
        original: "text " + id,
        input: "text " + id,
        creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
    };
}

/**
 * Push an empty commit as `branch` to `remote`, creating the bare remote first when
 * `remote` is null.
 * @param {string | null} existingRemote
 * @param {string} branch
 * @returns {Promise<string>}
 */
async function pushEmptyBranch(existingRemote, branch) {
    const capabilities = getMockedRootCapabilities();
    const remote = existingRemote ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "merge-upgrade-remote-")), "remote.git");
    const workTree = fs.mkdtempSync(path.join(os.tmpdir(), "merge-upgrade-seed-"));
    const git = (/** @type {string[]} */ ...args) =>
        capabilities.git.call("-C", workTree, "-c", "user.name=v", "-c", "user.email=v", ...args);
    try {
        if (existingRemote === null) {
            await capabilities.git.call("init", "--bare", "--quiet", "--", remote);
        }
        await capabilities.git.call("init", "--quiet", "--initial-branch", branch, "--", workTree);
        await git("commit", "--quiet", "--allow-empty", "-m", "seed");
        await git("remote", "add", "origin", "--", remote);
        await git("push", "--quiet", "origin", branch);
    } finally {
        fs.rmSync(workTree, { recursive: true, force: true });
    }
    return remote;
}

/**
 * @param {string} hostname
 * @param {string} remote
 * @returns {Promise<{capabilities: *, entries: Array<object>}>}
 */
async function makeDevice(hostname, remote) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.environment.hostname = () => hostname;
    capabilities.environment.generatorsRepository = () => remote;
    ensureLiveDatabaseDirectory(capabilities);
    return { capabilities, entries: [] };
}

/**
 * The previous release's graph: `all_events` and `deleted_entries` are written as
 * whole values, as that release wrote them, rather than as the fold of merge records.
 * @param {{capabilities: *, entries: Array<object>, deleted?: Array<string>}} device
 * @returns {Array<import("../src/generators/incremental_graph/types").NodeDef>}
 */
function previousReleaseGraph(device) {
    const { capabilities } = device;
    return createDefaultGraphDefinition(
        capabilities,
        individual.config.makeBox(),
        individual.diarySummary.makeBox(),
        individual.ontology.makeBox()
    ).map((nodeDef) => {
        if (nodeDef.output === "all_events") {
            return {
                ...nodeDef,
                computor: async () => ({
                    type: "all_events",
                    events: device.entries.map((entry) => serialize(capabilities, entry)),
                }),
            };
        }
        if (nodeDef.output === "deleted_entries") {
            return {
                ...nodeDef,
                computor: async () => ({ type: "deleted_entries", ids: [...(device.deleted ?? [])].sort() }),
            };
        }
        return nodeDef;
    });
}

/**
 * Run `fn` against the device's database under the previous release's graph.
 * @param {{capabilities: *, entries: Array<object>}} device
 * @param {(graph: *) => Promise<void>} fn
 */
async function withPreviousRelease(device, fn) {
    const db = await getRootDatabase(device.capabilities);
    try {
        await fn(await createIncrementalGraph(device.capabilities, db, previousReleaseGraph(device)));
    } finally {
        await db.close();
    }
}

/**
 * Add one entry as the previous release did: replace the whole list.
 * @param {{capabilities: *, entries: Array<object>}} device
 * @param {object} entry
 */
async function addEntryAsPreviousRelease(device, entry) {
    device.capabilities.datetime.advanceByDuration(fromMinutes(1));
    device.entries = [...device.entries, entry];
    await withPreviousRelease(device, async (graph) => {
        await graph.invalidate("all_events");
        await graph.pull("all_events");
        await graph.pull("events_count");
    });
}

/**
 * Set the deleted entry ids as the previous release did: replace the whole list.
 * @param {{capabilities: *, entries: Array<object>, deleted?: Array<string>}} device
 * @param {Array<string>} ids
 */
async function setDeletedAsPreviousRelease(device, ids) {
    device.capabilities.datetime.advanceByDuration(fromMinutes(1));
    device.deleted = ids;
    await withPreviousRelease(device, async (graph) => {
        await graph.invalidate("deleted_entries");
        await graph.pull("deleted_entries");
        await graph.pull("events_count");
    });
}

/**
 * Two rounds of synchronization of both devices through the shared remote.
 * @param {{capabilities: *}} a
 * @param {{capabilities: *}} b
 */
async function syncBoth(a, b) {
    for (let round = 0; round < 2; round += 1) {
        a.capabilities.datetime.advanceByDuration(fromMinutes(1));
        await a.capabilities.interface.synchronizeDatabase();
        b.capabilities.datetime.advanceByDuration(fromMinutes(1));
        await b.capabilities.interface.synchronizeDatabase();
    }
}

/**
 * The text of each entry of the device, by id.
 * @param {{capabilities: *}} device
 * @returns {Promise<Record<string, string>>}
 */
async function textsOf(device) {
    const events = await device.capabilities.interface.getAllEvents();
    return Object.fromEntries(events.map((/** @type {*} */ event) => [eventId.toString(event.id), event.original]));
}

/**
 * Synchronize as the previous release did. A device's branch is created on its first
 * synchronization, which then pushes its snapshot to it.
 * @param {{capabilities: *, pushed?: boolean}} device
 */
async function syncAsPreviousRelease(device) {
    if (device.pushed !== true) {
        await pushEmptyBranch(device.capabilities.environment.generatorsRepository(), device.capabilities.environment.hostname() + "-main");
        device.pushed = true;
    }
    device.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await synchronizeNoLock(device.capabilities, SYNC_OPTIONS());
}

/**
 * Mark the device's database as written by the previous release, and open it with the
 * current one, which migrates it.
 * @param {{capabilities: *}} device
 */
async function upgrade(device) {
    const db = await getRootDatabase(device.capabilities);
    await db.getSchemaStorage().global.put("version", PREVIOUS_VERSION);
    await db.close();
    device.capabilities.interface = makeInterface(() => device.capabilities);
    await device.capabilities.interface.ensureInitialized();
}

/**
 * @param {{capabilities: *}} device
 * @returns {Promise<Array<string>>}
 */
async function entriesOf(device) {
    const events = await device.capabilities.interface.getAllEvents();
    return events.map((/** @type {*} */ event) => eventId.toString(event.id)).sort();
}

describe("upgrading two devices to merge records", () => {
    test("both devices' pre-upgrade entries survive their first synchronization after both upgrade", async () => {
        const remote = await pushEmptyBranch(null, "main");
        const a = await makeDevice("host-a", remote);
        const b = await makeDevice("host-b", remote);

        // A shared history under the previous release.
        await addEntryAsPreviousRelease(a, makeEvent("first", "2024-01-01T00:00:00.000Z"));
        await syncAsPreviousRelease(a);
        await withPreviousRelease(b, async () => {});
        await syncAsPreviousRelease(b);
        b.entries = [...a.entries];

        // Offline from each other, each device adds one entry by rewriting the list.
        await addEntryAsPreviousRelease(a, makeEvent("from-a", "2024-01-02T00:00:00.000Z"));
        await addEntryAsPreviousRelease(b, makeEvent("from-b", "2024-01-03T00:00:00.000Z"));

        // Both upgrade before they meet again; each keeps the list it holds.
        await upgrade(a);
        await upgrade(b);
        expect(await entriesOf(a)).toEqual(["first", "from-a"]);
        expect(await entriesOf(b)).toEqual(["first", "from-b"]);

        for (let round = 0; round < 2; round += 1) {
            a.capabilities.datetime.advanceByDuration(fromMinutes(1));
            await a.capabilities.interface.synchronizeDatabase();
            b.capabilities.datetime.advanceByDuration(fromMinutes(1));
            await b.capabilities.interface.synchronizeDatabase();
        }
        expect(await entriesOf(a)).toEqual(["first", "from-a", "from-b"]);
        expect(await entriesOf(b)).toEqual(["first", "from-a", "from-b"]);
        await expect(a.capabilities.interface.getEventsCount()).resolves.toBe(3);
        await expect(b.capabilities.interface.getEventsCount()).resolves.toBe(3);

        await a.capabilities.interface._database.close();
        await b.capabilities.interface._database.close();
    });

    test("an edit and a restore made after one device upgrades survive the other device's later upgrade", async () => {
        const remote = await pushEmptyBranch(null, "main");
        const a = await makeDevice("host-a", remote);
        const b = await makeDevice("host-b", remote);

        // A shared history under the previous release: two entries, the second deleted.
        await addEntryAsPreviousRelease(a, makeEvent("first", "2024-01-01T00:00:00.000Z"));
        await addEntryAsPreviousRelease(a, makeEvent("second", "2024-01-02T00:00:00.000Z"));
        await setDeletedAsPreviousRelease(a, ["second"]);
        await syncAsPreviousRelease(a);
        await withPreviousRelease(b, async () => {});
        await syncAsPreviousRelease(b);
        b.entries = [...a.entries];
        b.deleted = ["second"];

        // A upgrades first, then edits "first" and restores "second".
        await upgrade(a);
        a.capabilities.datetime.advanceByDuration(fromMinutes(5));
        const edited = { ...makeEvent("first", "2024-01-01T00:00:00.000Z"), original: "EDITED", input: "EDITED" };
        await a.capabilities.interface.mergeEntries([edited]);
        await a.capabilities.interface.changeDeletedEntryIds([], ["second"]);

        // B upgrades an hour later, so its migration records carry the greater authority.
        b.capabilities.datetime.advanceByDuration(fromMinutes(60));
        await upgrade(b);

        await syncBoth(a, b);
        for (const device of [a, b]) {
            expect((await textsOf(device))["first"]).toBe("EDITED");
            await expect(device.capabilities.interface.getDeletedEntryIds()).resolves.toEqual([]);
            await expect(device.capabilities.interface.getEventsCount()).resolves.toBe(2);
        }

        await a.capabilities.interface._database.close();
        await b.capabilities.interface._database.close();
    });

    test("a delete and an addition made after one device upgrades survive the other device's later upgrade", async () => {
        const remote = await pushEmptyBranch(null, "main");
        const a = await makeDevice("host-a", remote);
        const b = await makeDevice("host-b", remote);

        await addEntryAsPreviousRelease(a, makeEvent("first", "2024-01-01T00:00:00.000Z"));
        await addEntryAsPreviousRelease(a, makeEvent("second", "2024-01-02T00:00:00.000Z"));
        await syncAsPreviousRelease(a);
        await withPreviousRelease(b, async () => {});
        await syncAsPreviousRelease(b);
        b.entries = [...a.entries];
        // B, still on the previous release, adds an entry and deletes "first" offline.
        await addEntryAsPreviousRelease(b, makeEvent("from-b", "2024-01-03T00:00:00.000Z"));
        await setDeletedAsPreviousRelease(b, ["first"]);

        // A upgrades first, deletes "second" and adds "from-a".
        await upgrade(a);
        a.capabilities.datetime.advanceByDuration(fromMinutes(5));
        await a.capabilities.interface.changeDeletedEntryIds(["second"], []);
        await a.capabilities.interface.mergeEntries([makeEvent("from-a", "2024-01-04T00:00:00.000Z")]);

        // B upgrades later; its migration restates its own entries and deleted ids.
        b.capabilities.datetime.advanceByDuration(fromMinutes(60));
        await upgrade(b);

        await syncBoth(a, b);
        for (const device of [a, b]) {
            expect(await entriesOf(device)).toEqual(["first", "from-a", "from-b", "second"]);
            await expect(device.capabilities.interface.getDeletedEntryIds()).resolves.toEqual(["first", "second"]);
            await expect(device.capabilities.interface.getEventsCount()).resolves.toBe(2);
        }

        // A restores "first" after the synchronization: an ordinary record above B's
        // restatement, which every device then follows.
        a.capabilities.datetime.advanceByDuration(fromMinutes(1));
        await a.capabilities.interface.changeDeletedEntryIds([], ["first"]);
        await syncBoth(a, b);
        for (const device of [a, b]) {
            await expect(device.capabilities.interface.getDeletedEntryIds()).resolves.toEqual(["second"]);
        }

        await a.capabilities.interface._database.close();
        await b.capabilities.interface._database.close();
    });

    test("a previous-release list holding one id twice upgrades, keeping the later entry", async () => {
        const remote = await pushEmptyBranch(null, "main");
        const a = await makeDevice("host-a", remote);
        // The previous release appended an entry whose id was already in the list.
        await addEntryAsPreviousRelease(a, makeEvent("first", "2024-01-01T00:00:00.000Z"));
        await addEntryAsPreviousRelease(a, { ...makeEvent("first", "2024-01-01T00:00:00.000Z"), original: "dup", input: "dup" });
        await addEntryAsPreviousRelease(a, makeEvent("second", "2024-01-02T00:00:00.000Z"));
        a.deleted = ["second", "second"];
        await setDeletedAsPreviousRelease(a, ["second", "second"]);

        await upgrade(a);
        await expect(textsOf(a)).resolves.toEqual({ first: "dup", second: "text second" });
        await expect(entriesOf(a)).resolves.toEqual(["first", "second"]);
        await expect(a.capabilities.interface.getDeletedEntryIds()).resolves.toEqual(["second"]);
        await expect(a.capabilities.interface.getEventsCount()).resolves.toBe(1);

        a.capabilities.datetime.advanceByDuration(fromMinutes(1));
        await a.capabilities.interface.mergeEntries([makeEvent("third", "2024-01-03T00:00:00.000Z")]);
        await a.capabilities.interface._database.close();

        // Reopening replays the Journal, which agrees with the graph.
        a.capabilities.interface = makeInterface(() => a.capabilities);
        await a.capabilities.interface.ensureInitialized();
        await expect(textsOf(a)).resolves.toEqual({ first: "dup", second: "text second", third: "text third" });
        await a.capabilities.interface._database.close();
    });

    test("meta_events records no edit for an unchanged entry after another device's entry arrives", async () => {
        const remote = await pushEmptyBranch(null, "main");
        const a = await makeDevice("host-a", remote);
        const b = await makeDevice("host-b", remote);
        for (const device of [a, b]) {
            device.capabilities.interface = makeInterface(() => device.capabilities);
            await device.capabilities.interface.ensureInitialized();
        }
        await a.capabilities.interface.mergeEntries([makeEvent("first", "2024-01-01T00:00:00.000Z")]);
        await a.capabilities.interface.pullGraphNode("meta_events");
        await pushEmptyBranch(remote, "host-a-main");
        a.capabilities.datetime.advanceByDuration(fromMinutes(1));
        await a.capabilities.interface.synchronizeDatabase();
        await pushEmptyBranch(remote, "host-b-main");
        b.capabilities.datetime.advanceByDuration(fromMinutes(1));
        await b.capabilities.interface.synchronizeDatabase();

        b.capabilities.datetime.advanceByDuration(fromMinutes(10));
        await b.capabilities.interface.mergeEntries([makeEvent("other", "2023-06-01T00:00:00.000Z")]);
        await syncBoth(a, b);

        const meta = await a.capabilities.interface.pullGraphNode("meta_events");
        expect(meta.meta_events.map((/** @type {*} */ metaEvent) => metaEvent.action + ":" + metaEvent.event.id.identifier))
            .toEqual(["add:first", "add:other"]);

        await a.capabilities.interface._database.close();
        await b.capabilities.interface._database.close();
    });

    test("a reordered all_events recomputes its readers without re-running an AI computor whose input is unchanged", async () => {
        const remote = await pushEmptyBranch(null, "main");
        const device = await makeDevice("host-a", remote);
        const { capabilities } = device;
        capabilities.aiCalories.estimateCalories = jest.fn().mockResolvedValue(321);
        // `calories(e)` reads the ontology through the interface.
        capabilities.interface = { getOntologyDuringPull: async () => null };

        // The previous release stored entries in the order they were added, which
        // here is not date order.
        device.entries = [
            makeEvent("newer", "2024-02-01T00:00:00.000Z"),
            makeEvent("older", "2024-01-01T00:00:00.000Z"),
        ];
        await withPreviousRelease(device, async (graph) => {
            await graph.pull("all_events");
            await graph.pull("sorted_events_descending");
            await graph.pull("calories", ["older"]);
        });
        expect(capabilities.aiCalories.estimateCalories).toHaveBeenCalledTimes(1);

        await upgrade(device);
        const upgraded = capabilities.interface;
        const allEvents = await upgraded.pullGraphNode("all_events");
        expect(allEvents.events.map((/** @type {*} */ event) => event.id)).toEqual(["older", "newer"]);
        // The direct readers were invalidated by the migration, not kept as valid
        // against a list whose order they did not see.
        await expect(upgraded._incrementalGraph.getFreshness("sorted_events_descending"))
            .resolves.toBe("potentially-outdated");
        await expect(upgraded._incrementalGraph.getFreshness("basic_context", ["older"]))
            .resolves.toBe("potentially-outdated");

        const calories = await upgraded.pullGraphNode("calories", ["older"]);
        expect(calories.value).toBe(321);
        // `basic_context(older)` recomputed to the value it had, so `calories(older)`
        // was revalidated rather than estimated again.
        expect(capabilities.aiCalories.estimateCalories).toHaveBeenCalledTimes(1);
        await expect(upgraded._incrementalGraph.getFreshness("calories", ["older"])).resolves.toBe("up-to-date");

        await upgraded._database.close();
    });

    test("an AI computor whose several context entries only change order at the upgrade is not re-run", async () => {
        const remote = await pushEmptyBranch(null, "main");
        const device = await makeDevice("host-a", remote);
        const { capabilities } = device;
        capabilities.aiCalories.estimateCalories = jest.fn().mockResolvedValue(321);
        capabilities.interface = { getOntologyDuringPull: async () => null };
        const withText = (/** @type {string} */ id, /** @type {string} */ date, /** @type {string} */ text) =>
            ({ ...makeEvent(id, date), original: text, input: text });
        // Two context entries sharing a hashtag with the food entry, stored out of date order.
        device.entries = [
            withText("ctxb", "2024-02-01T00:00:00.000Z", "text second note #pasta"),
            withText("ctxa", "2024-01-01T00:00:00.000Z", "text first note #pasta"),
            withText("food", "2024-03-01T00:00:00.000Z", "food spaghetti #pasta"),
        ];
        await withPreviousRelease(device, async (graph) => {
            await graph.pull("all_events");
            const context = await graph.pull("basic_context", ["food"]);
            expect(context.events.map((/** @type {*} */ event) => event.id)).toEqual(["ctxb", "ctxa", "food"]);
            await graph.pull("calories", ["food"]);
        });
        expect(capabilities.aiCalories.estimateCalories).toHaveBeenCalledTimes(1);

        await upgrade(device);
        const upgraded = capabilities.interface;
        await upgraded.pullGraphNode("calories", ["food"]);
        expect(capabilities.aiCalories.estimateCalories).toHaveBeenCalledTimes(1);
        await expect(upgraded._incrementalGraph.getFreshness("calories", ["food"])).resolves.toBe("up-to-date");
        await upgraded._database.close();
    });
});
