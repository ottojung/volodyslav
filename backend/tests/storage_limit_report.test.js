/**
 * What Settings shows of a browser's storage (`docs/specs/skrynia-local-storage-limit.md`,
 * "The floor", "Over the limit, and a warning", "When things go wrong"): the counted
 * total and what of it may go to vau.place, is not sent yet or must stay, the smallest
 * limit accepted, the last drop pass, why the total is over the limit, and lost items;
 * and the memory setting, which caps what Volodyslav keeps in memory by choice.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");
const crypto = require("crypto");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { browserStorage, memoryCaps, skryniaSync, storageLimit } = require("../src/generators/incremental_graph");
const { makeConcreteNodeCache } = require("../src/generators/incremental_graph/lru_cache");
const registry = require("../src/generators/incremental_graph/journal_store/retained_registry");
const { fromMinutes } = require("../src/datetime/duration");
const { makeSkryniaWorld, NO_MERGE_RULES } = require("./skrynia_helpers");
const { measureStoredBytes } = require("../src/generators/incremental_graph/database/stored_bytes_recount");
const { KEPT_LOCAL, bytesOf, capture, openBrowser, sync, switchTo, withDb, withGraph } = require("./storage_limit_helpers");

jest.setTimeout(600000);

/** How often each note was rewritten, by name. */
const VERSIONS = {};

const NODE_DEFS = [{
    output: "note(x)", inputs: [],
    computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]) + ":" + String(VERSIONS[b[0]] ?? "") + "n".repeat(6000) }),
    isDeterministic: false, hasSideEffects: false,
}];

/** Write `times` new versions of a note, as entry saves rewrite the entry list. @param {*} engine @param {string} name @param {number} times */
async function rewrite(engine, name, times) {
    await withGraph(engine, NODE_DEFS, async (graph) => {
        for (let i = 0; i < times; i += 1) {
            VERSIONS[name] = (VERSIONS[name] ?? 0) + 1;
            await graph.invalidate("note", [name]);
            await graph.pull("note", [name]);
        }
    });
}

/** How many blobs the engine stores, and how many of them some value names. @param {*} engine */
async function blobCounts(engine) {
    return await withDb(engine, async (db) => {
        const storage = db.browserStorage();
        const named = await storage.namedValueBlobs();
        const stored = [...storage.storedBlobs().keys()];
        return { stored: stored.length, named: stored.filter((sha256) => named.has(sha256)).length };
    });
}

/** How many blobs `plant` has written, so each is new. */
let planted = 0;

/**
 * Write `count` blobs no value names, as a version without the write hook's index left
 * them: the write hook itself deletes a blob with its last name, so none arises otherwise.
 * @param {*} engine
 * @param {number} count
 */
async function plant(engine, count) {
    await withDb(engine, async (db) => {
        for (let i = 0; i < count; i += 1) {
            planted += 1;
            const text = JSON.stringify({ type: "entry_description", description: "garbage " + String(planted) + "g".repeat(6000) });
            await db.browserStorage().restoreLocalBlob(crypto.createHash("sha256").update(text, "utf8").digest("hex"), text);
        }
    });
}

/** @param {*} engine @param {Array<string>} names */
async function notes(engine, names) {
    await withGraph(engine, NODE_DEFS, async (graph) => { for (const name of names) await graph.pull("note", [name]); });
}

/** An engine with synced notes and a synced photo, and its schedule. */
async function syncedEngine() {
    const world = await makeSkryniaWorld();
    const a = await openBrowser(world, "a", 1000);
    await notes(a, ["n0", "n1", "n2", "n3"]);
    await capture(a, "2024-01/01/e1/photo.jpg", bytesOf(60000, 1));
    await sync(a);
    switchTo(a);
    return { world, a, schedule: storageLimit.makeStorageLimitSchedule(a.capabilities, KEPT_LOCAL, NO_MERGE_RULES) };
}

