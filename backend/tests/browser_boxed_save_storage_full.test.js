/**
 * A config, ontology or diary-summary save that a nearly full storage refuses
 * (`docs/specs/skrynia-browser-runtime.md`, "Storage full").
 *
 * Marking the node out of date is a small write, which goes through; the new value is
 * larger, and is refused. What the app shows afterwards is what was saved, also once
 * there is space again, as nothing saved the refused value; so too when two refused
 * saves overlap.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { openOrStay } = require("../src/browser/engine_open");
const { getConfig, setConfig } = require("../src/config_api");
const { isStorageFullError } = require("../src/storage_full");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { goOffline, makeBrowserStorage, realWait, start, stop, switchTo } = require("./browser_update_helpers");

jest.setTimeout(300000);

/** @param {Promise<void>} saving @returns {Promise<unknown>} */
function failureOf(saving) {
    return saving.then(() => undefined, (error) => error);
}

/** An opened engine, offline, with `saved` as its saved config. @param {*} world @param {*} browser @param {*} saved */
async function openWithSaved(world, browser, saved) {
    const engine = await start(world, browser, "v-a");
    goOffline(engine);
    switchTo(engine);
    expect(await openOrStay(engine.capabilities, { own: "v-a", migrateFrom: [], wait: realWait, beforeOpen: engine.prepare })).toEqual({ status: "open" });
    await setConfig(engine.capabilities, saved);
    return engine;
}

/**
 * The refused saves' marking of the config out of date went through, and what is shown
 * is `saved`, with the storage still full, once there is space, and after a restart.
 * @param {*} world @param {*} browser @param {*} engine @param {*} saved
 */
async function expectShownAsSaved(world, browser, engine, saved) {
    expect(await engine.capabilities.interface.getFreshness("config")).toBe("potentially-outdated");
    expect(await getConfig(engine.capabilities)).toEqual(saved);
    browser.full = false;
    expect(await getConfig(engine.capabilities)).toEqual(saved);
    await stop(engine);
    const again = await start(world, browser, "v-a");
    goOffline(again);
    switchTo(again);
    expect(await openOrStay(again.capabilities, { own: "v-a", migrateFrom: [], wait: realWait, beforeOpen: again.prepare })).toEqual({ status: "open" });
    expect(await getConfig(again.capabilities)).toEqual(saved);
    await stop(again);
}

describe("a config save the storage refuses", () => {
    test("leaves the config as it was saved, also once there is space and after a restart", async () => {
        const world = await makeSkryniaWorld();
        const browser = makeBrowserStorage("a");
        const saved = { help: "saved", shortcuts: [] };
        const engine = await openWithSaved(world, browser, saved);
        // Room for the small write that marks the config out of date, none for the value.
        browser.full = { addingMoreThan: 8192 };
        const refused = await failureOf(setConfig(engine.capabilities, { help: "x".repeat(50000), shortcuts: [] }));
        expect(isStorageFullError(refused)).toBe(true);
        await expectShownAsSaved(world, browser, engine, saved);
    });

    test("leaves the config as it was saved when two refused saves overlap", async () => {
        const world = await makeSkryniaWorld();
        const browser = makeBrowserStorage("a");
        const saved = { help: "saved", shortcuts: [] };
        const engine = await openWithSaved(world, browser, saved);
        browser.full = { addingMoreThan: 8192 };
        // The second save fills the box over the first one's value before either pull.
        // The second one is refused. The first is refused too, or, where the second's
        // refusal emptied the box before the first one's pull, that pull keeps what is
        // stored and writes no value; which of the two depends on the runtime's order.
        const failures = await Promise.all([
            failureOf(setConfig(engine.capabilities, { help: "y".repeat(50000), shortcuts: [] })),
            failureOf(setConfig(engine.capabilities, { help: "z".repeat(50000), shortcuts: [] })),
        ]);
        expect(isStorageFullError(failures[1])).toBe(true);
        expect(failures[0] === undefined || isStorageFullError(failures[0])).toBe(true);
        await expectShownAsSaved(world, browser, engine, saved);
    });
});
