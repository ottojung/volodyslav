/**
 * Concurrent merges into one merge node (#1739 review).
 *
 * A merge reads the node's current value and writes the folded value back. Two
 * merges of one node which ran that read-modify-write at once would each write the
 * value without the other's change, so the graph would lose an update and disagree
 * with its Journal, which holds both merge records. Merges of one node are
 * serialized, so every change survives and the graph stays the projection of its
 * Journal.
 */

const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { transaction } = require("../src/event_log_storage");
const { makeInterface } = require("../src/generators/interface");
const { getMockedRootCapabilities } = require("./spies");
const { ensureLiveDatabaseDirectory, stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { allEventsNodeDef, mergeEvents } = require("./all_events_test_helpers");
const { checkGraphEqualsReplay, makeSpecGraph, makeUnchanged } = require("./journal_spec_graph_helpers");

jest.setTimeout(120000);

/**
 * @param {string} id
 * @param {string} [date]
 */
function makeEvent(id, date = "2024-01-01T00:00:00.000Z") {
    return {
        id: eventId.fromString(id),
        date: fromISOString(date),
        original: "text " + id,
        input: "text " + id,
        creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
    };
}

describe("concurrent merges of one node", () => {
    test("keep every change, and the graph equal to its Journal", async () => {
        const { db, graph } = await makeSpecGraph([
            allEventsNodeDef(),
            {
                output: "events_count",
                inputs: ["all_events"],
                computor: async (inputs, oldValue) => {
                    const count = inputs[0].events.length;
                    if (oldValue !== undefined && oldValue.count === count) return makeUnchanged();
                    return { type: "events_count", count };
                },
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);
        try {
            await mergeEvents(graph, [makeEvent("a")]);
            await graph.pull("events_count");
            const ids = ["b", "c", "d", "e", "f", "g"];
            await Promise.all(ids.map((id) => mergeEvents(graph, [makeEvent(id)])));
            const value = await graph.pull("all_events");
            expect(value.events.map((event) => event.id)).toEqual(["a", ...ids]);
            expect((await graph.pull("events_count")).count).toBe(ids.length + 1);
            await checkGraphEqualsReplay(db, graph);
        } finally {
            await db.close();
        }
    });

    test("through concurrent entry transactions, keep every entry and deletion", async () => {
        const capabilities = getMockedRootCapabilities();
        stubLogger(capabilities);
        stubEnvironment(capabilities);
        stubDatetime(capabilities);
        ensureLiveDatabaseDirectory(capabilities);
        capabilities.interface = makeInterface(() => capabilities);
        await capabilities.interface.ensureInitialized();
        try {
            await transaction(capabilities, async (storage) => {
                storage.addEntry(makeEvent("first"), []);
                storage.addEntry(makeEvent("second"), []);
            });
            expect(await capabilities.interface.getEventsCount()).toBe(2);
            const ids = ["p", "q", "r", "s", "t"];
            await Promise.all([
                ...ids.map((id) => transaction(capabilities, async (storage) => {
                    storage.addEntry(makeEvent(id, "2024-02-01T00:00:00.000Z"), []);
                })),
                transaction(capabilities, async (storage) => { storage.deleteEntry(eventId.fromString("first")); }),
                transaction(capabilities, async (storage) => { storage.deleteEntry(eventId.fromString("second")); }),
            ]);
            const all = (await capabilities.interface.getAllEvents()).map((event) => eventId.toString(event.id)).sort();
            expect(all).toEqual(["first", ...ids, "second"].sort());
            expect(await capabilities.interface.getDeletedEntryIds()).toEqual(["first", "second"]);
            expect(await capabilities.interface.getEventsCount()).toBe(ids.length);
            await checkGraphEqualsReplay(capabilities.interface._database, capabilities.interface._incrementalGraph);
        } finally {
            await capabilities.interface._database.close();
        }
    });
});
