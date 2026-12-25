const { transaction, isEntryNotFoundError } = require("../src/event_log_storage");
const { getEntries, getEntryById } = require("../src/entry");
const { fromISOString } = require("../src/datetime");
const { getMockedRootCapabilities } = require("./spies");
const {
    stubEnvironment,
    stubLogger,
    stubDatetime,
    ensureLiveDatabaseDirectory,
} = require("./stubs");

function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    ensureLiveDatabaseDirectory(capabilities);
    return capabilities;
}

function makeEvent(id, input) {
    return {
        id: { identifier: id },
        date: fromISOString("2025-05-12T00:00:00.000Z"),
        original: input,
        input,
        creator: { name: "t", uuid: "u", version: "1", hostname: "test-host" },
    };
}

describe("event_log_storage deletion", () => {
    /**
     * @param {*} capabilities
     * @param {boolean} [deleted]
     * @returns {Promise<Array<string>>}
     */
    async function listedIds(capabilities, deleted = false) {
        const { results } = await getEntries(capabilities, { page: 1, limit: 100, deleted });
        return results.map((entry) => entry.id.identifier);
    }

    test("keeps a deleted entry stored but hides it", async () => {
        const capabilities = getTestCapabilities();
        const first = makeEvent("delete-1", "first");
        const second = makeEvent("delete-2", "second");

        await transaction(capabilities, async (storage) => {
            storage.addEntry(first, []);
            storage.addEntry(second, []);
        });

        await transaction(capabilities, async (storage) => {
            storage.deleteEntry(first.id);
        });

        const events = await capabilities.interface.getAllEvents();
        expect(events.map((entry) => entry.id.identifier)).toEqual(["delete-1", "delete-2"]);
        await expect(capabilities.interface.getDeletedEntryIds()).resolves.toEqual(["delete-1"]);
        await expect(listedIds(capabilities)).resolves.toEqual(["delete-2"]);
        await expect(listedIds(capabilities, true)).resolves.toEqual(["delete-1"]);
        await expect(capabilities.interface.getEventsCount()).resolves.toBe(1);
        await expect(getEntryById(capabilities, "delete-1")).resolves.toBeNull();
        await expect(getEntryById(capabilities, "delete-2")).resolves.not.toBeNull();
    });

    test("restoring a deleted entry shows it again", async () => {
        const capabilities = getTestCapabilities();
        const first = makeEvent("restore-1", "first");
        const second = makeEvent("restore-2", "second");

        await transaction(capabilities, async (storage) => {
            storage.addEntry(first, []);
            storage.addEntry(second, []);
        });
        await transaction(capabilities, async (storage) => {
            storage.deleteEntry(first.id);
        });
        await transaction(capabilities, async (storage) => {
            storage.restoreEntry(first.id);
        });

        await expect(capabilities.interface.getDeletedEntryIds()).resolves.toEqual([]);
        // Both have the same date, so the list, newest first, orders them by id.
        await expect(listedIds(capabilities)).resolves.toEqual(["restore-2", "restore-1"]);
        await expect(listedIds(capabilities, true)).resolves.toEqual([]);
        await expect(capabilities.interface.getEventsCount()).resolves.toBe(2);
    });

    test("throws EntryNotFoundError when restoring an entry that is not deleted", async () => {
        const capabilities = getTestCapabilities();
        const shown = makeEvent("shown", "hello");

        await transaction(capabilities, async (storage) => {
            storage.addEntry(shown, []);
        });

        const error = await transaction(capabilities, async (storage) => {
            storage.restoreEntry(shown.id);
        }).catch((caught) => caught);

        expect(isEntryNotFoundError(error)).toBe(true);
        await expect(capabilities.interface.getDeletedEntryIds()).resolves.toEqual([]);
    });

    test("throws EntryNotFoundError when deleting an entry that is already deleted", async () => {
        const capabilities = getTestCapabilities();
        const entry = makeEvent("twice", "hello");

        await transaction(capabilities, async (storage) => {
            storage.addEntry(entry, []);
        });
        await transaction(capabilities, async (storage) => {
            storage.deleteEntry(entry.id);
        });

        const error = await transaction(capabilities, async (storage) => {
            storage.deleteEntry(entry.id);
        }).catch((caught) => caught);

        expect(isEntryNotFoundError(error)).toBe(true);
        await expect(capabilities.interface.getDeletedEntryIds()).resolves.toEqual(["twice"]);
    });

    test("absorbs entries added and deleted in the same transaction", async () => {
        const capabilities = getTestCapabilities();
        const first = makeEvent("queued-1", "first");
        const second = makeEvent("queued-2", "second");

        await transaction(capabilities, async (storage) => {
            storage.addEntry(first, []);
            storage.addEntry(second, []);
            storage.deleteEntry(first.id);
        });

        const events = await capabilities.interface.getAllEvents();
        expect(events.map((entry) => entry.id.identifier)).toEqual(["queued-2"]);
    });

    test("throws EntryNotFoundError when deleting a missing entry", async () => {
        const capabilities = getTestCapabilities();
        let thrownError = null;

        await transaction(capabilities, async (storage) => {
            storage.addEntry(makeEvent("existing", "hello"), []);
        });

        try {
            await transaction(capabilities, async (storage) => {
                storage.deleteEntry({ identifier: "missing" });
            });
        } catch (error) {
            thrownError = error;
        }

        expect(isEntryNotFoundError(thrownError)).toBe(true);
        await expect(capabilities.interface.getAllEvents()).resolves.toHaveLength(1);
    });

    test("deleting hides an entry from other entries' context and from meta events, and restoring brings it back", async () => {
        const capabilities = getTestCapabilities();
        const first = makeEvent("context-1", "text - lunch plans #trip");
        const second = makeEvent("context-2", "food - sandwich #trip");

        await transaction(capabilities, async (storage) => {
            storage.addEntry(first, []);
            storage.addEntry(second, []);
        });

        /**
         * @returns {Promise<Array<string>>}
         */
        async function contextOfSecond() {
            const context = await capabilities.interface.getBasicContextForEventId("context-2");
            return context.events.map((event) => event.id).sort();
        }
        /**
         * @returns {Promise<Array<string>>}
         */
        async function metaEventIds() {
            const meta = await capabilities.interface.pullGraphNode("meta_events");
            return meta.meta_events.map((item) => `${item.action}:${item.event.id.identifier}`);
        }

        const before = await contextOfSecond();
        expect(before).toContain("context-1");
        const metaBefore = await metaEventIds();
        expect(metaBefore).toEqual(expect.arrayContaining(["add:context-1", "add:context-2"]));

        await transaction(capabilities, async (storage) => {
            storage.deleteEntry(first.id);
        });
        await expect(contextOfSecond()).resolves.not.toContain("context-1");
        // meta_events is a log of changes: hiding an entry shows up as its deletion.
        const metaAfterDelete = await metaEventIds();
        expect(metaAfterDelete.slice(metaBefore.length)).toContain("delete:context-1");

        await transaction(capabilities, async (storage) => {
            storage.restoreEntry(first.id);
        });
        await expect(contextOfSecond()).resolves.toEqual(before);
        const metaAfterRestore = await metaEventIds();
        expect(metaAfterRestore.slice(metaAfterDelete.length)).toContain("add:context-1");
    });
});
