/**
 * A drop pass reaches the database and vau.place once for all its steps
 * (`docs/specs/skrynia-local-storage-limit.md`, "What gets dropped, and when", "As
 * built"): it opens the live database and the transport store once, and scans the value
 * stubs and loads each identifier map once, however many values it drops; and it opens
 * the database again only when another instance has moved what it read.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { browserStorage } = require("../src/generators/incremental_graph");
const valueBlobRows = require("../src/generators/incremental_graph/database/value_blob_rows");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { bytesOf, capture, dropPass, openBrowser, sync, switchTo, withDb, withGraph } = require("./storage_limit_helpers");

jest.setTimeout(600000);

const NODE_DEFS = [{
    output: "note(x)", inputs: [],
    computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]) + ":" + "n".repeat(6000) }),
    isDeterministic: false, hasSideEffects: false,
}];

const NOTES = Array.from({ length: 12 }, (_, i) => "n" + String(i));

describe("a drop pass", () => {
    test("opens the database and the transport once, and scans the value stubs once", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1000);
        await withGraph(a, NODE_DEFS, async (graph) => { for (const name of NOTES) await graph.pull("note", [name]); });
        await capture(a, "2024-01/01/e1/photo.jpg", bytesOf(50000, 1));
        await sync(a);
        const maps = jest.spyOn(Object.getPrototypeOf(await withDb(a, async (db) => db)), "loadIdentifierLookupForReplica");
        const opens = jest.spyOn(a.capabilities.levelDatabase, "initialize");
        const scans = jest.spyOn(valueBlobRows, "valueRowsByBlob");
        const oneBlob = jest.spyOn(valueBlobRows, "valueRowsNamingBlob");
        const result = await dropPass(a, 1);
        expect(result.dropped.value.count).toBeGreaterThanOrEqual(NOTES.length);
        expect(result.dropped.media.count).toBe(1);
        // The live database once, the transport store once.
        expect(opens).toHaveBeenCalledTimes(2);
        expect(scans).toHaveBeenCalledTimes(1);
        expect(oneBlob).not.toHaveBeenCalled();
        // Each replica's identifier map once, whatever the number of values.
        expect(maps.mock.calls.length).toBeLessThanOrEqual(2);
        for (const spy of [opens, scans, oneBlob, maps]) spy.mockRestore();
    });

    test("opens the database again at a step that finds the active replica moved", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1000);
        await withGraph(a, NODE_DEFS, async (graph) => { await graph.pull("note", ["n0"]); });
        await sync(a);
        switchTo(a);
        const pass = browserStorage.passDatabaseAccess(a.capabilities);
        try {
            const first = await pass.access(async (db) => {
                expect(await db.matchesStoredActiveReplica()).toBe(true);
                const leaving = db.currentReplicaName();
                // What another instance's synchronization would do: move the pointer.
                await db._rawPut("!_meta!current_replica", db.otherReplicaName());
                expect(await db.matchesStoredActiveReplica()).toBe(false);
                await db._rawPut("!_meta!current_replica", leaving);
                return db;
            });
            expect(await pass.access(async (db) => db)).toBe(first);
            const stale = jest.spyOn(first, "matchesStoredActiveReplica").mockResolvedValue(false);
            const second = await pass.access(async (db) => db);
            expect(second).not.toBe(first);
            expect(stale).toHaveBeenCalled();
        } finally {
            await pass.close();
        }
    });
});
