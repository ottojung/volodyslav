/**
 * A browser update cuts over once (`docs/specs/skrynia-browser-runtime.md`, "An update
 * is one switch", rules every release keeps, 1): its migration moves the replica
 * pointer in one write, so no middle version is ever stored that no build opens.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { openOrStay } = require("../src/browser/engine_open");
const { readStoredVersion } = require("../src/generators");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { entries, makeBrowserStorage, post, realWait, start, stop, switchTo, watchWrites } = require("./browser_update_helpers");

jest.setTimeout(600000);

test("an update of a browser moves the replica pointer in one write", async () => {
    const world = await makeSkryniaWorld();
    const browser = makeBrowserStorage("a");
    const a = await start(world, browser, "v-a");
    for (let i = 0; i < 3; i += 1) await post(a, `note entry ${i}`);
    const saved = await entries(a);
    await stop(a);

    const b = await start(world, browser, "v-b");
    const control = watchWrites(b);
    switchTo(b);
    expect(await openOrStay(b.capabilities, { own: "v-b", migrateFrom: ["v-a"], wait: realWait, beforeOpen: async () => undefined })).toEqual({ status: "open" });
    control.counting = false;
    expect(control.pointerWrites).toBe(1);
    expect(await entries(b)).toEqual(saved);
    await stop(b);
    expect((await readStoredVersion(b.capabilities)).version).toBe("v-b");
});
