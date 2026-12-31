/**
 * A config, ontology or diary-summary save that a nearly full storage refuses
 * (`docs/specs/skrynia-browser-runtime.md`, "Storage full").
 *
 * Marking the node out of date is a small write, which goes through; the new value is
 * larger, and is refused. What the app shows afterwards is what was saved, also once
 * there is space again, as nothing saved the refused value.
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

describe("a config save the storage refuses", () => {
    test("leaves the config as it was saved, also once there is space and after a restart", async () => {
        const world = await makeSkryniaWorld();
        const browser = makeBrowserStorage("a");
        const engine = await start(world, browser, "v-a");
        goOffline(engine);
        switchTo(engine);
        expect(await openOrStay(engine.capabilities, { own: "v-a", migrateFrom: [], wait: realWait, beforeOpen: engine.prepare })).toEqual({ status: "open" });
        const saved = { help: "saved", shortcuts: [] };
        await setConfig(engine.capabilities, saved);
        // Room for the small write that marks the config out of date, none for the value.
        browser.full = { addingMoreThan: 8192 };
        const refused = await setConfig(engine.capabilities, { help: "x".repeat(50000), shortcuts: [] }).then(() => undefined, (error) => error);
        expect(isStorageFullError(refused)).toBe(true);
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
    });
});
