/**
 * A version migration of a browser database from which everything droppable is dropped
 * (`docs/specs/skrynia-local-storage-limit.md`, "Migrations, rebuild and reset").
 *
 * Two browser engines run the scenario of `storage_limit_scenario.js` with a limit of
 * one byte, and one more drop pass each, so values, Journal ranges and heads inside
 * them are dropped. Then both publish at an older version and migrate as an engine's
 * start does: inside the pass that fetches dropped Journal ranges and dropped values.
 * Online, the migration completes with the same results as the same steps in the
 * scenario with no limit, and so do synchronizations after it. A migration under the
 * identity codec carries every dropped value as its stub and fetches none; one under a
 * codec that rewrites values fetches each dropped value it rewrites once. Offline, the
 * migration fails with "needs vau.place" before its cutover, leaves the old replica as
 * it was, and completes once the browser is online again. Once it has cut over, the
 * replica it left is cleared.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const skrynia = require("../src/skrynia");
const { GrantTransportError } = require("../src/skrynia/errors");
const { getRootDatabase, isSyncMergeAggregateError } = require("../src/generators/incremental_graph/database");
const {
    isNeedsVauPlaceError, makeIdentityJournalFormatCodec, runMigration, skryniaSync, valueCache,
} = require("../src/generators/incremental_graph");
const { makeJournalFormatCodec } = require("../src/generators/incremental_graph/migration_codec");
const { fromDays } = require("../src/datetime/duration");
const { nodeDefs, published, scenario, seededRandom, viewOf } = require("./storage_limit_scenario");
const { dropPass, sync, switchTo, withDb } = require("./storage_limit_helpers");

jest.setTimeout(1800000);

/** A codec that rewrites every value's description, and so every record holding one. */
function rewritingCodec() {
    return makeJournalFormatCodec({
        rewriteComputedValue: (/** @type {*} */ _key, /** @type {*} */ payload) =>
            (payload !== null && typeof payload === "object" && typeof payload.description === "string"
                ? { ...payload, description: "migrated " + payload.description }
                : payload),
    });
}

/** @param {*} engine */
async function lost(engine) {
    switchTo(engine);
    const { store } = await skryniaSync.openJoinedTransport(engine.capabilities);
    try { return await valueCache.lostItems(store); } finally { await store.close(); }
}

/**
 * The active replica as stored: its name and version, every value row (a stub as its
 * stub), every Journal row, and the hash of every value row whose blob is dropped.
 * @param {*} engine
 */
async function activeRows(engine) {
    return await withDb(engine, async (db) => {
        const name = db.currentReplicaName();
        const storage = db.schemaStorageForReplica(name);
        /** @type {Record<string, string>} */
        const rows = {};
        /** @type {Array<string>} */
        const dropped = [];
        for await (const key of storage.values.keys()) {
            rows[String(key)] = JSON.stringify(await storage.values.getRow(key));
            const stub = await storage.values.droppedStub(key);
            if (stub !== undefined) dropped.push(stub.sha256);
        }
        /** @type {Record<string, string>} */
        const journal = {};
        for await (const [key, text] of storage.journal.entries()) journal[String(key)] = String(text);
        return { name, version: await storage.global.get("version"), rows, journal, dropped: dropped.sort() };
    });
}

/**
 * Publish the engine's live replica at an older version, as a device does before it
 * takes up a new release. Importing the other engine, which is at the running version,
 * fails, and only that.
 * @param {*} engine
 */
async function publishAtOlderVersion(engine) {
    await withDb(engine, async (db) => { await db.getSchemaStorage().global.put("version", "1"); });
    await sync(engine).catch((error) => { if (!isSyncMergeAggregateError(error)) throw error; });
}

/**
 * Migrate `engine` to the running version, keeping every node, as the engine's start
 * does: inside the pass that fetches dropped Journal ranges and dropped values.
 * @param {*} engine
 * @param {*} codec
 */
