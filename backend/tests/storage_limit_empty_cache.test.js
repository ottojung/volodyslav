/**
 * Losing the whole cache folder loses nothing (`docs/specs/skrynia-local-storage-limit.md`,
 * "Why losing the cache folder loses nothing", "The test that has to pass").
 *
 * Two browser engines run the scenario of `storage_limit_scenario.js` with a limit of
 * one byte, so every drop pass drops every value, Journal run and photo it may, and
 * then drop once more what reading them back brought back. Then every object of their
 * cache folders is deleted (or, in the second test, damaged). Every value, Journal
 * record and photo must read back as in the same scenario with no limit: a dropped
 * value is rebuilt from its record, a dropped Journal run from the device's published
 * segments, a photo from its asset objects, and nothing counts as lost. The same then
 * holds after synchronizations both ways, and after an identity migration of one
 * engine and the first publish after it, which encodes every segment again. Its
 * dropped Journal runs and dropped values are carried through the migration as they are.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { getRootDatabase, isSyncMergeAggregateError } = require("../src/generators/incremental_graph/database");
const { makeIdentityJournalFormatCodec, runMigration, skryniaSync, valueCache } = require("../src/generators/incremental_graph");
const { fromDays } = require("../src/datetime/duration");
const { nodeDefs, scenario, seededRandom, viewOf } = require("./storage_limit_scenario");
const { dropPass, sync, switchTo, withDb } = require("./storage_limit_helpers");

jest.setTimeout(1800000);

/** @param {*} engine */
async function lost(engine) {
    switchTo(engine);
    const { store } = await skryniaSync.openJoinedTransport(engine.capabilities);
    try { return await valueCache.lostItems(store); } finally { await store.close(); }
}

/**
 * Publish the engine's live replica at an older database version, so that the next
 * migration is followed by a publish that encodes every segment again. Importing the
 * other engine, which is at the running version, fails, and only that.
 * @param {*} engine
 */
async function publishAtOlderVersion(engine) {
    await withDb(engine, async (db) => { await db.getSchemaStorage().global.put("version", "1"); });
    await sync(engine).catch((error) => { if (!isSyncMergeAggregateError(error)) throw error; });
}

/** An identity migration, as the engine's start runs one. @param {*} engine */
async function migrate(engine) {
    switchTo(engine);
    await skryniaSync.withMaintenanceFetching(engine.capabilities, async () => {
        const db = await getRootDatabase(engine.capabilities);
        try {
            await valueCache.withMaintenanceValueFetching(engine.capabilities, db, async () => {
                await runMigration(engine.capabilities, db, nodeDefs(engine), async (storage) => {
                    for await (const identifier of storage.listMaterializedNodes()) await storage.keep(identifier);
                }, makeIdentityJournalFormatCodec());
            });
        } finally {
            await db.close();
        }
    });
}

/**
 * Synchronizations both ways, then a migration of one engine and the publish after it,
 * with the same randomness in every run.
 * @param {{ a: *, b: * }} run
 */
async function afterwards({ a, b }) {
    const spy = jest.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(seededRandom(11));
    try {
        await sync(a);
        await sync(b);
        await sync(a);
        const synced = await viewOf(a, b);
        await publishAtOlderVersion(a);
        await migrate(a);
        await sync(a);
        await sync(b);
        return { synced, migrated: await viewOf(a, b), lost: { a: await lost(a), b: await lost(b) } };
    } finally {
        spy.mockRestore();
    }
}

/**
 * The scenario with a limit of one byte, and one more drop pass on each engine for what
 * reading the scenario's view back brought back.
 */
async function droppedRun() {
    const run = await scenario(1);
    for (const engine of [run.a, run.b]) engine.capabilities.datetime.advanceByDuration(fromDays(2));
    const again = [await dropPass(run.a, 1), await dropPass(run.b, 1)];
    expect(again.reduce((sum, pass) => sum + (pass?.dropped.value.count ?? 0), 0)).toBeGreaterThan(4);
    const cache = run.world.store.keys().filter((/** @type {string} */ key) => key.includes("/c/"));
    expect(cache.length).toBeGreaterThan(5);
    return { run, cache };
}

describe("the whole cache folder lost", () => {
    // The engines share one browser file system shim, so runs never overlap.
    /** @type {{ view: *, after: * }} */
    let expected;
    beforeAll(async () => {
        const unlimited = await scenario(undefined);
        expected = { view: unlimited.view, after: await afterwards(unlimited) };
    });

    test("deleting every object of the cache folders loses no value, record or photo", async () => {
        const { run, cache } = await droppedRun();
        for (const key of cache) run.world.store.drop(key);
        const { view, after } = expected;
        expect(await viewOf(run.a, run.b)).toEqual(view);
        expect(await lost(run.a)).toEqual([]);
        expect(await lost(run.b)).toEqual([]);
        const later = await afterwards(run);
        expect(later.lost).toEqual({ a: [], b: [] });
        expect(later).toEqual(after);
    });

    test("damaging every object of the cache folders loses no value, record or photo", async () => {
        const { run, cache } = await droppedRun();
        for (const key of cache) run.world.store.poke(key, "damaged " + key);
        const { view, after } = expected;
        expect(await viewOf(run.a, run.b)).toEqual(view);
        const later = await afterwards(run);
        expect(later.lost).toEqual({ a: [], b: [] });
        expect(later).toEqual(after);
    });
});
