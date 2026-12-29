/**
 * A damaged stub row in a browser database keeps the value's bytes it may name: one that
 * still shows its hash keeps that blob only, one that shows none stops every delete and
 * is shown in Settings until it is mended; the value comes back from its Journal record
 * (`docs/specs/skrynia-local-storage-limit.md`, "Where the bytes live locally",
 * "Cleaning up", "When things go wrong"). The cases come from the test rounds of Dec 28,
 * where a damaged row let the drop step and the cache cleanup delete a value's bytes
 * both locally and from the cache folder, and then one damaged row stopped every delete
 * with no word to anyone.
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, journalCache, skryniaSync, storageLimit, valueCache } = require("../src/generators/incremental_graph");
const { rebuildProjectionNoLock } = require("../src/generators/incremental_graph/journal_rebuild");
const skrynia = require("../src/skrynia");
const { fromMinutes, fromDays } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld, NO_MERGE_RULES, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(300000);

/** A value whose stored JSON is about `kib` KiB. */
function bigValue(kib, mark) {
    return { type: "entry_description", description: mark.repeat(kib * 1024) };
}

const NODE_DEFS = [
    {
        output: "big(x)", inputs: [],
        computor: async (_i, _o, b) => bigValue(10, String(b[0])),
        isDeterministic: false, hasSideEffects: false,
    },
    {
        output: "fill(x)", inputs: [],
        computor: async (_i, _o, b) => bigValue(300, String(b[0])),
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
    return { world, host: { capabilities, device, world } };
}

/** @template T @param {*} host @param {(db: *) => Promise<T>} fn @returns {Promise<T>} */
async function withDb(host, fn) {
    const db = await getRootDatabase(host.capabilities);
    try { return await fn(db); } finally { await db.close(); }
}

/** @param {*} host @param {string} arg @param {string} [head] */
async function compute(host, arg, head = "big") {
    await withDb(host, async (db) => (await createIncrementalGraph(host.capabilities, db, NODE_DEFS)).pull(head, [arg]));
}

/** @param {*} host */
async function sync(host) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(host.capabilities, skryniaSyncOptions());
}

/** The hash of the blob a stored value's row names. @param {*} host @param {*} value */
async function blobOf(host, value) {
    return await withDb(host, async (db) => {
        const storage = db.browserStorage();
        for (const sha of (await storage.namedValueBlobs()).keys()) {
            const text = await storage.readLocalBlob(sha);
            if (text !== undefined && text === JSON.stringify(value)) return sha;
        }
        throw new Error("no blob holds the value");
    });
}

/** Cut the end off a stub row: its hash still shows whole. @param {string} text */
const CUT_END = (text) => text.slice(0, text.length - 2);
/** Damage a stub row inside its hash: no hash can be read from it. @param {string} text */
const CUT_HASH = (text) => text.slice(0, "{\"stub\":1,\"sha256\":\"".length + 10);

/**
 * Damage every `values` row naming `sha`, as a damaged disk would.
 * @param {*} host @param {string} sha @param {(text: string) => string} [damage]
 */
async function damageRowsNaming(host, sha, damage = CUT_END) {
    const location = await withDb(host, async (db) => db.db.location);
    const raw = host.capabilities.levelDatabase.initialize(location);
    await raw.open();
    const keys = [];
    try {
        for await (const [key, text] of raw.iterator({ keyEncoding: "utf8", valueEncoding: "utf8" })) {
            if (key.includes("!values!") && text.startsWith("{\"stub\":1,") && text.includes(sha)) keys.push([key, text]);
        }
        for (const [key, text] of keys) await raw.put(key, damage(text), { keyEncoding: "utf8", valueEncoding: "utf8" });
    } finally {
        await raw.close();
    }
    return keys.length;
}

/** What Settings shows of damaged rows. @param {*} host */
async function damagedShown(host) {
    return (await storageLimit.storageReport(host.capabilities, NO_MERGE_RULES, 1000 * 1000 * 1000, undefined)).damagedRows;
}

/** @param {*} host @param {string} sha */
function cacheKey(host, sha) {
    return skrynia.cacheObjectKey(host.world.install.root, host.device, sha, undefined);
}

/** Whether the database still stores the blob `sha`. @param {*} host @param {string} sha */
async function storedLocally(host, sha) {
    return await withDb(host, async (db) => (await db.browserStorage().readLocalBlob(sha)) !== undefined);
}

