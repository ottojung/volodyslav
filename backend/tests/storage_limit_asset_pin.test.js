/**
 * A dropped photo an element asks for stays pinned until its response is sent
 * (`docs/specs/skrynia-local-storage-limit.md`, "Media"), so no drop pass drops it
 * again between its fetch and the read that serves it.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { valueCache } = require("../src/generators/incremental_graph");
const { fromDays } = require("../src/datetime/duration");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { bytesOf, capture, openBrowser, requestAsset, sync, switchTo, withGraph } = require("./storage_limit_helpers");

jest.setTimeout(600000);

const NODE_DEFS = [{
    output: "note(x)", inputs: [],
    computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]) }),
    isDeterministic: false, hasSideEffects: false,
}];

describe("the assets route", () => {
    test("holds a fetched photo's pin until the file is served", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1200);
        const photo = "2024-01/01/e1/a.jpg";
        await capture(a, photo, bytesOf(50000, 3));
        await withGraph(a, NODE_DEFS, async (graph) => { await graph.pull("note", ["n0"]); });
        await sync(a);
        a.capabilities.datetime.advanceByDuration(fromDays(30));
        switchTo(a);
        expect(await valueCache.dropMediaContents(a.capabilities, photo)).toEqual({ status: "dropped" });
        const { sha256 } = a.vfs.droppedContents("/vy/assets/" + photo);
        /** @type {Array<boolean>} */
        const pinnedAtRead = [];
        const read = a.vfs.promises.readFile;
        const spy = jest.spyOn(a.vfs.promises, "readFile").mockImplementation(async (...args) => {
            if (String(args[0]).endsWith(photo)) pinnedAtRead.push(valueCache.isCacheItemPinned(sha256));
            return await Reflect.apply(read, a.vfs.promises, args);
        });
        try {
            const response = await requestAsset(a, photo);
            expect(response.status).toBe(200);
            expect(response.body.length).toBe(50000);
        } finally {
            spy.mockRestore();
        }
        expect(pinnedAtRead.length).toBeGreaterThan(0);
        expect(pinnedAtRead[pinnedAtRead.length - 1]).toBe(true);
        expect(valueCache.isCacheItemPinned(sha256)).toBe(false);
    });
});
