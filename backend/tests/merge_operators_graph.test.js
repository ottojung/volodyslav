/**
 * Merge nodes through the graph and through synchronization.
 *
 * - The graph's merge operation keeps the persisted graph equal to the projection
 *   of its Journal (the emission law), writes nothing for a change with no effect,
 *   and makes a dependent recompute instead of revalidating it as unchanged.
 * - Two devices, each offline, edit the same entry, or one deletes an entry while
 *   the other restores it: after they synchronize both hold the same result, the
 *   change with the greater authority winning, and their sorted views and counts,
 *   which they had computed before the synchronization, show it.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const { makeInterface } = require("../src/generators/interface");
const { getRootDatabase, isNotAMergeNodeError, LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph");
const { transaction } = require("../src/event_log_storage");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { fromMinutes } = require("../src/datetime/duration");
const { readRetainedJournal } = require("../src/generators/incremental_graph/journal_store");
const { isMergeEvent } = require("../src/generators/incremental_graph/journal");
const { getMockedRootCapabilities } = require("./spies");
const { ensureLiveDatabaseDirectory, stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { allEventsNodeDef, mergeEvents } = require("./all_events_test_helpers");
const { checkGraphEqualsReplay, makeSpecGraph, makeUnchanged } = require("./journal_spec_graph_helpers");

jest.setTimeout(120000);

/**
 * @param {string} id
 * @param {string} [text]
 * @param {string} [date]
 */
function makeEvent(id, text = "text " + id, date = "2024-01-01T00:00:00.000Z") {
    return {
        id: eventId.fromString(id),
        date: fromISOString(date),
        original: text,
        input: text,
        creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
    };
}

/** @param {object} db */
async function recordsOf(db) {
    const replica = await readRetainedJournal(db.getSchemaStorage().journal);
    if (replica instanceof Error) throw replica;
    return [...replica.values()].flat();
}

describe("the graph's merge operation", () => {
    async function makeGraph() {
        const calls = { count: 0 };
        const { db, graph } = await makeSpecGraph([
            allEventsNodeDef(),
            {
                output: "events_count",
                inputs: ["all_events"],
                computor: async (inputs, oldValue) => {
                    calls.count += 1;
                    const count = inputs[0].events.length;
                    if (oldValue !== undefined && oldValue.count === count) return makeUnchanged();
                    return { type: "events_count", count };
                },
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);
        return { db, graph, calls };
    }

    test("keeps the graph equal to the projection of its Journal", async () => {
        const { db, graph } = await makeGraph();
        try {
            await mergeEvents(graph, [makeEvent("a"), makeEvent("b")]);
            await checkGraphEqualsReplay(db, graph);
            expect((await graph.pull("events_count")).count).toBe(2);
            await checkGraphEqualsReplay(db, graph);
            await mergeEvents(graph, [makeEvent("a", "edited"), makeEvent("c")]);
            await checkGraphEqualsReplay(db, graph);
            expect(await graph.getFreshness("events_count")).toBe("potentially-outdated");
            expect((await graph.pull("events_count")).count).toBe(3);
            await checkGraphEqualsReplay(db, graph);
            const value = await graph.pull("all_events");
            expect(value.events.map((event) => [event.id, event.input])).toEqual([
                ["a", "edited"], ["b", "text b"], ["c", "text c"],
            ]);
        } finally {
            await db.close();
        }
    });

    test("writes nothing for a change with no effect, and records only the effective part", async () => {
        const { db, graph } = await makeGraph();
        try {
            await mergeEvents(graph, [makeEvent("a"), makeEvent("b")]);
            const before = await recordsOf(db);
            await mergeEvents(graph, [makeEvent("a"), makeEvent("b")]);
            expect((await recordsOf(db)).length).toBe(before.length);
            await mergeEvents(graph, [makeEvent("a"), makeEvent("c")]);
            const merges = (await recordsOf(db)).filter(isMergeEvent);
            expect(merges[merges.length - 1].change.put.map((event) => event.id)).toEqual(["c"]);
            expect(merges[merges.length - 1].change.remove).toEqual([]);
        } finally {
            await db.close();
        }
    });

    test("makes a dependent recompute rather than revalidating it as unchanged", async () => {
        const { db, graph, calls } = await makeGraph();
        try {
            await mergeEvents(graph, [makeEvent("a")]);
            await graph.pull("events_count");
            const computed = calls.count;
            await mergeEvents(graph, [makeEvent("b")]);
            expect((await graph.pull("events_count")).count).toBe(2);
            expect(calls.count).toBe(computed + 1);
            await checkGraphEqualsReplay(db, graph);
        } finally {
            await db.close();
        }
    });

    test("refuses a node without a merge rule", async () => {
        const { db, graph } = await makeGraph();
        try {
            const refused = await graph.merge("events_count", { put: [], remove: ["x"] }).then(() => undefined, (error) => error);
            expect(isNotAMergeNodeError(refused)).toBe(true);
            expect(refused.message).toContain("has no merge rule");
            expect(isNotAMergeNodeError(new Error("has no merge rule"))).toBe(false);
        } finally {
            await db.close();
        }
    });
});

/**
 * A bare Git remote holding an empty commit on `branch`, created when `remote` is
 * null.
 * @param {string | null} existingRemote
 * @param {string} branch
 */
async function pushEmptyBranch(existingRemote, branch) {
    const capabilities = getMockedRootCapabilities();
    const remote = existingRemote ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "merge-remote-")), "remote.git");
    const workTree = fs.mkdtempSync(path.join(os.tmpdir(), "merge-seed-"));
    const git = (...args) => capabilities.git.call("-C", workTree, "-c", "user.name=v", "-c", "user.email=v", ...args);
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
 */
