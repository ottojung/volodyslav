/**
 * The drop pass of a browser engine (`docs/specs/skrynia-local-storage-limit.md`,
 * "What gets dropped, and when", "Access times", "When things go wrong"): it drops the
 * highest score first down to 90% of the limit, leaves alone what was just fetched,
 * keeps access times across a restart and loses only unwritten ones in a crash, drops
 * nothing offline, stops when the cache folder stays full after its cleanup, and never
 * runs inside an entry save.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { browserStorage, createIncrementalGraph, skryniaSync, storageLimit, valueCache } = require("../src/generators/incremental_graph");
const { accessTimes } = require("../src/generators/incremental_graph/database");
const skrynia = require("../src/skrynia");
const { decodeFrame, encodeFrame, PROTOCOL_VERSION } = require("../src/skrynia/frame");
const { GrantTransportError } = require("../src/skrynia/errors");
const { holidayActivity } = require("../src/generators/incremental_graph/lock");
const { fromDays, fromMinutes } = require("../src/datetime/duration");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const {
    KEPT_LOCAL, bytesOf, capture, dropPass, openBrowser, requestAsset, sync, switchTo, withDb, withGraph,
} = require("./storage_limit_helpers");

jest.setTimeout(600000);

/** Value sizes by node argument; 6000 when not named. */
const SIZES = {};

const NODE_DEFS = [{
    output: "note(x)", inputs: [],
    computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]) + ":" + "n".repeat(SIZES[b[0]] ?? 6000) }),
    isDeterministic: false, hasSideEffects: false,
}];

/** @param {*} engine @param {Array<string>} names */
async function readNotes(engine, names) {
    await withGraph(engine, NODE_DEFS, async (graph) => { for (const name of names) await graph.pull("note", [name]); });
}

/** The blob hash of each note's value. @param {*} engine @param {Array<string>} names */
async function noteHashes(engine, names) {
    return await withDb(engine, async (db) => {
        const lookup = await db.loadIdentifierLookupForReplica(db.currentReplicaName());
        /** @type {Record<string, string>} */
        const out = {};
        for (const [sha, rows] of await db.browserStorage().valueRowsByBlob()) {
            for (const row of rows) {
                const key = String(lookup.idToKey.get(row.identifier));
                for (const name of names) if (key.includes(JSON.stringify(name))) out[name] = sha;
            }
        }
        return out;
    });
}

/** Whether each blob is stored locally. @param {*} engine @param {Record<string, string>} hashes */
async function stored(engine, hashes) {
    return await withDb(engine, async (db) => {
        const blobs = db.browserStorage().storedBlobs();
        return Object.fromEntries(Object.entries(hashes).map(([name, sha]) => [name, blobs.has(sha)]));
    });
}

/** The exact count, recounted as a pass recounts a drifted one. @param {*} engine */
async function total(engine) {
    await withDb(engine, async (db) => { await db.browserStorage()?.recount(); });
    switchTo(engine);
    return (await browserStorage.storedBytesUsage(engine.capabilities)).storedBytes;
}

/** A limit whose 90% is `target`. @param {number} target */
function limitFor(target) {
    return Math.ceil(target / storageLimit.TARGET_SHARE) + 1;
}

/** @param {*} engine @param {string} relative */
function isDropped(engine, relative) {
    return engine.vfs.droppedContents("/vy/assets/" + relative) !== undefined;
}

/** Write the access times in memory out. @param {*} engine */
async function writeOut(engine) {
    await withDb(engine, async (db) => { await db.browserStorage().writeAccessRows([]); });
}

/** @param {*} engine */
async function accessTable(engine) {
    return await withDb(engine, async (db) => db.browserStorage().readAccessTimes());
}

/** A new engine run on the same storage: the times in memory are gone. @param {*} engine */
function restart(engine) {
    engine.capabilities.levelDatabase = { ...engine.capabilities.levelDatabase };
    accessTimes.accessTimesOf(engine.capabilities);
}

const OLD = "2024-01/01/e1/old.jpg";
const NEW = "2024-01/31/e2/new.jpg";
const SMALL = ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"];

describe("the order a pass drops in", () => {
    test("a big old photo goes first, then the big recent one, then small values by score", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1000);
        await capture(a, OLD, bytesOf(300000, 1));
        await readNotes(a, SMALL);
        await sync(a);
        expect((await requestAsset(a, OLD)).status).toBe(200);
        await readNotes(a, SMALL);
        await writeOut(a);

        a.capabilities.datetime.advanceByDuration(fromDays(30));
        await capture(a, NEW, bytesOf(300000, 2));
        // Media is uploaded with the next publish, which an entry's records make.
        await readNotes(a, ["e2"]);
        await sync(a);
        expect((await requestAsset(a, NEW)).status).toBe(200);
        const hashes = await noteHashes(a, SMALL);

        const before = await total(a);
        const first = await dropPass(a, limitFor(before - 290000));
        expect(first).toMatchObject({ before, stopped: undefined, dropped: { media: { count: 1 }, value: { count: 0 } } });
        expect([isDropped(a, OLD), isDropped(a, NEW)]).toEqual([true, false]);
        expect(first.after).toBeLessThanOrEqual(Math.floor(first.limitBytes * storageLimit.TARGET_SHARE));

        a.capabilities.datetime.advanceByDuration(fromMinutes(10));
        const now = await total(a);
        const second = await dropPass(a, limitFor(now - 300000 - 2 * 6100));
        expect(second.dropped.media.count).toBe(1);
        expect(isDropped(a, NEW)).toBe(true);
        expect(second.dropped.value.count).toBeGreaterThanOrEqual(1);
        expect(Object.values(await stored(a, hashes)).filter((kept) => !kept).length).toBe(second.dropped.value.count);
    });
});

