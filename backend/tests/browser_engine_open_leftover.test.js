/**
 * An update killed before its switch (`docs/specs/skrynia-browser-runtime.md`, "An
 * update is one switch"). Its target is the inactive replica, which after a
 * synchronization is the copy the pointer left, at the old version. The migration
 * writes the new version late, so a kill in its first phase leaves a half-built copy
 * still at the old version, and no faithful mirror. The next open by the data's build
 * clears it, at whichever version, so it holds no space and names no blob; every entry
 * is there, and the update then goes through.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { openOrStay } = require("../src/browser/engine_open");
const { readStoredVersion } = require("../src/generators");
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { entries, makeBrowserStorage, post, realWait, start, stop, switchTo, sync, watchWrites } = require("./browser_update_helpers");

jest.setTimeout(1800000);

/** @param {*} engine @param {string} own @param {Array<string>} migrateFrom */
async function open(engine, own, migrateFrom) {
    switchTo(engine);
    return await openOrStay(engine.capabilities, { own, migrateFrom, wait: realWait, beforeOpen: engine.prepare });
}

/**
 * A browser with entries saved by `v-a`, whose last synchronization imported another
 * browser's entry, so its inactive replica is the copy at `v-a` the pointer left.
 */
async function savedByA() {
    const world = await makeSkryniaWorld();
    const browser = makeBrowserStorage("a");
    const a = await start(world, browser, "v-a");
    const other = await start(world, makeBrowserStorage("b"), "v-a");
    await post(a, "note one");
    await sync(a);
    await post(other, "note from the other browser");
    await sync(other);
    await stop(other);
    await sync(a);
    await post(a, "note two");
    await post(a, "note three");
    const saved = await entries(a);
    await stop(a);
    return { world, browser, saved };
}

/**
 * The inactive replica's version, whether it is the faithful mirror the pointer left,
 * and its rows, read with nothing written.
 * @param {*} engine
 */
async function inactiveState(engine) {
    switchTo(engine);
    const database = await getRootDatabase(engine.capabilities, { plainRead: true });
    try {
        const inactive = database.otherReplicaName();
        const version = await database.schemaStorageForReplica(inactive).global.get("version");
        let rows = 0;
        for await (const key of database.replicaNamespaceSublevel(inactive).keys()) if (key !== undefined) rows += 1;
        return { version, faithful: await database.inactiveReplicaIsFaithful(), rows };
    } finally {
        await database.close();
    }
}

describe("an update killed before its switch", () => {
    test("leaves a half-built copy, at the old version early on, that the data's build clears at its next open", async () => {
        const clean = await savedByA();
        const measuring = await start(clean.world, clean.browser, "v-b");
        const control = watchWrites(measuring);
        expect(await open(measuring, "v-b", ["v-a"])).toEqual({ status: "open" });
        control.counting = false;
        await stop(measuring);
        const { pointerAt } = control;
        expect(pointerAt).toBeGreaterThan(2);

        const leftAtOldVersion = [];
        for (let crashAt = 1; crashAt < pointerAt; crashAt += 1) {
            const { world, browser, saved } = await savedByA();
            const crashing = await start(world, browser, "v-b");
            // From the kill on, nothing is written: not even the failed update's own clear.
            Object.assign(watchWrites(crashing), { crashAt });
            await open(crashing, "v-b", ["v-a"]).catch((error) => error);
            await stop(crashing).catch(() => undefined);
            const peek = await start(world, browser, "v-a");
            switchTo(peek);
            // A browser's writes vary a little in number: a kill after the switch is
            // `browser_engine_open_crash.test.js`'s.
            if ((await readStoredVersion(peek.capabilities)).version !== "v-a") continue;
            const left = await inactiveState(peek);
            if (!left.faithful && left.version === "v-a" && left.rows > 0) leftAtOldVersion.push(crashAt);

            const a = await start(world, browser, "v-a");
            expect(await open(a, "v-a", [])).toEqual({ status: "open" });
            expect(await entries(a)).toEqual(saved);
            await stop(a);
            // A kill before the migration's first write leaves the faithful mirror, kept.
            const after = await inactiveState(a);
            expect({ crashAt, kept: after.rows === 0 ? "nothing" : after.faithful ? "the mirror" : "a leftover" })
                .toEqual({ crashAt, kept: left.faithful ? "the mirror" : "nothing" });
            expect((await readStoredVersion(a.capabilities)).version).toBe("v-a");

            const b = await start(world, browser, "v-b");
            expect(await open(b, "v-b", ["v-a"])).toEqual({ status: "open" });
            expect(await entries(b)).toEqual(saved);
            await stop(b);
        }
        // The kills this is about: a half-built copy still at the old version.
        expect(leftAtOldVersion.length).toBeGreaterThan(0);
    });
});
