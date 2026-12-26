/**
 * A value whose current value record was dropped first, inside a Journal range, may be
 * dropped too (`docs/specs/skrynia-local-storage-limit.md`, "What may be dropped"):
 * its record's header stub and the blob's own bytes show that recovery rebuilds exactly
 * this blob, so it is as recoverable as a value whose record is stored. Once dropped,
 * each value reads back as it was, also when its own cache object is gone and recovery
 * has to read its record out of the dropped range. A Journal run both replicas hold is
 * one drop candidate whose bytes are both copies, since one drop frees both.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { browserStorage, journalCache, skryniaSync, valueCache } = require("../src/generators/incremental_graph");
const { fromDays } = require("../src/datetime/duration");
const { scenario, viewOf } = require("./storage_limit_scenario");
const { KEPT_LOCAL, switchTo, sync, withDb } = require("./storage_limit_helpers");

jest.setTimeout(1800000);

/** Drop every Journal run the engine may drop now. @param {*} engine */
async function dropJournal(engine) {
    switchTo(engine);
    let dropped = 0;
    for (const run of await journalCache.journalDropCandidates(engine.capabilities)) {
        const outcome = await journalCache.dropJournalRange(engine.capabilities, run.author, run.from, run.to);
        if (outcome.status === "dropped") dropped += 1;
    }
    return dropped;
}

/** The hashes of the blobs the engine stores. @param {*} engine */
async function storedBlobs(engine) {
    return await withDb(engine, async (db) => [...db.browserStorage().storedBlobs().keys()].sort());
}

/** @param {*} engine */
async function lost(engine) {
    switchTo(engine);
    const { store } = await skryniaSync.openJoinedTransport(engine.capabilities);
    try { return await valueCache.lostItems(store); } finally { await store.close(); }
}

describe("a Journal run both replicas hold", () => {
    test("is one candidate counting both copies, which one drop frees", async () => {
        const { a } = await scenario(undefined);
        a.capabilities.datetime.advanceByDuration(fromDays(2));
        switchTo(a);
        const runs = await journalCache.journalDropCandidates(a.capabilities);
        const names = runs.map((run) => run.author + "|" + String(run.from) + "|" + String(run.to));
        expect(new Set(names).size).toBe(names.length);
        const largest = [...runs].sort((x, y) => y.bytes - x.bytes)[0];
        const before = (await browserStorage.storedBytesUsage(a.capabilities)).storedBytes;
        const outcome = await journalCache.dropJournalRange(a.capabilities, largest.author, largest.from, largest.to);
        expect(outcome).toMatchObject({ status: "dropped", replicas: ["x", "y"] });
        const freed = before - (await browserStorage.storedBytesUsage(a.capabilities)).storedBytes;
        expect(freed).toBeGreaterThan(0.8 * largest.bytes);
        expect(freed).toBeLessThan(1.2 * largest.bytes);
    });
});

describe("a value whose record is dropped", () => {
    test("is dropped once its record's range is, and reads back as it was, also without its own cache object", async () => {
        const run = await scenario(undefined);
        const { a, b, world } = run;
        for (const engine of [a, b]) engine.capabilities.datetime.advanceByDuration(fromDays(2));
        // One more publish covers what `a` imported from `b` last; blobs no value names any more go.
        await sync(a);
        await withDb(a, async (db) => { await db.collectUnusedBlobs(); });
        const before = await viewOf(a, b);
        expect(await dropJournal(a)).toBeGreaterThan(0);

        const blobs = await storedBlobs(a);
        expect(blobs.length).toBeGreaterThan(2);
        switchTo(a);
        /** @type {Record<string, string>} */
        const outcomes = {};
        for (const sha256 of blobs) {
            const outcome = await valueCache.dropBlob(a.capabilities, sha256, KEPT_LOCAL);
            outcomes[sha256] = outcome.status === "dropped" ? "dropped" : outcome.reason;
        }
        expect(Object.values(outcomes).filter((outcome) => outcome !== "dropped")).toEqual([]);
        expect(await storedBlobs(a)).toEqual([]);

        // Every value and record reads back as before the drops.
        expect(await viewOf(a, b)).toEqual(before);
        const fetched = await storedBlobs(a);
        expect(fetched.length).toBeGreaterThan(2);

        // Dropped again, and their own cache objects gone: recovery reads each value's
        // record out of its dropped range and rebuilds the value from it.
        switchTo(a);
        for (const sha256 of fetched) expect(await valueCache.dropBlob(a.capabilities, sha256, KEPT_LOCAL)).toEqual({ status: "dropped" });
        for (const key of [...world.store.keys()]) {
            if (key.includes("/c/") && blobs.some((sha256) => key.endsWith(sha256))) world.store.drop(key);
        }
        a.capabilities.logger.logWarning.mockClear();
        expect(await viewOf(a, b)).toEqual(before);
        const rebuilt = a.capabilities.logger.logWarning.mock.calls
            .filter((call) => String(call[1]).includes("rebuilding it from its record")).map((call) => call[0].sha256);
        expect(rebuilt.length).toBeGreaterThan(0);
        expect(rebuilt.every((sha256) => fetched.includes(sha256))).toBe(true);
        expect(await lost(a)).toEqual([]);
    });
});
