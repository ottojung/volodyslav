/**
 * A change to a list the graph has not worked out yet, on a full storage
 * (`docs/specs/skrynia-browser-runtime.md`, "Storage full").
 *
 * The first save on a fresh database merges into the entry list before the list has a
 * value, and the first delete or restore merges into the set of deleted entries before
 * it has one. A full storage refuses the write that would give the list its first
 * value; the request answers 507 in plain words, as every refused write does, and
 * goes through once there is space.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { openOrStay } = require("../src/browser/engine_open");
const { STORAGE_FULL_MESSAGE } = require("../src/storage_full");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { entries, goOffline, makeBrowserStorage, realWait, save, start, stop, switchTo } = require("./browser_update_helpers");

jest.setTimeout(300000);

const STORAGE_FULL = { status: 507, body: { error: STORAGE_FULL_MESSAGE, storageFull: true } };

/** @param {*} answer */
function answered(answer) {
    return { status: answer.status, body: JSON.parse(new TextDecoder().decode(answer.body)) };
}

/** @param {*} engine @param {"DELETE" | "POST"} method @param {string} url */
async function call(engine, method, url) {
    switchTo(engine);
    return answered(await engine.app.handle({ method, url, headers: {} }));
}

/** A fresh browser's engine, opened, with vau.place out of reach. */
async function freshEngine() {
    const world = await makeSkryniaWorld();
    const browser = makeBrowserStorage("a");
    const engine = await start(world, browser, "v-a");
    goOffline(engine);
    switchTo(engine);
    expect(await openOrStay(engine.capabilities, { own: "v-a", migrateFrom: [], wait: realWait, beforeOpen: engine.prepare })).toEqual({ status: "open" });
    return { browser, engine };
}

describe("a first change to a list on a full storage", () => {
    test("the first save answers 507 in plain words, and saves once there is space", async () => {
        const { browser, engine } = await freshEngine();
        browser.full = true;
        expect(answered(await save(engine, "note while full"))).toEqual(STORAGE_FULL);
        browser.full = false;
        expect((await save(engine, "note after space")).status).toBe(201);
        expect(await entries(engine)).toEqual(["note after space"]);
        await stop(engine);
    });

    test("the first delete answers 507 in plain words, and delete and restore go through once there is space", async () => {
        const { browser, engine } = await freshEngine();
        const saved = answered(await save(engine, "a note"));
        expect(saved.status).toBe(201);
        const id = saved.body.entry.id;
        browser.full = true;
        expect(await call(engine, "DELETE", `/api/entries?id=${id}`)).toEqual(STORAGE_FULL);
        // Nothing was deleted, so there is nothing to restore.
        expect(await call(engine, "POST", `/api/entries/restore?id=${id}`)).toEqual({ status: 404, body: { error: "Deleted entry not found" } });
        browser.full = false;
        expect(await call(engine, "DELETE", `/api/entries?id=${id}`)).toEqual({ status: 200, body: { success: true } });
        expect(await entries(engine)).toEqual([]);
        browser.full = true;
        expect(await call(engine, "POST", `/api/entries/restore?id=${id}`)).toEqual(STORAGE_FULL);
        browser.full = false;
        expect((await call(engine, "POST", `/api/entries/restore?id=${id}`)).status).toBe(200);
        expect(await entries(engine)).toEqual(["a note"]);
        await stop(engine);
    });
});
