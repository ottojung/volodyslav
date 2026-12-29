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
const generators = require("../src/generators");
const { readStoredVersion } = generators;
const { GrantTransportError } = require("../src/skrynia/errors");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const {
    dropAll, dump, entries, goOffline, hang, inactiveRows, makeBrowserStorage, post, realWait, start, stop, switchTo, sync,
} = require("./browser_update_helpers");

jest.setTimeout(1800000);

/**
 * @param {*} engine @param {string} own @param {Array<string>} migrateFrom
 * @param {() => Promise<void>} [beforeOpen]
 */
async function open(engine, own, migrateFrom, beforeOpen = async () => undefined) {
    switchTo(engine);
    return await openOrStay(engine.capabilities, { own, migrateFrom, wait: realWait, beforeOpen });
}

/** vau.place answers the first request, the check before a migration, and no other. @param {*} engine */
function answerOnce(engine) {
    const transport = engine.capabilities.grantTransport;
    let answered = 0;
    engine.capabilities.grantTransport = {
        post: (/** @type {string} */ endpoint, /** @type {Uint8Array} */ body) => {
            answered += 1;
            return answered === 1 ? transport.post(endpoint, body) : Promise.reject(new GrantTransportError("vau.place stopped answering"));
        },
        reachable: () => true,
    };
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

        // Offline: v-b stays, writes nothing, and writes nothing outside the database.
        let b = await start(world, browser, "v-b");
        goOffline(b);
        const beforeOpen = jest.fn(async () => undefined);
        expect(await open(b, "v-b", ["v-a"], beforeOpen)).toEqual({ status: "stayed", storedVersion: "v-a", reason: "needs-vau-place", detail: expect.any(String), midway: false });
        expect(beforeOpen).not.toHaveBeenCalled();
        await stop(b);
        expect(await dump(b)).toEqual(rows);


        // vau.place reachable as far as the browser knows, but not answering: the same.
        b = await start(world, browser, "v-b");
        hang(b);
        expect(await open(b, "v-b", ["v-a"])).toMatchObject({ status: "stayed", storedVersion: "v-a", reason: "needs-vau-place" });
        await stop(b);
        expect(await dump(b)).toEqual(rows);

        // vau.place answers the check, then stops answering during the migration: the
        // old replica stays active, and the answer says the try failed midway.
        b = await start(world, browser, "v-b");
        answerOnce(b);
        expect(await open(b, "v-b", ["v-a"])).toMatchObject({ status: "stayed", storedVersion: "v-a", reason: "needs-vau-place", midway: true });
        await stop(b);
        expect((await readStoredVersion(b.capabilities)).version).toBe("v-a");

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
        const staying = jest.fn(async () => undefined);
        expect(await open(a, "v-a", [], staying)).toEqual({ status: "stayed", storedVersion: "v-b", reason: "other-version", detail: "", midway: false });
        expect(staying).not.toHaveBeenCalled();
        await stop(a);
        expect(await dump(a)).toEqual(migrated);
        b = await start(world, browser, "v-b");
        const opening = jest.fn(async () => undefined);
        expect(await open(b, "v-b", [], opening)).toEqual({ status: "open" });
        expect(opening).toHaveBeenCalledTimes(1);
        expect(await entries(b)).toEqual(offline);
        await stop(b);
    });

    test("with a dropped value and no dropped Journal range: stays away offline, and migrates online", async () => {
        const world = await makeSkryniaWorld();
        const browser = makeBrowserStorage("a");
        const a = await start(world, browser, "v-a");
        await post(a, "note one");
        const before = await entries(a);
        await stop(a);
        expect(await readStoredVersion(a.capabilities)).toEqual({ version: "v-a", droppedJournal: false });
        // Which values a drop pass may drop is told by `stored_version_dropped_value.test.js`.
        const dropped = jest.spyOn(generators, "holdsDroppedValue").mockResolvedValue(true);
        try {
            const rows = await dump(a);
            let b = await start(world, browser, "v-b");
            goOffline(b);
            expect(await open(b, "v-b", ["v-a"])).toEqual({ status: "stayed", storedVersion: "v-a", reason: "needs-vau-place", detail: expect.any(String), midway: false });
            await stop(b);
            expect(await dump(b)).toEqual(rows);
            b = await start(world, browser, "v-b");
            expect(await open(b, "v-b", ["v-a"])).toEqual({ status: "open" });
            expect(await entries(b)).toEqual(before);
            await stop(b);
        } finally {
            dropped.mockRestore();
        }
    });

    test("a migration with nothing dropped runs offline", async () => {
        const world = await makeSkryniaWorld();
        const browser = makeBrowserStorage("a");
        const a = await start(world, browser, "v-a");
        await post(a, "note one");
        await post(a, "note two");
        const before = await entries(a);
        await stop(a);
        expect(await generators.holdsDroppedValue(a.capabilities)).toBe(false);
        const b = await start(world, browser, "v-b");
        goOffline(b);
        expect(await open(b, "v-b", ["v-a"])).toEqual({ status: "open" });
        expect(await entries(b)).toEqual(before);
        await stop(b);
    });
});