async function migrate(engine, codec) {
    switchTo(engine);
    await skryniaSync.withMaintenanceFetching(engine.capabilities, async () => {
        const db = await getRootDatabase(engine.capabilities);
        try {
            await valueCache.withMaintenanceValueFetching(engine.capabilities, db, async () => {
                await runMigration(engine.capabilities, db, nodeDefs(engine), async (storage) => {
                    for await (const identifier of storage.listMaterializedNodes()) await storage.keep(identifier);
                }, codec);
            });
        } finally {
            await db.close();
        }
    });
}

/**
 * The hashes of the cache folder objects read during `procedure`.
 * @param {() => Promise<void>} procedure
 */
async function fetchesDuring(procedure) {
    const spy = jest.spyOn(skrynia, "readCacheItem");
    try {
        await procedure();
        return spy.mock.calls.map((call) => String(call[3]));
    } finally {
        spy.mockRestore();
    }
}

/**
 * Both engines synchronize and publish at an older version, then each migrates with
 * `codec`, as both devices take up a new release, and then both synchronize again, with
 * the same randomness in every run. A codec that rewrites records leaves the two
 * unable to synchronize until both have migrated. `beforeMigration` runs just before
 * engine `a` migrates, the hashes of the cache objects its migration read go to
 * `fetched`, and those its first publish after the migration read to `publishFetched`.
 * The answer holds the views and everything vau.place holds outside the cache folders.
 * @param {{ a: *, b: *, world: * }} run
 * @param {*} codec
 * @param {{ fetched?: Array<string>, publishFetched?: Array<string>, beforeMigration?: () => Promise<void> }} [options]
 */
async function migratedAndSynced({ a, b, world }, codec, options = {}) {
    const spy = jest.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(seededRandom(11));
    try {
        await sync(a);
        await sync(b);
        await sync(a);
        await publishAtOlderVersion(a);
        await publishAtOlderVersion(b);
        await options.beforeMigration?.();
        const fetched = await fetchesDuring(async () => { await migrate(a, codec); });
        options.fetched?.push(...fetched);
        await migrate(b, codec);
        const migrated = await viewOf(a, b);
        // Engine `b` has not published at the running version yet, so importing it fails, and only that.
        const publishFetched = await fetchesDuring(async () => {
            await sync(a).catch((error) => { if (!isSyncMergeAggregateError(error)) throw error; });
        });
        options.publishFetched?.push(...publishFetched);
        await sync(b);
        await sync(a);
        return { migrated, synced: await viewOf(a, b), published: published(world) };
    } finally {
        spy.mockRestore();
    }
}

/** The scenario with a limit of one byte, and one more drop pass on each engine. */
async function droppedRun() {
    const run = await scenario(1);
    for (const engine of [run.a, run.b]) engine.capabilities.datetime.advanceByDuration(fromDays(2));
    await dropPass(run.a, 1);
    await dropPass(run.b, 1);
    const before = await activeRows(run.a);
    expect(before.dropped.length).toBeGreaterThan(2);
    expect(Object.keys(before.journal).some((key) => key.startsWith("dropped|"))).toBe(true);
    return run;
}

