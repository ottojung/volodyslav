/**
 * The mend of damaged stub rows writes a row again only from the record its node's
 * value is (`value_cache/mend.js`, `docs/specs/skrynia-local-storage-limit.md`, "Where
 * the bytes live locally"). The cases come from the review of Dec 29: a merge node's
 * row was written back with the payload of its selected `ValueEvent`, which is only the
 * start of its value, so the entry list lost every entry saved since; and a record that
 * changed while the mend fetched was written over the newer value.
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { browserStorage, createIncrementalGraph, skryniaSync, storageLimit, valueCache } = require("../src/generators/incremental_graph");
const { rebuildProjectionNoLock } = require("../src/generators/incremental_graph/journal_rebuild");
const allEvents = require("../src/generators/individual/all_events");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { fromMinutes } = require("../src/datetime/duration");
const { allEventsNodeDef, mergeEvents } = require("./all_events_test_helpers");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld, NO_MERGE_RULES, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(300000);

const CREATOR = { name: "tester", uuid: "0f6c1a1e-0000-4000-8000-000000000000", version: "1.0.0" };
/** The merge rule of `all_events`, the one merge node of these graphs. */
const MERGE_OF = (nodeKey) => String(nodeKey.head) === "all_events" ? allEvents.merge : undefined;

/** What `counter(x)` computes now: a value large enough to be stored as a blob. */
let counter = "1";

const NODE_DEFS = [
    allEventsNodeDef(),
    {
        output: "counter(x)", inputs: [],
        computor: async () => ({ type: "entry_description", description: counter.repeat(10 * 1024) }),
        isDeterministic: false, hasSideEffects: false,
    },
];

async function makeBrowser() {
    const world = await makeSkryniaWorld();
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    const { device } = await joinHost(capabilities, world, "host");
    return { capabilities, device, world };
}

/** @template T @param {*} host @param {(db: *) => Promise<T>} fn @returns {Promise<T>} */
async function withDb(host, fn) {
    const db = await getRootDatabase(host.capabilities);
    try { return await fn(db); } finally { await db.close(); }
}

/** @template T @param {*} host @param {(graph: *) => Promise<T>} fn @returns {Promise<T>} */
async function withGraph(host, fn) {
    return await withDb(host, async (db) => await fn(await createIncrementalGraph(host.capabilities, db, NODE_DEFS)));
}

/** Entries with a long text each, so that the entry list is stored as a blob. @param {number} from @param {number} count */
function entries(from, count) {
    return Array.from({ length: count }, (_, index) => {
        const text = "food [certainty 9] tea " + String(from + index) + " " + "x".repeat(1500);
        return {
            id: eventId.fromString("aaaaaaaaa:" + String(from + index)),
            date: fromISOString("2026-12-25T09:00:00.000Z"),
            original: text, input: text, creator: CREATOR,
        };
    });
}

/** The stub rows of the `values` rows, by raw key. @param {*} host @returns {Promise<Map<string, string>>} */
async function stubRowTexts(host) {
    const location = await withDb(host, async (db) => db.db.location);
    const raw = host.capabilities.levelDatabase.initialize(location);
    await raw.open();
    const rows = new Map();
    try {
        for await (const [key, text] of raw.iterator({ keyEncoding: "utf8", valueEncoding: "utf8" })) {
            if (key.includes("!values!") && text.startsWith("{\"stub\":1,")) rows.set(key, text);
        }
    } finally {
        await raw.close();
    }
    return rows;
}

/** Write `rows` raw, by raw key. @param {*} host @param {Map<string, string>} rows */
async function putRows(host, rows) {
    const location = await withDb(host, async (db) => db.db.location);
    const raw = host.capabilities.levelDatabase.initialize(location);
    await raw.open();
    try {
        for (const [key, text] of rows) await raw.put(key, text, { keyEncoding: "utf8", valueEncoding: "utf8" });
    } finally {
        await raw.close();
    }
}

/**
 * Damage every stub row of the `values` rows inside its hash, as a damaged disk would,
 * and answer what each damaged row holds now.
 * @param {*} host
 * @returns {Promise<Map<string, string>>}
 */
async function damageStubRows(host) {
    const damaged = new Map();
    for (const [key, text] of await stubRowTexts(host)) damaged.set(key, text.slice(0, "{\"stub\":1,\"sha256\":\"".length + 10));
    await putRows(host, damaged);
    return damaged;
}