async function makeDevice(hostname, remote) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.environment.hostname = () => hostname;
    capabilities.environment.generatorsRepository = () => remote;
    ensureLiveDatabaseDirectory(capabilities);
    await capabilities.deleter.deleteDirectory(
        path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH)
    );
    const emptyDb = await getRootDatabase(capabilities);
    await emptyDb.close();
    capabilities.interface = makeInterface(() => capabilities);
    await capabilities.interface.ensureInitialized();
    await pushEmptyBranch(remote, hostname + "-main");
    return capabilities;
}

async function step(device) {
    device.datetime.advanceByDuration(fromMinutes(1));
}

async function sync(device) {
    await step(device);
    await device.interface.synchronizeDatabase();
}

async function write(device, change) {
    await step(device);
    await transaction(device, change);
}

/**
 * The entries a device shows, as id and text. The nodes computed from the entries,
 * one and two steps from the merge nodes, must show the same.
 */
async function shownOf(device) {
    const shown = [];
    for await (const entry of device.interface.getSortedEvents("dateDescending")) {
        shown.push(entry.id.identifier + "=" + entry.input);
    }
    expect((await device.interface.pullGraphNode("events_count")).count).toBe(shown.length);
    const { contexts } = await device.interface.pullGraphNode("event_context");
    expect(contexts.map(({ eventId: id }) => id).sort()).toEqual(shown.map((text) => text.split("=")[0]).sort());
    return shown.sort();
}

/** Two devices which share `first`, then go offline from each other. */
async function twoDevices() {
    const remote = await pushEmptyBranch(null, "main");
    const a = await makeDevice("host-a", remote);
    await write(a, async (storage) => storage.addEntry(makeEvent("first", "original"), []));
    await sync(a);
    const b = await makeDevice("host-b", remote);
    await sync(b);
    await sync(a);
    // Both compute their views before going offline, so the views are cached.
    expect(await shownOf(a)).toEqual(["first=original"]);
    expect(await shownOf(b)).toEqual(["first=original"]);
    return { a, b };
}

async function syncBoth(a, b) {
    for (let round = 0; round < 2; round += 1) {
        await sync(a);
        await sync(b);
    }
}

describe("merge nodes across two devices", () => {
    test("edit versus edit of one entry: the later edit wins on both devices", async () => {
        const { a, b } = await twoDevices();
        await write(a, async (storage) => {
            storage.deleteEntry(eventId.fromString("first"));
            storage.addEntry(makeEvent("first", "edited on a"), []);
        });
        // b's clock runs an hour ahead, so its edit's merge record has the greater
        // authority.
        b.datetime.advanceByDuration(fromMinutes(60));
        await write(b, async (storage) => {
            storage.deleteEntry(eventId.fromString("first"));
            storage.addEntry(makeEvent("first", "edited on b"), []);
        });
        await syncBoth(a, b);
        expect(await shownOf(a)).toEqual(["first=edited on b"]);
        expect(await shownOf(b)).toEqual(["first=edited on b"]);
        expect(await a.interface.getEventsCount()).toBe(1);
    });

    test("delete versus restore of one entry, beside a deletion of another", async () => {
        const { a, b } = await twoDevices();
        await write(a, async (storage) => storage.addEntry(makeEvent("second"), []));
        await syncBoth(a, b);
        // Both devices delete `first`; b also deletes `second`.
        await write(a, async (storage) => storage.deleteEntry(eventId.fromString("first")));
        await write(b, async (storage) => storage.deleteEntry(eventId.fromString("first")));
        await write(b, async (storage) => storage.deleteEntry(eventId.fromString("second")));
        // Offline from b, a restores `first`, with a clock two hours ahead, so the
        // restore outranks b's concurrent deletion.
        a.datetime.advanceByDuration(fromMinutes(120));
        await write(a, async (storage) => storage.restoreEntry(eventId.fromString("first")));
        await syncBoth(a, b);
        for (const device of [a, b]) {
            expect(await device.interface.getDeletedEntryIds()).toEqual(["second"]);
            expect(await shownOf(device)).toEqual(["first=original"]);
            expect(await device.interface.getEventsCount()).toBe(1);
            // Each receiver's graph is the projection of the Journal it now retains.
            await checkGraphEqualsReplay(device.interface._database, device.interface._incrementalGraph);
        }
    });
});
