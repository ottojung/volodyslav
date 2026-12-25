/**
 * Upgrading a database from the release before `deleted_entries` existed.
 *
 * That release's graph had no `deleted_entries` node, and the nodes that show
 * entries read only `all_events`. The migration keeps every node and creates
 * `deleted_entries` with no deleted entries, so the entries the user had stay
 * listed and can then be deleted and restored.
 */

const { makeInterface } = require("../src/generators/interface");
const { createDefaultGraphDefinition } = require("../src/generators/interface/default_graph");
const { getRootDatabase, createIncrementalGraph } = require("../src/generators/incremental_graph");
const { serialize } = require("../src/event");
const individual = require("../src/generators/individual");
const { transaction } = require("../src/event_log_storage");
const { getEntries } = require("../src/entry");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { RETIRED_LIST_HEADS, retiredListNodeDefs } = require("./retired_list_nodes");
const { getMockedRootCapabilities } = require("./spies");
const { stubIncrementalDatabaseRemote } = require("./stub_incremental_database_remote");
const {
    ensureLiveDatabaseDirectory,
    stubDatetime,
    stubEnvironment,
    stubLogger,
} = require("./stubs");

jest.setTimeout(60000);

const NO_DELETED_ENTRIES = { type: "deleted_entries", ids: [] };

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
 * The previous release's graph: no `deleted_entries`, every node that now reads it
 * reads only `all_events`, and `all_events` holds the whole entry list as one
 * value, as that release wrote it, rather than the fold of merge records.
 * @param {*} capabilities
 * @param {Array<object>} entries - The entries the previous release stored.
 * @returns {Array<import("../src/generators/incremental_graph/types").NodeDef>}
 */
function previousReleaseGraph(capabilities, entries) {
    return [
        ...createDefaultGraphDefinition(
            capabilities,
            individual.config.makeBox(),
            individual.diarySummary.makeBox(),
            individual.ontology.makeBox()
        ),
        ...retiredListNodeDefs(),
    ]
        .filter((nodeDef) => nodeDef.output !== "deleted_entries")
        .map((nodeDef) => {
            if (nodeDef.output === "all_events") {
                return {
                    ...nodeDef,
                    computor: async () => ({
                        type: "all_events",
                        events: entries.map((entry) => serialize(capabilities, entry)),
                    }),
                };
            }
            if (!nodeDef.inputs.includes("deleted_entries")) {
                return nodeDef;
            }
            const computor = nodeDef.computor;
            return {
                ...nodeDef,
                inputs: nodeDef.inputs.filter((input) => input !== "deleted_entries"),
                computor: (/** @type {*} */ inputs, /** @type {*} */ oldValue, /** @type {*} */ bindings) =>
                    computor([...inputs, NO_DELETED_ENTRIES], oldValue, bindings),
            };
        });
}

describe("migrating to deleted_entries", () => {
    test("keeps the entries listed and creates an empty deleted_entries", async () => {
        const capabilities = getMockedRootCapabilities();
        stubLogger(capabilities);
        stubEnvironment(capabilities);
        stubDatetime(capabilities);
        ensureLiveDatabaseDirectory(capabilities);
        await stubIncrementalDatabaseRemote(capabilities);

        // A database written by the previous release's graph.
        const entries = [
            makeEvent("older", "2024-01-01T00:00:00.000Z"),
            makeEvent("newer", "2024-02-01T00:00:00.000Z"),
        ];
        const db = await getRootDatabase(capabilities);
        const storage = db.getSchemaStorage();
        const previous = await createIncrementalGraph(capabilities, db, previousReleaseGraph(capabilities, entries));
        await previous.pull("all_events");
        // Every node that reads deleted_entries now, and the nodes built on them.
        await previous.pull("sorted_events_descending");
        await previous.pull("sorted_events_ascending");
        await previous.pull("last_entries", [10]);
        await previous.pull("first_entries", [10]);
        await previous.pull("events_count");
        await previous.pull("meta_events");
        await previous.pull("event_context");
        await previous.pull("event", ["older"]);
        await previous.pull("basic_context", ["older"]);
        await storage.global.put("version", "0.0.0-previous");
        await db.close();

        const upgraded = makeInterface(() => capabilities);
        capabilities.interface = upgraded;
        await upgraded.ensureInitialized();

        await expect(upgraded.getDeletedEntryIds()).resolves.toEqual([]);
        await expect(upgraded.getEventsCount()).resolves.toBe(2);
        const listed = await getEntries(capabilities, { page: 1, limit: 10 });
        expect(listed.results.map((entry) => eventId.toString(entry.id))).toEqual(["newer", "older"]);

        await transaction(capabilities, async (log) => {
            log.deleteEntry(eventId.fromString("older"));
        });
        const afterDelete = await getEntries(capabilities, { page: 1, limit: 10 });
        expect(afterDelete.results.map((entry) => eventId.toString(entry.id))).toEqual(["newer"]);
        await expect(upgraded.getEventsCount()).resolves.toBe(1);
        // The nodes which stored the entry list are gone.
        const heads = (await upgraded.listMaterializedNodes()).map(([head]) => head);
        expect(heads.filter((head) => RETIRED_LIST_HEADS.includes(head))).toEqual([]);
        const context = await upgraded.pullGraphNode("event_context");
        expect(context.contexts.map((/** @type {*} */ item) => item.eventId)).toEqual(["newer"]);

        await upgraded._database.close();
    });
});