describe("the storage report", () => {
    test("counts what may go to vau.place, what is not sent and the floor, and the smallest limit", async () => {
        const { a, schedule } = await syncedEngine();
        const report = await schedule.report();
        const counted = report.counted;
        expect(report.limitBytes).toBe(storageLimit.DEFAULT_LIMIT_BYTES);
        expect(counted.storedBytes).toBe(counted.databaseBytes + counted.fileBytes);
        expect(counted.droppableBytes).toBeGreaterThan(60000 + 4 * 6000);
        expect(counted.unsentBytes).toBe(0);
        expect(counted.floorBytes).toBe(counted.storedBytes - counted.droppableBytes);
        expect(report.minimumLimitBytes).toBe(storageLimit.minimumLimitFor(counted.floorBytes));
        expect(report.minimumLimitBytes % 1000000).toBe(0);
        expect(report.over).toEqual([]);
        expect(report.lostItems).toBe(0);
        expect(report.lastPass).toBeUndefined();

        // What a device writes after its last publish is not on vau.place yet.
        await notes(a, ["n4", "n5"]);
        await capture(a, "2024-01/02/e2/later.jpg", bytesOf(30000, 2));
        switchTo(a);
        const later = (await schedule.report()).counted;
        expect(later.unsentBytes).toBeGreaterThan(30000);
        expect(later.floorBytes).toBe(later.storedBytes - later.droppableBytes - later.unsentBytes);
    });

    test("refuses a limit below the smallest accepted, and keeps one at it", async () => {
        const { schedule } = await syncedEngine();
        const { minimumLimitBytes } = await schedule.report();
        const below = await schedule.setLimit(minimumLimitBytes - 1000000).catch((e) => e);
        expect(storageLimit.isStorageLimitBelowFloorError(below)).toBe(true);
        expect(below.minimumBytes).toBe(minimumLimitBytes);
        expect(await schedule.readLimit()).toBe(storageLimit.DEFAULT_LIMIT_BYTES);
        expect(await schedule.setLimit(minimumLimitBytes)).toBe(minimumLimitBytes);
        expect(await schedule.readLimit()).toBe(minimumLimitBytes);
        expect(storageLimit.isInvalidStorageLimitError(await schedule.setLimit("12").catch((e) => e))).toBe(true);
    });

    test("refuses to change the limit while nothing can be counted, and says why", async () => {
        const world = await makeSkryniaWorld();
        const fresh = await openBrowser(world, "fresh", 3000);
        switchTo(fresh);
        const schedule = storageLimit.makeStorageLimitSchedule(fresh.capabilities, KEPT_LOCAL, NO_MERGE_RULES);
        expect((await schedule.report()).counted).toBeUndefined();
        const refused = await schedule.setLimit(1000000).catch((e) => e);
        expect(storageLimit.isStorageLimitUncountedError(refused)).toBe(true);
        expect(refused.message).toMatch(/cannot be changed now/);
        expect(await schedule.readLimit()).toBe(storageLimit.DEFAULT_LIMIT_BYTES);
    });

    test("says why the total is over the limit: offline, then nothing left, and the floor", async () => {
        const { a, schedule } = await syncedEngine();
        await storageLimit.writeStorageLimit(a.capabilities, 1);
        const transport = a.capabilities.grantTransport;
        a.capabilities.grantTransport = { ...transport, reachable: () => false };
        await schedule.tick();
        const offline = await schedule.report();
        expect(offline.lastPass.result.stopped).toBe("offline");
        expect(offline.over).toContain("offline");
        expect(offline.over).toContain("floor");

        a.capabilities.grantTransport = transport;
        a.capabilities.datetime.advanceByDuration(fromMinutes(10));
        await schedule.tick();
        const online = await schedule.report();
        expect(online.lastPass.result.stopped).toBe("nothing-left");
        expect(online.lastPass.result.dropped.media.count).toBe(1);
        expect(online.over).not.toContain("offline");
        expect(online.over).toContain("floor");
        expect(online.counted.droppableBytes).toBe(0);
    });

    test("runs one pass when the tick and a synchronization's end ask at once, and shows what it did", async () => {
        const { a, schedule } = await syncedEngine();
        await storageLimit.writeStorageLimit(a.capabilities, 1);
        switchTo(a);
        const [ticked, synced] = await Promise.all([schedule.tick(), schedule.afterSync(false)]);
        // Both callers get the one pass that ran (or one of them nothing, had it come after).
        const results = [ticked, synced].filter((result) => result !== undefined);
        expect(results.length).toBeGreaterThanOrEqual(1);
        expect(new Set(results).size).toBe(1);
        const report = await schedule.report();
        expect(report.lastPass.result.dropped.media.count).toBe(1);
    });

    test("ordinary saves and synchronizations far under the limit never recount", async () => {
        const { a, schedule } = await syncedEngine();
        switchTo(a);
        const stored = (await browserStorage.storedBytesUsage(a.capabilities)).storedBytes;
        const limit = stored * 3;
        await storageLimit.writeStorageLimit(a.capabilities, limit);
        const prototype = Object.getPrototypeOf(await withDb(a, async (db) => db.browserStorage()));
        const recounts = jest.spyOn(prototype, "recount");
        try {
            for (let round = 0; round < 4; round += 1) {
                await notes(a, ["r" + String(round) + "a", "r" + String(round) + "b"]);
                switchTo(a);
                await schedule.tick();
                await sync(a);
                switchTo(a);
                await schedule.afterSync(true);
                await schedule.tick();
            }
            const usage = await withDb(a, async (db) => db.storedBytesUsage());
            expect(usage.driftBytes).toBeGreaterThan(browserStorage.RECOUNT_SHARE_OF_LIMIT * limit);
            expect(usage.storedBytes).toBeLessThan(limit);
            expect(recounts).not.toHaveBeenCalled();
        } finally {
            recounts.mockRestore();
        }
    });

    test("names data opened recently only when the total would fit without it", () => {
        const counts = { storedBytes: 1000, databaseBytes: 1000, fileBytes: 0, droppableBytes: 0, unsentBytes: 0, unsentKnown: true, floorBytes: 100 };
        const last = {
            limitBytes: 800, before: 1000, after: 1000, refused: 0, protectedBytes: 300, stopped: "nothing-left",
            dropped: { value: { count: 0, bytes: 0 }, journal: { count: 0, bytes: 0 }, media: { count: 0, bytes: 0 } },
        };
        expect(storageLimit.overReasons(800, counts, last, false)).toEqual(["recently-opened"]);
        expect(storageLimit.overReasons(600, counts, last, false)).toEqual(["nothing-left"]);
        expect(storageLimit.overReasons(1000, counts, last, false)).toEqual([]);
    });

    test("counts the items lost from the cache folder", async () => {
        const { a, schedule } = await syncedEngine();
        const { store } = await skryniaSync.openJoinedTransport(a.capabilities);
        try { await skryniaSync.rememberLostItem(store, "a".repeat(64), 5000); } finally { await store.close(); }
        expect((await schedule.report()).lostItems).toBe(1);
    });
});

