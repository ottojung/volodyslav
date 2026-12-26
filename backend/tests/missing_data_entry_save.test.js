/**
 * Saving an entry never needs a dropped value (`docs/specs/skrynia-local-storage-limit.md`,
 * "Saving an entry never needs a dropped value"): on a browser database of the default
 * graph where every value that may be dropped is dropped, the reads and writes of an
 * entry save work offline, fetch nothing and throw nothing.
 */

const event = require("../src/event");
const { fromISOString } = require("../src/datetime");
const { getRootDatabase, nodeIdentifierToString, serializeNodeKey, stringToNodeName } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph } = require("../src/generators/incremental_graph");
const { createDefaultGraphDefinition } = require("../src/generators/interface/default_graph");
const { config, diarySummary, ontology } = require("../src/generators/individual");
const { mergeEvents } = require("./all_events_test_helpers");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(120000);

/** An entry whose text alone makes the values that hold it large enough to be dropped. */
function longEntry(id, minutes) {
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

/** A cache folder that is offline and records every fetch it is asked for. */
function offlineFolder() {
    const folder = {
        fetched: [],
        reachable: () => false,
        fetchValue: async (sha256) => { folder.fetched.push(sha256); },
        isUnreachable: () => true,
        pin: () => () => undefined,
    };
    return folder;
}

/** Delete the blob of every value row but those of the merge nodes, which are never dropped. */
async function dropEverythingDroppable(db) {
    const storage = db.browserStorage();
    const mergeRows = new Set(["all_events", "deleted_entries"]
        .map((head) => db.nodeKeyToId(serializeNodeKey({ head: stringToNodeName(head), args: [] })))
        .filter((id) => id !== undefined)
        .map((id) => nodeIdentifierToString(id)));
    let dropped = 0;
    for (const sha of (await storage.namedValueBlobs()).keys()) {
        const rows = await storage.valueRowsNamingBlob(sha);
        if (rows.some((row) => mergeRows.has(row.identifier))) continue;
        await storage.deleteLocalBlob(sha);
        dropped += 1;
    }
    return dropped;
}

test("an entry save on a browser database with everything droppable dropped works offline and fetches nothing", async () => {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    const db = await getRootDatabase(capabilities);
    try {
        const folder = offlineFolder();
        const definitions = createDefaultGraphDefinition(capabilities, config.makeBox(), diarySummary.makeBox(), ontology.makeBox());
        const graph = await createIncrementalGraph(capabilities, db, definitions, folder);
        await mergeEvents(graph, [longEntry("e1", 1)]);
        for (const [head, args] of [["events_count", []], ["event_context", []], ["event", ["e1"]], ["entry_description", ["e1"]], ["basic_context", ["e1"]]]) {
            await graph.pull(head, args);
        }
        expect(await dropEverythingDroppable(db)).toBeGreaterThan(0);

        // What `POST /entries` reads and writes: the entry list (and the deleted list),
        // the config, and the merge of the new entry, whose invalidation marks the
        // dependents stale without reading their values.
        await graph.pull("all_events");
        await graph.pull("deleted_entries");
        await graph.pull("config");
        await mergeEvents(graph, [longEntry("e2", 2)]);
        const all = await graph.pull("all_events");

        expect(all.events.map((entry) => entry.id)).toEqual(["e1", "e2"]);
        expect(await graph.getFreshness("events_count")).toBe("potentially-outdated");
        expect(await graph.getFreshness("event", ["e1"])).toBe("potentially-outdated");
        expect(folder.fetched).toEqual([]);
    } finally {
        await db.close();
    }
});
