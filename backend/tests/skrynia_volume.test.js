/**
 * The read-only volume measurement (`docs/specs/skrynia-volume.md`, "Measuring").
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, skryniaSync } = require("../src/generators/incremental_graph");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { makeMemoryMediaLibrary } = require("./skrynia_helpers");

const NODES = [
    {
        output: "all_events", inputs: [],
        computor: async () => ({ type: "entry_description", description: "the list" }),
        isDeterministic: false, hasSideEffects: false,
    },
];

test("the measurement counts records, entry-list records and media, and changes nothing", async () => {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    const media = makeMemoryMediaLibrary();
    media.add({ month: "2027-01", day: "05", eventId: "abc def", filename: "a.webm" }, new Uint8Array(10));
    capabilities.mediaLibrary = media;
    const db = await getRootDatabase(capabilities);
    try {
        const graph = await createIncrementalGraph(capabilities, db, NODES);
        await graph.pull("all_events", []);
    } finally {
        await db.close();
    }
    const first = await skryniaSync.measureLiveVolume(capabilities);
    expect(first.writers).toBe(1);
    expect(first.records).toBeGreaterThan(0);
    expect(first.entryListRecords).toBeGreaterThan(0);
    expect(first.mediaFiles).toBe(1);
    expect(first.mediaBytes).toBe(10);
    expect(first.longestEventId).toBe(7);
    expect(first.eventIdsOutsideKeyGrammar).toEqual(["abc def"]);
    expect(await skryniaSync.measureLiveVolume(capabilities)).toEqual(first);
});
