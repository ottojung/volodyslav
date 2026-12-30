/**
 * An update that fills the browser's storage during its migration
 * (`docs/specs/skrynia-browser-runtime.md`, "An update is one switch", rule 2).
 *
 * `v-b` migrates a database of `v-a`, and the storage fills up halfway through building
 * the new version in the inactive replica. The update fails before its switch; the
 * old build then opens the data with no write of its own, lists every entry, refuses a
 * save in plain words while the storage is full, and saves once there is space. What
 * the failed update built is cleared, as it is the space the browser lacks; where the
 * storage refuses even that, the old build still opens.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { openOrStay } = require("../src/browser/engine_open");
const { readStoredVersion } = require("../src/generators");
const { STORAGE_FULL_MESSAGE } = require("../src/storage_full");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { dump, entries, goOffline, inactiveRows, makeBrowserStorage, post, realWait, save, start, stop, switchTo, watchWrites } = require("./browser_update_helpers");

jest.setTimeout(600000);

/** @param {*} engine @param {string} own @param {Array<string>} migrateFrom */
async function open(engine, own, migrateFrom) {
    switchTo(engine);
    return await openOrStay(engine.capabilities, { own, migrateFrom, wait: realWait, beforeOpen: engine.prepare });
}

/** One browser with entries saved by `v-a`. */
async function savedByA() {
    const world = await makeSkryniaWorld();
    const browser = makeBrowserStorage("a");
    const a = await start(world, browser, "v-a");
    expect(await open(a, "v-a", [])).toEqual({ status: "open" });
    for (let i = 0; i < 6; i += 1) await post(a, `note entry ${i}`);
    const saved = await entries(a);
    await stop(a);
    return { world, browser, saved };
}

/** How many durable writes an update of `savedByA` makes before its switch. */
async function writesBeforeSwitch() {
    const { world, browser } = await savedByA();
    const b = await start(world, browser, "v-b");
    const control = watchWrites(b);
    expect(await open(b, "v-b", ["v-a"])).toEqual({ status: "open" });
    await stop(b);
    return control.pointerAt;
}

/**
 * Try the update of `browser` to `v-b`, with its storage full from its `fullAt`th write
 * on, as `full` says (`browser_update_helpers.js`).
 * @param {*} world
 * @param {*} browser
 * @param {number} fullAt
 * @param {true | { addingMoreThan: number }} full
 */
async function updateThatFills(world, browser, fullAt, full) {
    const b = await start(world, browser, "v-b");
    goOffline(b);
    const control = watchWrites(b);
    const initialize = b.capabilities.levelDatabase.initialize;
    b.capabilities.levelDatabase.initialize = (/** @type {string} */ databasePath) => {
        const level = initialize(databasePath);
        for (const method of ["batch", "put", "del", "clear"]) {
            const original = level[method].bind(level);
            level[method] = (/** @type {Array<*>} */ ...args) => {
                if (control.count + 1 >= fullAt) browser.full = full;
                return original(...args);
            };
        }
        return level;
    };
    const answer = await open(b, "v-b", ["v-a"]);
    await stop(b).catch(() => undefined);
    return { b, answer };
}

describe("an update that fills the storage halfway through its migration", () => {
    test("fails before its switch, clears what it built, and the old build opens, lists and saves", async () => {
        const pointerAt = await writesBeforeSwitch();
        expect(pointerAt).toBeGreaterThan(4);
        const { world, browser, saved } = await savedByA();
        const { b, answer } = await updateThatFills(world, browser, Math.floor(pointerAt / 2), { addingMoreThan: 2048 });
        expect(answer).toMatchObject({ status: "stayed", storedVersion: "v-a", reason: "storage-full" });
        expect((await readStoredVersion(b.capabilities)).version).toBe("v-a");
        expect(await inactiveRows(b)).toBe(0);

        // The storage is full again: the old build opens with no write of its own.
        browser.full = true;
        const a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        expect(await entries(a)).toEqual(saved);
        const refused = await save(a, "note while full");
        expect(refused.status).toBe(507);
        expect(JSON.parse(new TextDecoder().decode(refused.body))).toEqual({ error: STORAGE_FULL_MESSAGE, storageFull: true });

        // Space again: it saves, and the update goes through on its next try.
        browser.full = false;
        await post(a, "note after space");
        const kept = await entries(a);
        expect(kept).toEqual([...saved, "note after space"].sort());
        await stop(a);
        const again = await start(world, browser, "v-b");
        goOffline(again);
        expect(await open(again, "v-b", ["v-a"])).toEqual({ status: "open" });
        expect(await entries(again)).toEqual(kept);
        await stop(again);
    });

    test("where the storage refuses even the clear, the old build still opens and lists every entry", async () => {
        const pointerAt = await writesBeforeSwitch();
        const { world, browser, saved } = await savedByA();
        const { answer } = await updateThatFills(world, browser, Math.floor(pointerAt / 2), true);
        expect(answer).toMatchObject({ status: "stayed", storedVersion: "v-a", reason: "storage-full" });

        const a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        expect(await entries(a)).toEqual(saved);
        expect((await save(a, "note while full")).status).toBe(507);
        await stop(a);

        browser.full = false;
        const later = await start(world, browser, "v-a");
        goOffline(later);
        expect(await open(later, "v-a", [])).toEqual({ status: "open" });
        await post(later, "note after space");
        expect(await entries(later)).toEqual([...saved, "note after space"].sort());
        await stop(later);
    });

    test("a build that stays away for another version writes nothing, also on a full storage", async () => {
        const { world, browser, saved } = await savedByA();
        const before = await dump(await start(world, browser, "v-a"));
        browser.full = true;
        const c = await start(world, browser, "v-c");
        goOffline(c);
        expect(await open(c, "v-c", ["v-b"])).toEqual({ status: "stayed", storedVersion: "v-a", reason: "other-version", detail: "" });
        await stop(c);
        const a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        expect(await entries(a)).toEqual(saved);
        await stop(a);
        browser.full = false;
        expect(await dump(a)).toEqual(before);
    });
});