describe("protection after a fetch", () => {
    test("a photo fetched now stays, even as the biggest and oldest; past a quarter of the limit the oldest fetch lapses", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1100);
        const photos = ["2024-01/01/e1/a.jpg", "2024-01/01/e2/b.jpg"];
        for (const [i, photo] of photos.entries()) await capture(a, photo, bytesOf(50000, 10 + i));
        for (const name of SMALL) SIZES[name] = 20000;
        await readNotes(a, SMALL);
        await sync(a);
        a.capabilities.datetime.advanceByDuration(fromDays(30));
        switchTo(a);
        for (const photo of photos) expect(await valueCache.dropMediaContents(a.capabilities, photo)).toEqual({ status: "dropped" });

        // The first photo comes back for an element request; untouched for a month, it scores highest.
        expect((await requestAsset(a, photos[0])).status).toBe(200);
        expect(isDropped(a, photos[0])).toBe(false);
        const values = await noteHashes(a, SMALL);
        a.capabilities.datetime.advanceByDuration(fromMinutes(10));
        const now = await total(a);
        expect(now - 1).toBeGreaterThanOrEqual(4 * 50000);
        const pass = await dropPass(a, now - 1);
        expect(pass.protectedBytes).toBe(50000);
        expect(isDropped(a, photos[0])).toBe(false);
        expect(pass.dropped.value.count).toBeGreaterThanOrEqual(1);
        expect(Object.values(await stored(a, values)).includes(false)).toBe(true);

        // Both photos fetched: a quarter of the limit holds one, and the older fetch lapses.
        a.capabilities.datetime.advanceByDuration(fromMinutes(10));
        expect((await requestAsset(a, photos[1])).status).toBe(200);
        a.capabilities.datetime.advanceByDuration(fromMinutes(10));
        expect(await total(a)).toBeGreaterThan(4 * 50000);
        const lapsed = await dropPass(a, 4 * 50000);
        expect(lapsed.protectedBytes).toBe(50000);
        expect(isDropped(a, photos[1])).toBe(false);
        for (const name of SMALL) delete SIZES[name];
    });
});

describe("a photo the assets route fetches back", () => {
    test("is written back under the exclusive lock, pinned while it comes back, and its fetch recorded", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1150);
        const photo = bytesOf(40000, 9);
        await capture(a, OLD, photo);
        await readNotes(a, ["s0"]);
        await sync(a);
        switchTo(a);
        expect(await valueCache.dropMediaContents(a.capabilities, OLD)).toEqual({ status: "dropped" });
        const sha = a.vfs.droppedContents("/vy/assets/" + OLD).sha256;
        /** @type {() => void} */
        let open = () => undefined;
        const gate = new Promise((resolve) => { open = resolve; });
        let entered = false;
        const held = holidayActivity(a.capabilities.sleeper, async () => { entered = true; await gate; });
        while (!entered) await new Promise((resolve) => setTimeout(resolve, 20));
        let answered = false;
        const answer = requestAsset(a, OLD).then((response) => { answered = true; return response; });
        while (!valueCache.isCacheItemPinned(sha)) await new Promise((resolve) => setTimeout(resolve, 20));
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(answered).toBe(false);
        expect(isDropped(a, OLD)).toBe(true);
        open();
        await held;
        const response = await answer;
        expect(response.status).toBe(200);
        expect(new Uint8Array(response.body)).toEqual(photo);
        expect(valueCache.isCacheItemPinned(sha)).toBe(false);
        const fetchedAt = accessTimes.accessTimesOf(a.capabilities).fetchedSinceStartup.get(accessTimes.mediaItemName(OLD));
        expect(fetchedAt).toBe(a.capabilities.datetime.now().toMillis());
        // A limit of one byte leaves no room for protection: a quarter of it holds nothing.
        const pass = await dropPass(a, 1);
        expect(pass.protectedBytes).toBe(0);
        expect(isDropped(a, OLD)).toBe(true);
    });
});