/** The raw text of the rows `keys` now. @param {*} host @param {Iterable<string>} keys */
async function rawRows(host, keys) {
    const location = await withDb(host, async (db) => db.db.location);
    const raw = host.capabilities.levelDatabase.initialize(location);
    await raw.open();
    try {
        const out = new Map();
        for (const key of keys) out.set(key, await raw.get(key, { keyEncoding: "utf8", valueEncoding: "utf8" }));
        return out;
    } finally {
        await raw.close();
    }
}

/** @param {*} host */
async function damagedShown(host) {
    return (await storageLimit.storageReport(host.capabilities, NO_MERGE_RULES, 1000 * 1000 * 1000, undefined)).damagedRows;
}

describe("the mend of damaged stub rows", () => {
    test("leaves a merge node's row and reports it, rather than writing its selected record's payload back", async () => {
        const host = await makeBrowser();
        // The first merge materializes the node (its ValueEvent holds the empty list),
        // and every entry after it is a merge record.
        await withGraph(host, async (graph) => {
            await mergeEvents(graph, entries(1, 3));
            await mergeEvents(graph, entries(4, 3));
        });
        const before = await withGraph(host, (graph) => graph.pull("all_events", []));
        expect(before.events).toHaveLength(6);

        const damaged = await damageStubRows(host);
        expect(damaged.size).toBeGreaterThan(0);
        expect((await damagedShown(host)).count).toBe(damaged.size);
        // This browser still sends what it saved, so the steps that load everything
        // again lose nothing.
        host.capabilities.datetime.advanceByDuration(fromMinutes(1));
        await skryniaSync.synchronizeSkryniaNoLock(host.capabilities, skryniaSyncOptions(MERGE_OF));
        const count = (await damagedShown(host)).count;
        expect(count).toBeGreaterThanOrEqual(damaged.size);

        const mended = await valueCache.mendDamagedRows(host.capabilities, MERGE_OF);
        expect(mended).toEqual({ mended: 0, left: count, needsReset: count });
        // Nothing was written over the rows: the entry list is not put back to its start.
        expect(await rawRows(host, damaged.keys())).toEqual(damaged);
        expect((await damagedShown(host)).count).toBe(count);

        // The entries are all in the Journal: a rebuild from it gives the whole list again.
        await withDb(host, (db) => rebuildProjectionNoLock(db, MERGE_OF));
        const after = await withGraph(host, (graph) => graph.pull("all_events", []));
        expect(after).toEqual(before);
        expect((await damagedShown(host)).count).toBe(0);
    });

    test("leaves a row whose node got another value record while the mend fetched", async () => {
        const host = await makeBrowser();
        counter = "1";
        await withGraph(host, (graph) => graph.pull("counter", ["a"]));
        const whole = await stubRowTexts(host);
        await damageStubRows(host);
        const access = browserStorage.liveDatabaseAccess(host.capabilities);
        let steps = 0;
        /**
         * Between the mend's two steps, the node gets a newer value (its row put back
         * whole first, so that the recomputation reads it), whose row is damaged too.
         */
        const racing = async (procedure) => {
            steps += 1;
            if (steps === 2) {
                await putRows(host, whole);
                counter = "2";
                await withGraph(host, async (graph) => {
                    await graph.invalidate("counter", ["a"]);
                    await graph.pull("counter", ["a"]);
                });
                await damageStubRows(host);
            }
            return await access(procedure);
        };
        const first = await valueCache.mendDamagedRows(host.capabilities, MERGE_OF, racing);
        expect(first.mended).toBe(0);
        expect(first.left).toBeGreaterThan(0);
        expect(first.needsReset).toBe(0);

        const second = await valueCache.mendDamagedRows(host.capabilities, MERGE_OF);
        expect(second).toEqual({ mended: first.left, left: 0, needsReset: 0 });
        const value = await withDb(host, async (db) => {
            const out = [];
            for await (const [, row] of db.getSchemaStorage().values.entries()) out.push(row);
            return out;
        });
        expect(value).toContainEqual({ type: "entry_description", description: "2".repeat(10 * 1024) });
        expect(value).not.toContainEqual({ type: "entry_description", description: "1".repeat(10 * 1024) });
    });
});
