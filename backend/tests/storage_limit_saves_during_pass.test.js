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

describe("saves during a drop pass", () => {
    test("leave no blob nothing names, and the pass's totals are what is stored", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1000);
        const names = Array.from({ length: 12 }, (_, i) => "n" + String(i));
        await withGraph(a, NODE_DEFS, async (graph) => { for (const name of [...names, "w"]) await graph.pull("note", [name]); });
        await sync(a);
        await withDb(a, async (db) => {
            const graph = await createIncrementalGraph(a.capabilities, db, NODE_DEFS, valueCache.makeMissingDataSource(a.capabilities, db));
            const access = browserStorage.openDatabaseAccess(a.capabilities, db);
            const stored = (await browserStorage.storedBytesUsage(a.capabilities, access)).storedBytes;
            // The pass's first upload waits, with no lock held, until every save is done.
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
                const pass = storageLimit.runDropPass(a.capabilities, { limitBytes: Math.floor(stored / 2), keptLocal: KEPT_LOCAL, access });
                while (!uploading) await new Promise((resolve) => setTimeout(resolve, 20));
                for (let i = 0; i < 20; i += 1) {
                    VERSIONS["w"] = (VERSIONS["w"] ?? 0) + 1;
                    await graph.invalidate("note", ["w"]);
                    await graph.pull("note", ["w"]);
                }
                open();
                const result = await pass;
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
            } finally {
                spy.mockRestore();
            }
        });
    });
});
