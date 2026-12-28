/**
 * A reset of a browser database from which most of the Journal is dropped
 * (`docs/specs/skrynia-local-storage-limit.md`, "Migrations, rebuild and reset", "Reset").
 *
 * Two browser engines run the scenario of `storage_limit_scenario.js` with a limit of
 * one byte, and one more drop pass each, so most of their Journals are in their cache
 * folders. Then one resets to the other. The reset carries the receiver's dropped
 * ranges into the replica it builds as their stubs, so its Journal stays about as small
 * as before, it fetches no dropped range back for that, the values it had dropped stay
 * dropped, and the next drop pass sends no bytes the cache folder holds already. Every
 * value, record and photo is what the same steps give with no limit.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const skrynia = require("../src/skrynia");
const { resetJournalReceiverToSnapshot, skryniaSync, valueCache } = require("../src/generators/incremental_graph");
const { fromDays } = require("../src/datetime/duration");
const { scenario, seededRandom, viewOf } = require("./storage_limit_scenario");
const { dropPass, sync, switchTo, withDb } = require("./storage_limit_helpers");
const { NO_MERGE_RULES } = require("./skrynia_helpers");

jest.setTimeout(1800000);

/** The active replica's Journal: its bytes as stored, and how many range stubs it holds. @param {*} engine */
async function journalOf(engine) {
    return await withDb(engine, async (db) => {
        const storage = db.schemaStorageForReplica(db.currentReplicaName());
        let bytes = 0;
        let ranges = 0;
        for await (const [key, text] of storage.journal.entries()) {
            bytes += String(key).length + String(text).length;
            if (String(key).startsWith("dropped|")) ranges += 1;
        }
        return { bytes, ranges, stored: db.storedBytesUsage().storedBytes, blobs: db.storedBytesUsage().blobBytes };
    });
}

/** @param {*} engine */
async function lost(engine) {
    switchTo(engine);
    const { store } = await skryniaSync.openJoinedTransport(engine.capabilities);
    try { return await valueCache.lostItems(store); } finally { await store.close(); }
}

/** Reset `engine` to the device `target`, as Settings does. @param {*} engine @param {string} target */
async function reset(engine, target) {
    switchTo(engine);
    await skryniaSync.resetSkryniaNoLock(engine.capabilities, {
        target, mergeOf: NO_MERGE_RULES,
        journalReset: (request) => resetJournalReceiverToSnapshot({ ...request, mergeOf: NO_MERGE_RULES }),
    });
}

/**
 * The scenario, two days on, with a drop pass on each engine when `limitBytes` is set,
 * then a reset of `b` to `a` and syncs both ways, with the same randomness every run.
 * @param {number | undefined} limitBytes
 */
async function resetRun(limitBytes) {
    const run = await scenario(limitBytes);
    for (const engine of [run.a, run.b]) engine.capabilities.datetime.advanceByDuration(fromDays(2));
    if (limitBytes !== undefined) {
        await dropPass(run.a, limitBytes);
        await dropPass(run.b, limitBytes);
    }
    const spy = jest.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(seededRandom(11));
    const fetches = jest.spyOn(skrynia, "readCacheItem");
    try {
        const before = await journalOf(run.b);
        await reset(run.b, "a");
        const fetched = fetches.mock.calls.length;
        const after = await journalOf(run.b);
        await sync(run.b);
        await sync(run.a);
        await sync(run.b);
        const synced = await journalOf(run.b);
        return { run, before, after, synced, fetched, view: await viewOf(run.a, run.b) };
    } finally {
        fetches.mockRestore();
        spy.mockRestore();
    }
}

describe("a reset of a browser database with most of its Journal dropped", () => {
    test("carries the dropped ranges as stubs, so the Journal stays small and nothing is lost", async () => {
        const plain = await resetRun(undefined);
        const dropped = await resetRun(1);
        expect(dropped.view).toEqual(plain.view);
        expect(dropped.before.ranges).toBeGreaterThan(0);
        expect(dropped.before.bytes).toBeLessThan(plain.before.bytes * 0.6);
        // The receiver's ranges travel as stubs: the new replica holds them, not their rows,
        // and the synchronizations after it keep them.
        for (const later of [dropped.after, dropped.synced]) {
            expect(later.ranges).toBeGreaterThanOrEqual(dropped.before.ranges);
            expect(later.bytes).toBeLessThanOrEqual(dropped.before.bytes * 1.05);
        }
        // It fetches only what it reads (the heads and values it lowers), fewer items than the ranges.
        expect(dropped.fetched).toBeLessThan(dropped.before.ranges);
        // The values it had dropped are not stored again: what it stores stays far below
        // what the same reset stores with no limit.
        expect(dropped.after.stored).toBeLessThan(plain.after.stored * 0.6);
        // A later pass finds the carried ranges already uploaded, and sends the bytes of
        // no object the cache folder holds already.
        const cacheObjects = () => [...dropped.run.world.store.keys()].filter((key) => key.includes("/c/")).length;
        const objectsBefore = cacheObjects();
        let bodies = 0;
        dropped.run.world.store.setFaults(({ op, key }) => {
            if (op === "create" && key !== undefined && key.includes("/c/")) bodies += 1;
            return undefined;
        });
        await dropPass(dropped.run.b, 1);
        dropped.run.world.store.setFaults(undefined);
        expect(cacheObjects() - objectsBefore).toBeLessThan(dropped.before.ranges);
        expect(bodies).toBe(cacheObjects() - objectsBefore);
        expect({ a: await lost(dropped.run.a), b: await lost(dropped.run.b) }).toEqual({ a: [], b: [] });
        process.stdout.write(JSON.stringify({
            dropped: { before: dropped.before, after: dropped.after, synced: dropped.synced, fetched: dropped.fetched },
            plain: { before: plain.before, after: plain.after },
            uploadedAfter: cacheObjects() - objectsBefore, bodies,
        }) + "\n");
    });

    test("that fails before its cutover leaves the values it had dropped dropped, and so does its retry", async () => {
        const run = await scenario(1);
        for (const engine of [run.a, run.b]) engine.capabilities.datetime.advanceByDuration(fromDays(2));
        await dropPass(run.a, 1);
        await dropPass(run.b, 1);
        const spy = jest.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(seededRandom(11));
        try {
            const before = await journalOf(run.b);
            switchTo(run.b);
            // The target's image is written into the inactive replica, values whole, and
            // then the reset fails, as with no connection or a crash of a write.
            const failing = skryniaSync.resetSkryniaNoLock(run.b.capabilities, {
                target: "a", mergeOf: NO_MERGE_RULES,
                journalReset: async () => { throw new Error("injected reset failure"); },
            });
            await expect(failing).rejects.toThrow("injected reset failure");
            const failed = await journalOf(run.b);
            await reset(run.b, "a");
            const after = await journalOf(run.b);
            process.stdout.write(JSON.stringify({ before, failed, after }) + "\n");
            expect(failed.blobs).toBeLessThanOrEqual(before.blobs * 1.1);
            expect(after.blobs).toBeLessThanOrEqual(before.blobs * 1.1);
            expect({ a: await lost(run.a), b: await lost(run.b) }).toEqual({ a: [], b: [] });
        } finally {
            spy.mockRestore();
        }
    });
});