/** @param {*} host */
function loggedBug(host) {
    return host.capabilities.logger.logError.mock.calls.some((call) => String(call[1]).includes("(a bug)"));
}

/**
 * A browser with `big(a)` stored and `big(b)` dropped, both synced, and `fills` values
 * of 300 KiB after them, enough to fill sealed segments over their records.
 * @param {number} [fills]
 */
async function browserWithDrop(fills = 0) {
    const { world, host } = await makeBrowser();
    await compute(host, "a");
    await compute(host, "b");
    for (let i = 0; i < fills; i += 1) await compute(host, "f" + i, "fill");
    await sync(host);
    const shaA = await blobOf(host, bigValue(10, "a"));
    const shaB = await blobOf(host, bigValue(10, "b"));
    expect(await valueCache.dropBlob(host.capabilities, shaB, NO_MERGE_RULES)).toEqual({ status: "dropped" });
    return { world, host, shaA, shaB };
}

describe("a damaged stub row of a browser database", () => {
    test("that still shows its hash keeps that value's bytes, and every other delete goes on", async () => {
        const { world, host, shaA, shaB } = await browserWithDrop();
        // Every row naming the dropped value is cut short after its hash.
        expect(await damageRowsNaming(host, shaB, CUT_END)).toBeGreaterThan(0);
        expect(await damagedShown(host)).toEqual({ count: expect.any(Number), deletesStopped: false });
        expect((await damagedShown(host)).count).toBeGreaterThan(0);
        expect(await valueCache.dropBlob(host.capabilities, shaA, NO_MERGE_RULES)).toEqual({ status: "dropped" });
        expect(await storedLocally(host, shaA)).toBe(false);

        // The cache cleanup deletes garbage, and keeps the object the damaged rows name.
        const garbage = cacheKey(host, "0".repeat(64));
        world.store.poke(garbage, "garbage");
        expect(await valueCache.cleanUpCacheFolder(host.capabilities)).toEqual({ kept: 2, deleted: 1, changed: 0 });
        expect(world.store.peek(garbage)).toBeUndefined();
        expect(world.store.peek(cacheKey(host, shaB))).toBeDefined();
    });

    test("that still shows its hash keeps that blob from being dropped while it is stored", async () => {
        const { host, shaA } = await browserWithDrop();
        expect(await damageRowsNaming(host, shaA, CUT_END)).toBeGreaterThan(0);
        const refusal = await valueCache.dropBlob(host.capabilities, shaA, NO_MERGE_RULES);
        expect(refusal).toMatchObject({ status: "refused" });
        expect(refusal.reason).toContain("damaged values row names it");
        expect(await storedLocally(host, shaA)).toBe(true);
    });

    test("that shows a whole hash no blob has stops every delete, so the blob it named stays everywhere", async () => {
        const { world, host, shaA, shaB } = await browserWithDrop();
        // The dropped value's rows show 64 hex digits that are not its hash (review of Dec 29).
        expect(await damageRowsNaming(host, shaB, (text) => CUT_END(text.replace(shaB, "e".repeat(64))))).toBeGreaterThan(0);
        expect(await damagedShown(host)).toEqual({ count: expect.any(Number), deletesStopped: true });
        expect(await valueCache.dropBlob(host.capabilities, shaA, NO_MERGE_RULES)).toMatchObject({ status: "refused" });
        expect(await storedLocally(host, shaA)).toBe(true);
        host.capabilities.logger.logError.mockClear();
        expect(await valueCache.cleanUpCacheFolder(host.capabilities)).toEqual({ kept: 0, deleted: 0, changed: 0 });
        expect(loggedBug(host)).toBe(true);
        expect(world.store.peek(cacheKey(host, shaB))).toBeDefined();
    });

    test("that shows a whole hash no blob has keeps a stored value's blob", async () => {
        const { host, shaA } = await browserWithDrop();
        expect(await damageRowsNaming(host, shaA, (text) => CUT_END(text.replace(shaA, "e".repeat(64))))).toBeGreaterThan(0);
        const collected = await withDb(host, async (db) => await db.browserStorage().collectUnusedBlobs());
        expect(collected.deletesStopped).toBe(true);
        expect(await storedLocally(host, shaA)).toBe(true);
    });

    test("that shows no hash is shown in Settings, and the mend writes it again from its record", async () => {
        const { host, shaA, shaB } = await browserWithDrop();
        expect(await damageRowsNaming(host, shaB, CUT_HASH)).toBeGreaterThan(0);
        expect(await damagedShown(host)).toEqual({ count: expect.any(Number), deletesStopped: true });
        expect(await valueCache.dropBlob(host.capabilities, shaA, NO_MERGE_RULES)).toMatchObject({ status: "refused" });

        const mended = await valueCache.mendDamagedRows(host.capabilities, NO_MERGE_RULES);
        expect(mended.mended).toBeGreaterThan(0);
        expect(mended.left).toBe(0);
        expect(mended.needsReset).toBe(0);
        expect(await damagedShown(host)).toEqual({ count: 0, deletesStopped: false });
        // The value reads again (fetched back from the cache folder), and deletes go on.
        const values = await skryniaSync.withMaintenanceFetching(host.capabilities, async () => await withDb(host, async (db) =>
            await valueCache.withMaintenanceValueFetching(host.capabilities, db, async () => {
                const out = [];
                for await (const [, value] of db.getSchemaStorage().values.entries()) out.push(value);
                return out;
            })));
        expect(values).toContainEqual(bigValue(10, "b"));
        expect(await valueCache.dropBlob(host.capabilities, shaA, NO_MERGE_RULES)).toEqual({ status: "dropped" });
    });

    test("that shows no hash stops the drop step, the drop pass and the cache cleanup from deleting any value's bytes", async () => {
        const { world, host, shaA, shaB } = await browserWithDrop();
        // Every row naming the dropped value is damaged inside its hash, so no row a parser can read names it.
        expect(await damageRowsNaming(host, shaB, CUT_HASH)).toBeGreaterThan(0);
        host.capabilities.logger.logError.mockClear();
        const refusal = await valueCache.dropBlob(host.capabilities, shaA, NO_MERGE_RULES);
        expect(refusal).toMatchObject({ status: "refused" });
        expect(refusal.reason).toContain("looks like a stub");
        expect(loggedBug(host)).toBe(true);
        expect(await storedLocally(host, shaA)).toBe(true);

        host.capabilities.datetime.advanceByDuration(fromDays(2));
        const pass = await storageLimit.runDropPass(host.capabilities, { limitBytes: 1, keptLocal: NO_MERGE_RULES });
        expect(pass?.dropped.value.count).toBe(0);
        expect(await storedLocally(host, shaA)).toBe(true);

        host.capabilities.logger.logError.mockClear();
        expect(await valueCache.cleanUpCacheFolder(host.capabilities)).toEqual({ kept: 0, deleted: 0, changed: 0 });
        expect(loggedBug(host)).toBe(true);
        expect(world.store.peek(cacheKey(host, shaB))).toBeDefined();
    });

    test("leaves a value whose rows are all damaged recoverable from its Journal record, even from the published segments", async () => {
        const { world, host, shaB } = await browserWithDrop(8);
        // Its Journal record is dropped too, then every cache object is lost: the value's
        // bytes are then only in the published Journal.
        let ranges = 0;
        for (const run of await journalCache.journalDropCandidates(host.capabilities)) {
            const outcome = await journalCache.dropJournalRange(host.capabilities, run.author, run.from, run.to);
            if (outcome.status === "dropped") ranges += 1;
        }
        expect(ranges).toBeGreaterThan(0);
        await damageRowsNaming(host, shaB);
        for (const key of world.store.keys()) if (key.includes("/c/")) world.store.drop(key);
        await skryniaSync.withMaintenanceFetching(host.capabilities, async () => await withDb(host, async (db) =>
            await valueCache.withMaintenanceValueFetching(host.capabilities, db, () => rebuildProjectionNoLock(db, NO_MERGE_RULES))));
        const values = await skryniaSync.withMaintenanceFetching(host.capabilities, async () => await withDb(host, async (db) =>
            await valueCache.withMaintenanceValueFetching(host.capabilities, db, async () => {
                const out = [];
                for await (const [, value] of db.getSchemaStorage().values.entries()) out.push(value);
                return out;
            })));
        expect(values).toContainEqual(bigValue(10, "b"));
        expect(values).toContainEqual(bigValue(10, "a"));
    });
});