describe("blobs no value names any more", () => {
    test("never arise from saves: each rewrite deletes the blob it replaces", async () => {
        const { a } = await syncedEngine();
        const before = await blobCounts(a);
        expect(before.stored).toBe(before.named);
        await rewrite(a, "n0", 10);
        expect(await blobCounts(a)).toEqual(before);
        const usage = await withDb(a, async (db) => db.storedBytesUsage());
        const measured = await withDb(a, async (db) => await measureStoredBytes(db.db));
        expect(usage.blobBytes).toBe(measured.blobBytes);
    });

    test("left over are deleted, without a synchronization, before the report counts, before a pass counts, and on the tick", async () => {
        const { a, schedule } = await syncedEngine();
        await plant(a, 3);
        await rewrite(a, "n0", 1);
        const rewritten = await blobCounts(a);
        expect(rewritten.stored - rewritten.named).toBe(3);
        switchTo(a);
        const counted = (await schedule.report()).counted;
        expect(await blobCounts(a)).toEqual({ stored: rewritten.named, named: rewritten.named });
        switchTo(a);
        expect((await browserStorage.storedBytesUsage(a.capabilities)).storedBytes).toBe(counted.storedBytes);

        await plant(a, 2);
        await rewrite(a, "n1", 1);
        expect((await blobCounts(a)).stored).toBeGreaterThan(rewritten.named);
        switchTo(a);
        const pass = await storageLimit.runDropPass(a.capabilities, { limitBytes: 1e12, keptLocal: KEPT_LOCAL });
        const afterPass = await blobCounts(a);
        expect(afterPass.stored).toBe(afterPass.named);
        switchTo(a);
        expect(pass.before).toBe((await browserStorage.storedBytesUsage(a.capabilities)).storedBytes);

        await plant(a, 2);
        await rewrite(a, "n2", 1);
        expect((await blobCounts(a)).stored).toBeGreaterThan(afterPass.named);
        switchTo(a);
        await schedule.tick();
        const afterTick = await blobCounts(a);
        expect(afterTick.stored).toBe(afterTick.named);
    });

    test("are collected by the tick at most once an hour, and before a pass whenever the total is over the limit", async () => {
        const { a, schedule } = await syncedEngine();
        await schedule.tick();
        await plant(a, 3);
        await rewrite(a, "n0", 1);
        switchTo(a);
        await schedule.tick();
        const waiting = await blobCounts(a);
        expect(waiting.stored).toBeGreaterThan(waiting.named);
        a.capabilities.datetime.advanceByDuration(fromMinutes(61));
        switchTo(a);
        await schedule.tick();
        const collected = await blobCounts(a);
        expect(collected.stored).toBe(collected.named);
        await plant(a, 3);
        await rewrite(a, "n1", 1);
        switchTo(a);
        const withGarbage = (await browserStorage.storedBytesUsage(a.capabilities)).storedBytes;
        await storageLimit.writeStorageLimit(a.capabilities, withGarbage - 1);
        expect(await schedule.tick()).toBeUndefined();
        const after = await blobCounts(a);
        expect(after.stored).toBe(after.named);
    });

    test("alone start no pass, and a pass that would only find them is not shown", async () => {
        const { a, schedule } = await syncedEngine();
        await plant(a, 6);
        await rewrite(a, "n0", 1);
        switchTo(a);
        const withGarbage = (await browserStorage.storedBytesUsage(a.capabilities)).storedBytes;
        await storageLimit.writeStorageLimit(a.capabilities, withGarbage - 1);
        expect(await schedule.tick()).toBeUndefined();
        const report = await schedule.report();
        expect(report.lastPass).toBeUndefined();
        expect(report.counted.storedBytes).toBeLessThan(withGarbage - 1);
    });

    test("a tick with nothing written since the last one opens no database", async () => {
        const { a, schedule } = await syncedEngine();
        await schedule.tick();
        const opens = jest.spyOn(a.capabilities.levelDatabase, "initialize");
        try {
            await schedule.tick();
            await schedule.afterSync(false);
            expect(opens).not.toHaveBeenCalled();
            // A write in this process makes the next tick open it again.
            await notes(a, ["n9"]);
            switchTo(a);
            opens.mockClear();
            await schedule.tick();
            expect(opens).toHaveBeenCalled();
        } finally {
            opens.mockRestore();
        }
    });
});

