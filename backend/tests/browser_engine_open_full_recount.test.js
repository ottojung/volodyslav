/**
 * A browser whose storage filled while it saved (`docs/specs/skrynia-browser-runtime.md`,
 * "An update is one switch"): a save the storage refused leaves the byte count's recount
 * marker, so the next open counts every row again. With the storage still full, that
 * count cannot be written: the stored version is read with no write at all, and the
 * data's build opens with the count in memory and lists every entry. Once there is room
 * the count is written again and the marker goes.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { openOrStay } = require("../src/browser/engine_open");
const { readStoredVersion } = require("../src/generators");
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { RECOUNT_KEY } = require("../src/generators/incremental_graph/database/stored_bytes");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { entries, goOffline, makeBrowserStorage, post, realWait, save, start, stop, switchTo } = require("./browser_update_helpers");

jest.setTimeout(600000);

/** @param {*} engine @param {string} own */
async function open(engine, own) {
    switchTo(engine);
    return await openOrStay(engine.capabilities, { own, migrateFrom: [], wait: realWait, beforeOpen: engine.prepare });
}

/** Whether the recount marker is on disk, read with nothing written. @param {*} engine */
async function recountMarked(engine) {
    switchTo(engine);
    const database = await getRootDatabase(engine.capabilities, { plainRead: true });
    try {
        const value = await database.db.get(RECOUNT_KEY, { keyEncoding: "utf8", valueEncoding: "utf8" });
        return value !== undefined;
    } finally {
        await database.close();
    }
}

describe("a browser whose storage filled during a save", () => {
    test("opens the data's build with the storage still full, though its byte count must be recounted", async () => {
        const world = await makeSkryniaWorld();
        const browser = makeBrowserStorage("a");
        let a = await start(world, browser, "v-a");
        expect(await open(a, "v-a")).toEqual({ status: "open" });
        await post(a, "note one");
        await post(a, "note two");
        const before = await entries(a);

        // Nearly full: the entry is refused, the marker its refusal leaves is not.
        browser.full = { addingMoreThan: 2000 };
        const refused = await save(a, "a long note ".repeat(1000));
        expect(refused.status).toBe(507);
        await stop(a);
        expect(await recountMarked(a)).toBe(true);

        browser.full = true;
        a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await readStoredVersion(a.capabilities)).toEqual({ version: "v-a", droppedJournal: false });
        expect(await open(a, "v-a")).toEqual({ status: "open" });
        expect(await entries(a)).toEqual(before);
        expect((await save(a, "note three")).status).toBe(507);
        await stop(a);
        expect(await recountMarked(a)).toBe(true);

        browser.full = false;
        a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await open(a, "v-a")).toEqual({ status: "open" });
        await post(a, "note three");
        expect(await entries(a)).toEqual([...before, "note three"].sort());
        await stop(a);
        expect(await recountMarked(a)).toBe(false);
    });
});