describe("access times", () => {
    test("survive a restart once written; a crash loses only unwritten ones, and what was used since startup stays", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1200);
        SIZES.big = 20000;
        const names = ["s0", "s1", "big", "s3"];
        await readNotes(a, names);
        await sync(a);
        const hashes = await noteHashes(a, names);
        await readNotes(a, ["s0", "s1", "big"]);
        await writeOut(a);
        const today = accessTimes.dayOfMillis(a.capabilities.datetime.now().toMillis());
        restart(a);
        const written = await accessTable(a);
        for (const name of ["s0", "s1", "big"]) expect(written.used.get(accessTimes.valueItemName(hashes[name]))).toBe(today);
        // s3 has no time, as an item new since the last write-out has none.
        await withDb(a, async (db) => { await db.browserStorage().writeAccessRows(accessTimes.forgetRows(accessTimes.valueItemName(hashes.s3))); });
        expect((await accessTable(a)).used.has(accessTimes.valueItemName(hashes.s3))).toBe(false);

        // Ten days on, s1 is used and the engine stops before the time is written.
        a.capabilities.datetime.advanceByDuration(fromDays(10));
        accessTimes.accessTimesOf(a.capabilities).touch(accessTimes.valueItemName(hashes.s1));
        restart(a);
        // After the restart, the big value is used: its time is in memory only.
        await readNotes(a, ["big"]);
        const now = await total(a);
        const pass = await dropPass(a, limitFor(now - 2 * 6100));
        expect(pass.dropped.value.count).toBe(2);
        // s0 and s1 kept their time of ten days ago; big was used since startup; s3 counts as first seen.
        expect(await stored(a, hashes)).toEqual({ s0: false, s1: false, big: true, s3: true });
        const after = await accessTable(a);
        expect(after.used.get(accessTimes.valueItemName(hashes.s3))).toBe(today + 10);
        delete SIZES.big;
    });
});

describe("when the pass cannot upload", () => {
    test("offline: nothing is dropped and the result says why", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1300);
        await capture(a, OLD, bytesOf(30000, 3));
        await readNotes(a, SMALL);
        await sync(a);
        const post = jest.fn().mockRejectedValue(new GrantTransportError("offline"));
        a.capabilities.grantTransport = { post, reachable: () => false };
        const before = await total(a);
        const pass = await dropPass(a, 1);
        expect(pass).toMatchObject({ before, after: before, stopped: "offline", refused: 0 });
        expect(pass.dropped).toEqual({ value: { count: 0, bytes: 0 }, journal: { count: 0, bytes: 0 }, media: { count: 0, bytes: 0 } });
        expect(post).not.toHaveBeenCalled();
        expect(isDropped(a, OLD)).toBe(false);
    });

    test("cache folder full: the cleanup runs, the item is tried once more, and the pass stops", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1400);
        await readNotes(a, SMALL);
        await sync(a);
        switchTo(a);
        const { store, settings } = await skryniaSync.openJoinedTransport(a.capabilities);
        await store.close();
        const garbage = skrynia.cacheObjectKey(settings.root, settings.device, "ab".repeat(32), undefined);
        world.store.poke(garbage, "no stub names this");
        let creates = 0;
        const inner = world.store.transport;
        a.capabilities.grantTransport = {
            post: async (endpoint, body) => {
                const { header } = decodeFrame(body.subarray(32));
                if (header.op === "create" && String(header.key).includes("/c/")) {
                    creates += 1;
                    return encodeFrame({ v: PROTOCOL_VERSION, ok: false, error: "grant_quota_exceeded" }, undefined);
                }
                return await inner.post(endpoint, body);
            },
        };
        const before = await total(a);
        const pass = await dropPass(a, 1);
        expect(pass).toMatchObject({ before, after: before, stopped: "cache-full" });
        expect(creates).toBe(2);
        expect(world.store.peek(garbage)).toBeUndefined();
        expect(Object.values(await stored(a, await noteHashes(a, SMALL))).every((kept) => kept)).toBe(true);
    });
});

describe("a pass and an entry save", () => {
    test("an entry save while a pass holds the lock waits, and both finish", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1500);
        await readNotes(a, SMALL);
        await sync(a);
        await withDb(a, async (db) => {
            const graph = await createIncrementalGraph(a.capabilities, db, NODE_DEFS, valueCache.makeMissingDataSource(a.capabilities, db));
            const access = browserStorage.openDatabaseAccess(a.capabilities, db);
            const storage = db.browserStorage();
            const original = storage.deleteLocalBlob.bind(storage);
            /** @type {() => void} */
            let open = () => undefined;
            const gate = new Promise((resolve) => { open = resolve; });
            let held = false;
            jest.spyOn(storage, "deleteLocalBlob").mockImplementation(async (sha) => {
                held = true;
                await gate;
                return await original(sha);
            });
            await storage.recount();
            const before = (await browserStorage.storedBytesUsage(a.capabilities, access)).storedBytes;
            const pass = storageLimit.runDropPass(a.capabilities, { limitBytes: before - 1, keptLocal: KEPT_LOCAL, access });
            /** @type {unknown} */
            let ended = undefined;
            pass.then((result) => { ended = result; }, (error) => { ended = error; });
            while (!held && ended === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
            expect({ held, ended }).toEqual({ held: true, ended: undefined });
            let saved = false;
            const save = graph.pull("note", ["new"]).then((value) => { saved = true; return value; });
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(saved).toBe(false);
            open();
            const [result, value] = await Promise.all([pass, save]);
            expect(result.dropped.value.count).toBeGreaterThanOrEqual(1);
            expect(value).toEqual({ type: "entry_description", description: "new:" + "n".repeat(6000) });
        });
    });
});
