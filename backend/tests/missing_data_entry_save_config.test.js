/**
 * The entry save declares the values it reads (`entry.js`, `ENTRY_SAVE_READS`), and a
 * browser never drops them (`docs/specs/skrynia-local-storage-limit.md`, "Saving an
 * entry never needs a dropped value"). A config of more than 4 KiB is a blob stub like
 * any large value; without the declaration it could be dropped, and an offline entry
 * save, which applies the config's shortcuts, would fail.
 */

const event = require("../src/event");
const { fromISOString } = require("../src/datetime");
const { fromMinutes } = require("../src/datetime/duration");
const { ENTRY_SAVE_READS } = require("../src/entry");
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isNeedsVauPlaceError,
    mergeOfNodeDefs,
    skryniaSync,
    valueCache,
} = require("../src/generators/incremental_graph");
const { createDefaultGraphDefinition } = require("../src/generators/interface/default_graph");
const { config, diarySummary, ontology } = require("../src/generators/individual");
const { GrantTransportError } = require("../src/skrynia/errors");
const { mergeEvents } = require("./all_events_test_helpers");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(300000);

/** A config whose stored value is well over 4 KiB. */
const BIG_CONFIG = {
    help: "Shortcuts for my entries. ".repeat(400),
    shortcuts: [{ pattern: "\\bpz\\b", replacement: "pizza", description: "pizza" }],
};

function entry(id, minutes) {
    const text = "food " + "apple ".repeat(1200);
    return {
        id: event.id.fromString(id),
        type: "food",
        description: text.slice(5),
        date: fromISOString(`2024-01-01T00:${String(minutes).padStart(2, "0")}:00.000Z`),
        original: text,
        input: text,
        modifiers: {},
        creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
    };
}

async function browserWithBigConfig() {
    const world = await makeSkryniaWorld();
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    await joinHost(capabilities, world, "host");
    const configBox = config.makeBox();
    configBox.value = BIG_CONFIG;
    const definitions = createDefaultGraphDefinition(capabilities, configBox, diarySummary.makeBox(), ontology.makeBox());
    const mergeOf = mergeOfNodeDefs(definitions);
    const db = await getRootDatabase(capabilities);
    try {
        const graph = await createIncrementalGraph(capabilities, db, definitions);
        await mergeEvents(graph, [entry("e1", 1)]);
        for (const [head, args] of [["config", []], ["events_count", []], ["event", ["e1"]], ["entry_description", ["e1"]]]) {
            await graph.pull(head, args);
        }
    } finally {
        await db.close();
    }
    capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(capabilities, skryniaSyncOptions(mergeOf));
    return { capabilities, definitions, mergeOf };
}

/** Drop every value blob the rules let go, and say what was refused and why. */
async function dropEverythingDroppable(capabilities, keptLocal) {
    const db = await getRootDatabase(capabilities);
    const blobs = [...(await db.browserStorage().namedValueBlobs()).keys()];
    await db.close();
    const outcomes = [];
    for (const sha of blobs) outcomes.push(await valueCache.dropBlob(capabilities, sha, keptLocal));
    return outcomes;
}

function goOffline(capabilities) {
    capabilities.grantTransport = { post: jest.fn().mockRejectedValue(new GrantTransportError("offline")), reachable: () => false };
}

test("a config over 4 KiB is never dropped, and an entry saves offline with everything else dropped", async () => {
    const { capabilities, definitions, mergeOf } = await browserWithBigConfig();
    const outcomes = await dropEverythingDroppable(capabilities, valueCache.keptLocalOf(mergeOf, ENTRY_SAVE_READS));
    expect(outcomes.filter((o) => o.status === "dropped").length).toBeGreaterThan(0);
    expect(outcomes.filter((o) => o.status === "refused").map((o) => o.reason))
        .toEqual(expect.arrayContaining([expect.stringContaining("an entry save reads it")]));

    goOffline(capabilities);
    const db = await getRootDatabase(capabilities);
    try {
        const graph = await createIncrementalGraph(capabilities, db, definitions, valueCache.makeMissingDataSource(capabilities, db));
        // What `POST /entries` reads and writes: the config for the shortcuts, the entry
        // list and the deleted list, and the merge of the new entry.
        expect((await graph.pull("config")).config).toEqual(BIG_CONFIG);
        await graph.pull("all_events");
        await graph.pull("deleted_entries");
        await mergeEvents(graph, [entry("e2", 2)]);
        expect((await graph.pull("all_events")).events.map((e) => e.id)).toEqual(["e1", "e2"]);
        expect(capabilities.grantTransport.post).not.toHaveBeenCalled();
    } finally {
        await db.close();
    }
});

test("without the declaration the config would be dropped, and an offline save could not read it", async () => {
    const { capabilities, definitions, mergeOf } = await browserWithBigConfig();
    const transport = capabilities.grantTransport;
    await dropEverythingDroppable(capabilities, valueCache.keptLocalOf(mergeOf, []));
    goOffline(capabilities);
    const db = await getRootDatabase(capabilities);
    try {
        const graph = await createIncrementalGraph(capabilities, db, definitions, valueCache.makeMissingDataSource(capabilities, db));
        expect(isNeedsVauPlaceError(await graph.pull("config").catch((e) => e))).toBe(true);
    } finally {
        await db.close();
    }
    capabilities.grantTransport = transport;
});