describe("a version migration of a browser database with dropped data", () => {
    // The engines share one browser file system shim, so runs never overlap.
    /** @type {{ identity: *, rewriting: * }} */
    const expected = { identity: undefined, rewriting: undefined };
    beforeAll(async () => {
        expected.identity = await migratedAndSynced(await scenario(undefined), makeIdentityJournalFormatCodec());
        expected.rewriting = await migratedAndSynced(await scenario(undefined), rewritingCodec());
    });

    test("under the identity codec it carries every dropped value as its stub, fetches each dropped range once, and its first publish fetches nothing", async () => {
        const run = await droppedRun();
        /** @type {Array<string>} */
        let dropped = [];
        /** @type {Array<string>} */
        const fetched = [];
        /** @type {Array<string>} */
        const publishFetched = [];
        const result = await migratedAndSynced(run, makeIdentityJournalFormatCodec(), {
            fetched,
            publishFetched,
            beforeMigration: async () => { dropped = (await activeRows(run.a)).dropped; },
        });
        // What vau.place holds outside the cache folders is byte for byte what a browser that never dropped publishes.
        expect(result).toEqual(expected.identity);
        expect(dropped.length).toBeGreaterThan(2);
        expect(fetched.filter((sha256) => dropped.includes(sha256))).toEqual([]);
        // Its whole-history checks (the allocator witness scan, the merge folds, the repair
        // and the verification) read every record, so they fetch each dropped range, once.
        expect(fetched.length).toBeGreaterThan(0);
        expect(fetched.length).toBe(new Set(fetched).size);
        // The publish keeps every published segment over a dropped row as it is.
        expect(publishFetched).toEqual([]);
        expect({ a: await lost(run.a), b: await lost(run.b) }).toEqual({ a: [], b: [] });
    });

    test("a carried value row is the source row, and stays dropped", async () => {
        const run = await droppedRun();
        await sync(run.a);
        await sync(run.b);
        await sync(run.a);
        await publishAtOlderVersion(run.a);
        await publishAtOlderVersion(run.b);
        const before = await activeRows(run.a);
        await migrate(run.a, makeIdentityJournalFormatCodec());
        const after = await activeRows(run.a);
        expect(after.name).not.toBe(before.name);
        expect(after.dropped).toEqual(before.dropped);
        for (const [key, row] of Object.entries(before.rows)) expect([key, after.rows[key]]).toEqual([key, row]);
    });

    test("clears the replica it leaves, so the data is not held twice until the next synchronization", async () => {
        const run = await droppedRun();
        await sync(run.a);
        await publishAtOlderVersion(run.a);
        const before = await activeRows(run.a);
        await migrate(run.a, makeIdentityJournalFormatCodec());
        const left = await withDb(run.a, async (db) => {
            const storage = db.schemaStorageForReplica(db.otherReplicaName());
            let rows = 0;
            for await (const key of storage.journal.keys()) if (key !== undefined) rows += 1;
            for await (const key of storage.values.keys()) if (key !== undefined) rows += 1;
            return { name: db.otherReplicaName(), rows, version: await storage.global.get("version") };
        });
        expect(left).toEqual({ name: before.name, rows: 0, version: undefined });
    });

    test("under a codec that rewrites values it fetches each dropped value once, inside the pass", async () => {
        const run = await droppedRun();
        /** @type {Array<string>} */
        let dropped = [];
        /** @type {Array<string>} */
        const fetched = [];
        const result = await migratedAndSynced(run, rewritingCodec(), {
            fetched,
            beforeMigration: async () => { dropped = (await activeRows(run.a)).dropped; },
        });
        expect(result).toEqual(expected.rewriting);
        expect(dropped.length).toBeGreaterThan(2);
        expect(fetched.filter((sha256) => dropped.includes(sha256)).sort()).toEqual(dropped);
        expect({ a: await lost(run.a), b: await lost(run.b) }).toEqual({ a: [], b: [] });
    });

    test.each([
        // Even an identity migration reads every record in its whole-history checks, and
        // the dropped Journal ranges come from the cache folder: an update after drops
        // waits for a connection.
        ["the identity codec, after Journal drops", "identity"],
        ["a codec that rewrites values", "rewriting"],
    ])("offline under %s it needs vau.place, leaves the old replica as it was, and completes online", async (_name, kind) => {
        const codecOf = kind === "identity" ? makeIdentityJournalFormatCodec : rewritingCodec;
        const run = await droppedRun();
        const result = await migratedAndSynced(run, codecOf(), {
            beforeMigration: async () => {
                const before = await activeRows(run.a);
                const online = run.a.capabilities.grantTransport;
                run.a.capabilities.grantTransport = {
                    post: jest.fn().mockRejectedValue(new GrantTransportError("offline")), reachable: () => false,
                };
                const failed = await migrate(run.a, codecOf()).then(() => undefined, (error) => error);
                run.a.capabilities.grantTransport = online;
                expect(isNeedsVauPlaceError(failed) ? "needs vau.place" : failed).toBe("needs vau.place");
                // The old replica is still the active one, as it was.
                expect(await activeRows(run.a)).toEqual(before);
            },
        });
        expect(result).toEqual(kind === "identity" ? expected.identity : expected.rewriting);
    });
});
