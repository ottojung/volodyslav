/**
 * A browser build's engine opens the database only by an explicit decision
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 *
 * Two releases, `v-a` and `v-b`, start on one browser's stored state. `v-b` may migrate
 * from `v-a`. Offline, or with vau.place not answering, it stays away and leaves every
 * row as it was, and `v-a` keeps opening and saving entries; online it migrates, and
 * every entry is there; `v-a` never opens the data at `v-b`.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { openDecision, openOrStay } = require("../src/browser/engine_open");
const { readStoredVersion } = require("../src/generators");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const {
    dropAll, dump, entries, goOffline, hang, inactiveRows, makeBrowserStorage, post, realWait, start, stop, switchTo, sync,
} = require("./browser_update_helpers");

jest.setTimeout(1800000);

/** @param {*} engine @param {string} own @param {Array<string>} migrateFrom */
async function open(engine, own, migrateFrom) {
    switchTo(engine);
    return await openOrStay(engine.capabilities, { own, migrateFrom, wait: realWait });
}

describe("openDecision", () => {
    test("opens with no database, or one at its own version", () => {
        expect(openDecision(undefined, "b", [])).toBe("open");
        expect(openDecision("b", "b", ["a"])).toBe("open");
    });
    test("migrates only from a version it is given", () => {
        expect(openDecision("a", "b", ["a"])).toBe("migrate");
        expect(openDecision("a", "b", [])).toBe("stay");
        expect(openDecision("c", "b", ["a"])).toBe("stay");
    });
});

describe("an engine that may migrate from the stored version", () => {
    test("stays away while vau.place is out of reach, and migrates once it is reachable", async () => {
        const world = await makeSkryniaWorld();
        const browser = makeBrowserStorage("a");
        let a = await start(world, browser, "v-a");
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        // Over a segment of records, so the first publish seals one, and its rows may
        // be dropped once later records follow.
        for (let i = 0; i < 8; i += 1) await post(a, `note entry ${i} ` + "word ".repeat(36000));
        await sync(a);
        await post(a, "note small 1");
        await post(a, "note small 2");
        await sync(a);
        const before = await entries(a);
        expect(before).toHaveLength(10);
        await stop(a);
        // A drop pass opens the database itself; Node's Level, unlike IndexedDB, holds
        // it for one handle at a time.
        a = await start(world, browser, "v-a");
        await dropAll(a);
        await stop(a);
        expect(await readStoredVersion(a.capabilities)).toEqual({ version: "v-a", droppedJournal: true });
        const rows = await dump(a);

        // Offline: v-b stays, and writes nothing.
        let b = await start(world, browser, "v-b");
        goOffline(b);
        expect(await open(b, "v-b", ["v-a"])).toEqual({ status: "stayed", storedVersion: "v-a", reason: "needs-vau-place", detail: expect.any(String) });
        await stop(b);
        expect(await dump(b)).toEqual(rows);

        // vau.place reachable as far as the browser knows, but not answering: the same.
        b = await start(world, browser, "v-b");
        hang(b);
        expect(await open(b, "v-b", ["v-a"])).toMatchObject({ status: "stayed", storedVersion: "v-a", reason: "needs-vau-place" });
        await stop(b);
        expect(await dump(b)).toEqual(rows);

        // v-a opens offline and saves entries, also after closing and opening again.
        a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        await post(a, "note saved offline 1");
        await post(a, "note saved offline 2");
        await stop(a);
        a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        await post(a, "note saved offline 3");
        const offline = await entries(a);
        expect(offline).toEqual([...before, "note saved offline 1", "note saved offline 2", "note saved offline 3"].sort());
        await stop(a);

        // Online, v-b migrates, and every entry is there.
        b = await start(world, browser, "v-b");
        expect(await open(b, "v-b", ["v-a"])).toEqual({ status: "open" });
        expect(await entries(b)).toEqual(offline);
        await stop(b);
        expect((await readStoredVersion(b.capabilities)).version).toBe("v-b");
        expect(await inactiveRows(b)).toBe(0);

        // v-a never opens the data at v-b, and writes nothing.
        const migrated = await dump(b);
        a = await start(world, browser, "v-a");
        expect(await open(a, "v-a", [])).toEqual({ status: "stayed", storedVersion: "v-b", reason: "other-version", detail: "" });
        await stop(a);
        expect(await dump(a)).toEqual(migrated);
        b = await start(world, browser, "v-b");
        expect(await open(b, "v-b", [])).toEqual({ status: "open" });
        expect(await entries(b)).toEqual(offline);
        await stop(b);
    });

    test("a migration with nothing dropped runs offline", async () => {
        const world = await makeSkryniaWorld();
        const browser = makeBrowserStorage("a");
        const a = await start(world, browser, "v-a");
        await post(a, "note one");
        await post(a, "note two");
        const before = await entries(a);
        await stop(a);
        const b = await start(world, browser, "v-b");
        goOffline(b);
        expect(await open(b, "v-b", ["v-a"])).toEqual({ status: "open" });
        expect(await entries(b)).toEqual(before);
        await stop(b);
    });
});
