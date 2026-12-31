/**
 * A restore link opened by a build of another version than the data it brings
 * (`docs/specs/skrynia-browser-runtime.md`, "An update is one switch"): the build that
 * joined restores nothing, as restoring computes the database with the build's own
 * code; its open decision answers the version the link's data is at, so the starter
 * opens that version's build, which restores it; the open decision then migrates it as
 * the update, and every entry is there. No other build restores it, even one asked to
 * migrate from that version, and the data stays on vau.place. A Node installation still
 * migrates at start.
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
const { entries, goOffline, makeBrowserStorage, post, realWait, start, stop, switchTo, sync } = require("./browser_update_helpers");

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

/** A device at `version` with two entries synced, and its entries and folder. @param {*} world @param {string} version */
async function lostDevice(world, version) {
    const a = await start(world, makeBrowserStorage("a"), version);
    expect(await open(a, version, [])).toEqual({ status: "open" });
    await post(a, "note before the loss 1");
    await post(a, "note before the loss 2");
    await sync(a);
    const before = await entries(a);
    const device = await deviceOf(a);
    await stop(a);
    return { before, device };
}

/** A fresh browser at `version` that joined `world` with a restore link for `device`. @param {*} world @param {*} device @param {string} version */
async function joinedFresh(world, device, version) {
    const fresh = makeBrowserStorage("a again");
    fresh.joined = true;
    const c = await start(world, fresh, version);
    expect(await open(c, version, [])).toEqual({ status: "open" });
    const restore = await world.invite("a again", { restoreFrom: device, browser: true });
    switchTo(c);
    await generators.skryniaSync.joinWithInvitationLink(c.capabilities, restore.link);
    return { fresh, c };
}

describe("a restore link that brings data at another version", () => {
    test("is restored by the build of that version, and migrated only as the update", async () => {
        const world = await makeSkryniaWorld();
        const { before, device } = await lostDevice(world, "v-a");

        // A browser whose data was deleted opens the newest build, v-b, with no database.
        const { fresh, c: joined } = await joinedFresh(world, device, "v-b");
        const refused = await joined.capabilities.interface.ensureInitialized().then(() => undefined, (error) => error);
        expect(isOtherVersionError(refused)).toBe(true);
        // v-b wrote nothing: there is still no database.
        expect((await generators.readStoredVersion(joined.capabilities)).version).toBe(undefined);
        await stop(joined);

        // The starter starts again: v-b stays away, naming the version the link's data is at.
        let c = await start(world, fresh, "v-b");
        expect(await open(c, "v-b", [])).toEqual({ status: "stayed", storedVersion: "v-a", reason: "other-version", detail: "", fromLink: true });
        expect((await generators.readStoredVersion(c.capabilities)).version).toBe(undefined);
        await stop(c);

        // v-a's build opens and restores it with its own code.
        c = await start(world, fresh, "v-a");
        expect(await open(c, "v-a", [])).toEqual({ status: "open" });
        await c.capabilities.interface.ensureInitialized();
        expect(await c.capabilities.interface._database.getGlobalVersion()).toBe("v-a");
        expect(await entries(c)).toEqual(before);
        await stop(c);

        // Then v-b migrates it as the update.
        c = await start(world, fresh, "v-b");
        expect(await open(c, "v-b", [])).toEqual({ status: "stayed", storedVersion: "v-a", reason: "other-version", detail: "" });
        expect(await open(c, "v-b", ["v-a"])).toEqual({ status: "open" });
        expect(await c.capabilities.interface._database.getGlobalVersion()).toBe("v-b");
        expect(await entries(c)).toEqual(before);
        await post(c, "note after the update");
        expect(await entries(c)).toEqual([...before, "note after the update"].sort());
        await stop(c);
    });

    test("is never restored by another build, even one asked to migrate from its version", async () => {
        const world = await makeSkryniaWorld();
        const { before, device } = await lostDevice(world, "v-a");
        const { fresh, c: joined } = await joinedFresh(world, device, "v-b");
        await stop(joined);

        // Asked to migrate from v-a, v-b still stays away and writes nothing.
        let c = await start(world, fresh, "v-b");
        expect(await open(c, "v-b", ["v-a"])).toEqual({ status: "stayed", storedVersion: "v-a", reason: "other-version", detail: "", fromLink: true });
        const refused = await c.capabilities.interface.ensureInitialized({ migrateFrom: ["v-a"] }).then(() => undefined, (error) => error);
        expect(isOtherVersionError(refused)).toBe(true);
        expect((await generators.readStoredVersion(c.capabilities)).version).toBe(undefined);
        await stop(c);

        // The data stays on vau.place: v-a's build still restores every entry.
        c = await start(world, fresh, "v-a");
        expect(await open(c, "v-a", [])).toEqual({ status: "open" });
        await c.capabilities.interface.ensureInitialized();
        expect(await entries(c)).toEqual(before);
        await stop(c);
    });

    test("with vau.place out of reach, the open goes on and the restore waits", async () => {
        const world = await makeSkryniaWorld();
        const { device } = await lostDevice(world, "v-a");
        const { fresh, c: joined } = await joinedFresh(world, device, "v-b");
        await stop(joined);

        const c = await start(world, fresh, "v-b");
        goOffline(c);
        expect(await open(c, "v-b", [])).toEqual({ status: "open" });
        await expect(c.capabilities.interface.ensureInitialized()).rejects.toThrow();
        expect((await generators.readStoredVersion(c.capabilities)).version).toBe(undefined);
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
