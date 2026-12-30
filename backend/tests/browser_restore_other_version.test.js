/**
 * A restore link opened by a build of another version than the data it brings
 * (`docs/specs/skrynia-browser-runtime.md`, "An update is one switch"): the build that
 * joined restores the data as it is and does not migrate it, so no code runs on data at
 * another version; the open decision then migrates it as the update, and every entry
 * is there. A Node installation still migrates at start.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { openOrStay } = require("../src/browser/engine_open");
const generators = require("../src/generators");
const { isOtherVersionError } = require("../src/generators/interface/version_gate");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { entries, makeBrowserStorage, post, realWait, start, stop, switchTo, sync } = require("./browser_update_helpers");

jest.setTimeout(600000);

/** @param {*} engine @param {string} own @param {Array<string>} migrateFrom */
async function open(engine, own, migrateFrom) {
    switchTo(engine);
    return await openOrStay(engine.capabilities, { own, migrateFrom, wait: realWait, beforeOpen: engine.prepare });
}

/** The device name `engine` joined as. @param {*} engine */
async function deviceOf(engine) {
    switchTo(engine);
    const { store, settings } = await generators.skryniaSync.openJoinedTransport(engine.capabilities);
    await store.close();
    return settings.device;
}

describe("a restore link that brings data at another version", () => {
    test("is restored as it is, and migrated only as the update", async () => {
        const world = await makeSkryniaWorld();
        const lost = makeBrowserStorage("a");
        const a = await start(world, lost, "v-a");
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        await post(a, "note before the loss 1");
        await post(a, "note before the loss 2");
        await sync(a);
        const before = await entries(a);
        const device = await deviceOf(a);
        await stop(a);

        // A browser whose data was deleted opens the newest build, v-b, with no database.
        const fresh = makeBrowserStorage("a again");
        fresh.joined = true;
        let c = await start(world, fresh, "v-b");
        expect(await open(c, "v-b", [])).toEqual({ status: "open" });
        const restore = await world.invite("a again", { restoreFrom: device, browser: true });
        switchTo(c);
        await generators.skryniaSync.joinWithInvitationLink(c.capabilities, restore.link);
        const refused = await c.capabilities.interface.ensureInitialized().then(() => undefined, (error) => error);
        expect(isOtherVersionError(refused)).toBe(true);
        expect((await generators.readStoredVersion(c.capabilities)).version).toBe("v-a");
        // Nothing of v-b runs on it: a start asked again is refused too.
        expect(isOtherVersionError(await c.capabilities.interface.ensureInitialized().then(() => undefined, (error) => error))).toBe(true);
        await stop(c);

        // The starter starts again: v-b stays away from data at v-a, then migrates it.
        c = await start(world, fresh, "v-b");
        switchTo(c);
        expect((await generators.readStoredVersion(c.capabilities)).version).toBe("v-a");
        expect(await open(c, "v-b", [])).toEqual({ status: "stayed", storedVersion: "v-a", reason: "other-version", detail: "" });
        expect(await open(c, "v-b", ["v-a"])).toEqual({ status: "open" });
        expect(await c.capabilities.interface._database.getGlobalVersion()).toBe("v-b");
        expect(await entries(c)).toEqual(before);
        await post(c, "note after the update");
        expect(await entries(c)).toEqual([...before, "note after the update"].sort());
        await stop(c);
    });

    test("at the build's own version opens as it is", async () => {
        const world = await makeSkryniaWorld();
        const lost = makeBrowserStorage("a");
        const a = await start(world, lost, "v-a");
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        await post(a, "note kept");
        await sync(a);
        const device = await deviceOf(a);
        await stop(a);

        const fresh = makeBrowserStorage("a again");
        fresh.joined = true;
        const c = await start(world, fresh, "v-a");
        expect(await open(c, "v-a", [])).toEqual({ status: "open" });
        const restore = await world.invite("a again", { restoreFrom: device, browser: true });
        switchTo(c);
        await generators.skryniaSync.joinWithInvitationLink(c.capabilities, restore.link);
        await c.capabilities.interface.ensureInitialized();
        expect(await entries(c)).toEqual(["note kept"]);
        await stop(c);
    });
});
