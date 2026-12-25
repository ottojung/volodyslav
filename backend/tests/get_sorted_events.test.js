/**
 * Tests for the `interface.getSortedEvents()` async iterator: the entry list, read
 * from `all_events` and `deleted_entries` each time it is asked for.
 */

const {
    getTestCapabilities,
    makeEvent,
    writeEventsAndUpdate,
    collectAll,
    makeSequentialEvents,
} = require("./sorted_events_test_helpers");
const eventId = require("../src/event/id");
const { transaction } = require("../src/event_log_storage");

/** @param {*} iface @param {"dateAscending" | "dateDescending"} order */
async function idsOf(iface, order) {
    return (await collectAll(iface.getSortedEvents(order))).map((event) => event.id.identifier);
}

describe("interface.getSortedEvents() async iterator", () => {
    test("is an async iterable (has Symbol.asyncIterator)", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();

        const iter = iface.getSortedEvents("dateDescending");
        expect(typeof iter[Symbol.asyncIterator]).toBe("function");
    });

    test("returns an empty iterator for an empty event log (descending)", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();

        const events = await collectAll(iface.getSortedEvents("dateDescending"));
        expect(events).toHaveLength(0);
    });

    test("returns an empty iterator for an empty event log (ascending)", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();

        const events = await collectAll(iface.getSortedEvents("dateAscending"));
        expect(events).toHaveLength(0);
    });

    test("yields events in descending date order (newest first)", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();

        const inputEvents = [
            makeEvent("e1", "2024-01-01T00:00:00.000Z"),
            makeEvent("e3", "2024-03-01T00:00:00.000Z"),
            makeEvent("e2", "2024-02-01T00:00:00.000Z"),
        ];
        await writeEventsAndUpdate(capabilities, inputEvents);

        const yielded = await collectAll(iface.getSortedEvents("dateDescending"));
        expect(yielded).toHaveLength(3);

        for (let i = 1; i < yielded.length; i++) {
            expect(yielded[i - 1].date.isAfterOrEqual(yielded[i].date)).toBe(true);
        }
    });

    test("yields events in ascending date order (oldest first)", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();

        const inputEvents = [
            makeEvent("e3", "2024-03-01T00:00:00.000Z"),
            makeEvent("e1", "2024-01-01T00:00:00.000Z"),
            makeEvent("e2", "2024-02-01T00:00:00.000Z"),
        ];
        await writeEventsAndUpdate(capabilities, inputEvents);

        const yielded = await collectAll(iface.getSortedEvents("dateAscending"));
        expect(yielded).toHaveLength(3);

        for (let i = 1; i < yielded.length; i++) {
            expect(yielded[i - 1].date.isBeforeOrEqual(yielded[i].date)).toBe(true);
        }
    });

    test("ascending and descending yield the same events in reverse order", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();

        const inputEvents = makeSequentialEvents(10);
        await writeEventsAndUpdate(capabilities, inputEvents);

        const desc = await collectAll(iface.getSortedEvents("dateDescending"));
        const asc = await collectAll(iface.getSortedEvents("dateAscending"));

        const descIds = desc.map((e) => e.id.identifier);
        const ascIds = asc.map((e) => e.id.identifier);
        expect(ascIds).toEqual([...descIds].reverse());
    });

    test("yields every event of a long list", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();

        const count = 100 + 50;
        await writeEventsAndUpdate(capabilities, makeSequentialEvents(count));

        const desc = await collectAll(iface.getSortedEvents("dateDescending"));
        expect(desc).toHaveLength(count);

        const asc = await collectAll(iface.getSortedEvents("dateAscending"));
        expect(asc).toHaveLength(count);
    });

    test("yielded events have proper DateTime instances (not plain JSON objects)", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();

        await writeEventsAndUpdate(capabilities, makeSequentialEvents(3));

        for await (const ev of iface.getSortedEvents("dateDescending")) {
            // toISOString() would throw if ev.date were a plain object, not a
            // DateTimeClass instance.
            expect(typeof ev.date.toISOString()).toBe("string");
            expect(typeof ev.id.identifier).toBe("string");
        }
    });

    test("can be terminated early without consuming all events", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();

        const count = 100 + 20;
        await writeEventsAndUpdate(capabilities, makeSequentialEvents(count));

        // Collect only the first 3 events.
        const partial = [];
        for await (const ev of iface.getSortedEvents("dateDescending")) {
            partial.push(ev);
            if (partial.length >= 3) break;
        }

        expect(partial).toHaveLength(3);
        // First two events should be in descending order.
        expect(partial[0].date.isAfterOrEqual(partial[1].date)).toBe(true);
    });

    test("second call returns the same events as the first", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();

        await writeEventsAndUpdate(capabilities, makeSequentialEvents(5));

        const first = await collectAll(iface.getSortedEvents("dateDescending"));
        const second = await collectAll(iface.getSortedEvents("dateDescending"));

        expect(first.map((e) => e.id.identifier)).toEqual(
            second.map((e) => e.id.identifier)
        );
    });

    test("entries of one second are ordered by id, whatever order they were added in", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();
        await writeEventsAndUpdate(capabilities, [
            makeEvent("late", "2024-01-02T00:00:00.000Z"),
            makeEvent("c", "2024-01-01T00:00:00.000Z"),
            makeEvent("a", "2024-01-01T00:00:00.000Z"),
        ]);
        await writeEventsAndUpdate(capabilities, [
            makeEvent("b", "2024-01-01T00:00:00.000Z"),
            makeEvent("early", "2023-01-01T00:00:00.000Z"),
        ]);

        await expect(idsOf(iface, "dateAscending")).resolves.toEqual(["early", "a", "b", "c", "late"]);
        await expect(idsOf(iface, "dateDescending")).resolves.toEqual(["late", "c", "b", "a", "early"]);
    });

    test("entries made in different time zones are ordered by the clock time each shows", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();
        await writeEventsAndUpdate(capabilities, [
            // The earlier instant, and the later clock time.
            makeEvent("kyiv", "2024-01-01T12:00:00.000+02:00"),
            makeEvent("vancouver", "2024-01-01T09:00:00.000-08:00"),
        ]);

        await expect(idsOf(iface, "dateAscending")).resolves.toEqual(["vancouver", "kyiv"]);
        const stored = await iface.pullGraphNode("all_events");
        expect(stored.events.map((/** @type {*} */ event) => event.id)).toEqual(["kyiv", "vancouver"]);
    });

    test("leaves out deleted entries, and shows a restored one in its place", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.ensureInitialized();
        await writeEventsAndUpdate(capabilities, makeSequentialEvents(3));

        await transaction(capabilities, async (storage) => storage.deleteEntry(eventId.fromString("evt-0002")));
        await expect(idsOf(iface, "dateAscending")).resolves.toEqual(["evt-0001", "evt-0003"]);
        await transaction(capabilities, async (storage) => storage.restoreEntry(eventId.fromString("evt-0002")));
        await expect(idsOf(iface, "dateDescending")).resolves.toEqual(["evt-0003", "evt-0002", "evt-0001"]);
    });
});