describe("the memory setting", () => {
    afterEach(() => { memoryCaps.applyMemoryCap(memoryCaps.DEFAULT_MEMORY_CAP_BYTES); });

    test("by default keeps what each cache kept before the setting existed", () => {
        expect(memoryCaps.memoryCapsOf(memoryCaps.DEFAULT_MEMORY_CAP_BYTES)).toEqual({
            capBytes: memoryCaps.DEFAULT_MEMORY_CAP_BYTES, retainedCopies: 4, segmentCache: 64, nodeCacheEntries: 10000,
            fetchedRangeBytes: 32000000,
        });
    });

    test("set low, caps the node cache, a synchronization's segments, and keeps one retained-state copy", () => {
        const fake = { shardDigests: new Map(), shardAccumulator: "acc" };
        const integrity = JSON.stringify([0, "acc"]);
        registry.keepRetainedState("db", "x", "scope", "cut", fake);
        expect(registry.peekRetainedState("db", "x", "scope", "cut", integrity)).toBe(fake);

        const caps = memoryCaps.applyMemoryCap(memoryCaps.MINIMUM_MEMORY_CAP_BYTES);
        expect(caps).toEqual({
            capBytes: 16000000, retainedCopies: 1, segmentCache: 8, nodeCacheEntries: 4000, fetchedRangeBytes: 4000000,
        });
        const cache = makeConcreteNodeCache();
        for (let i = 0; i < 5000; i += 1) cache.set(String(i), { output: String(i), inputs: [], computor: async () => undefined });
        expect(cache.size()).toBe(4000);
        registry.keepRetainedState("db", "x", "scope", "cut", fake);
        expect(registry.peekRetainedState("db", "x", "scope", "cut", integrity)).toBe(fake);
        // A second state takes the one place: the first is let go.
        registry.keepRetainedState("db2", "x", "scope", "cut", fake);
        expect(registry.peekRetainedState("db2", "x", "scope", "cut", integrity)).toBe(fake);
        expect(registry.peekRetainedState("db", "x", "scope", "cut", integrity)).toBeUndefined();
    });

    test("is kept in the working directory, applied when set, and refused below its minimum", async () => {
        const { a, schedule } = await syncedEngine();
        expect((await schedule.memory()).capBytes).toBe(memoryCaps.DEFAULT_MEMORY_CAP_BYTES);
        expect(storageLimit.isInvalidMemoryCapError(await schedule.setMemoryCap(1000).catch((e) => e))).toBe(true);
        const caps = await schedule.setMemoryCap(20000000);
        expect(caps.nodeCacheEntries).toBe(5000);
        expect(memoryCaps.memoryCaps().nodeCacheEntries).toBe(5000);
        memoryCaps.applyMemoryCap(memoryCaps.DEFAULT_MEMORY_CAP_BYTES);
        const restarted = storageLimit.makeStorageLimitSchedule(a.capabilities, KEPT_LOCAL, NO_MERGE_RULES);
        expect((await restarted.applyMemoryCap()).capBytes).toBe(20000000);
        expect((await restarted.memory()).minimumBytes).toBe(memoryCaps.MINIMUM_MEMORY_CAP_BYTES);
    });
});
