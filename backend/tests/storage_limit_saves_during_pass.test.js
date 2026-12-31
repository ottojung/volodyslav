/**
 * Saves that run while a drop pass runs leave no blob behind, and the pass reports what
 * is stored (`docs/specs/skrynia-local-storage-limit.md`, "Where the bytes live
 * locally", "Cleaning up"). Before the write hook kept an index of which blob each row
 * names, every save left the value it replaced as garbage, nothing collected it while a
 * pass ran, and the pass's `after` counted it.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { browserStorage, createIncrementalGraph, storageLimit, valueCache } = require("../src/generators/incremental_graph");
const { measureStoredBytes } = require("../src/generators/incremental_graph/database/stored_bytes_recount");
const skrynia = require("../src/skrynia");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { KEPT_LOCAL, openBrowser, sync, withDb, withGraph } = require("./storage_limit_helpers");

jest.setTimeout(600000);

/** How often each note was rewritten, by name. */
const VERSIONS = {};

const NODE_DEFS = [{
    output: "note(x)", inputs: [],
    computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]) + ":" + String(VERSIONS[b[0]] ?? "") + "n".repeat(6000) }),
    isDeterministic: false, hasSideEffects: false,
}];

/** What a full read counts, and how many stored blobs no row names. @param {*} db */
async function measured(db) {
    const storage = db.browserStorage();
    const named = await storage.namedValueBlobs();
    const unnamed = [...storage.storedBlobs().keys()].filter((sha256) => !named.has(sha256)).length;
    const full = await measureStoredBytes(db.db);
    return { bytes: full.bytes, blobBytes: full.blobBytes, unnamed };
}

/**
 * Run a drop pass of `limitBytes` whose first upload waits, with no lock held, until
 * 20 saves of a 6 KB note have run.
 * @param {*} a
 * @param {*} db
 * @param {*} graph
 * @param {number} limitBytes
 */
async function passWithSavesDuring(a, db, graph, limitBytes) {
    /** @type {() => void} */
    let open = () => undefined;
    const gate = new Promise((resolve) => { open = resolve; });
    let uploading = false;
    const makeCacheFolder = skrynia.makeCacheFolder;
    const spy = jest.spyOn(skrynia, "makeCacheFolder").mockImplementation((...args) => {
        const folder = makeCacheFolder(...args);
        return { ...folder, put: async (bytes) => { uploading = true; await gate; return await folder.put(bytes); } };
    });
    try {
        const access = browserStorage.openDatabaseAccess(a.capabilities, db);
        let ended = false;
        const pass = storageLimit.runDropPass(a.capabilities, { limitBytes, keptLocal: KEPT_LOCAL, access })
            .finally(() => { ended = true; });
        while (!uploading && !ended) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(uploading).toBe(true);
        for (let i = 0; i < 20; i += 1) {
            VERSIONS["w"] = (VERSIONS["w"] ?? 0) + 1;
            await graph.invalidate("note", ["w"]);
            await graph.pull("note", ["w"]);
        }
        open();
        return await pass;
    } finally {
        spy.mockRestore();
    }
}

/** An engine with synced notes. */
async function syncedEngine() {
    const world = await makeSkryniaWorld();
    const a = await openBrowser(world, "a", 1000);
    const names = Array.from({ length: 12 }, (_, i) => "n" + String(i));
    await withGraph(a, NODE_DEFS, async (graph) => { for (const name of [...names, "w"]) await graph.pull("note", [name]); });
    await sync(a);
    return a;
}

describe("saves during a drop pass", () => {
    test("leave no blob nothing names, and the pass's totals are what is stored", async () => {
        const a = await syncedEngine();
        await withDb(a, async (db) => {
            const graph = await createIncrementalGraph(a.capabilities, db, NODE_DEFS, valueCache.makeMissingDataSource(a.capabilities, db));
            const stored = db.storedBytesUsage().storedBytes;
            const result = await passWithSavesDuring(a, db, graph, Math.floor(stored / 2));
            const after = await measured(db);
            const usage = db.storedBytesUsage();
            expect(after.unnamed).toBe(0);
            expect(result.dropped.value.count).toBeGreaterThan(0);
            // Nothing was written after the pass's last count, and it counted no garbage:
            // the blobs it counted are the blobs stored, and the rest is within the drift bound.
            expect(result.after).toBe(usage.storedBytes);
            expect(usage.blobBytes).toBe(after.blobBytes);
            expect(result.after - after.bytes).toBeLessThanOrEqual(usage.driftBytes);
            expect(result.after).toBeGreaterThanOrEqual(after.bytes);
        });
    });

    test("a pass whose estimate is met while saves add more says it runs again soon, not that nothing is left", async () => {
        const a = await syncedEngine();
        await withDb(a, async (db) => {
            const graph = await createIncrementalGraph(a.capabilities, db, NODE_DEFS, valueCache.makeMissingDataSource(a.capabilities, db));
            // Just over the limit, as a full count gives it (the pass recounts first).
            const result = await passWithSavesDuring(a, db, graph, (await measureStoredBytes(db.db)).bytes - 1);
            expect(result.after).toBeGreaterThan(result.limitBytes);
            expect(result.dropped.value.count + result.dropped.journal.count).toBeGreaterThan(0);
            expect(result.stopped).toBe("again-soon");
            const counts = { storedBytes: result.after, databaseBytes: result.after, fileBytes: 0, droppableBytes: 1, unsentBytes: 0, unsentKnown: true, floorBytes: 0 };
            expect(storageLimit.overReasons(result.limitBytes, counts, result, false)).toEqual(["again-soon"]);
        });
    });
});
