/**
 * A browser whose storage is full (`docs/specs/skrynia-browser-runtime.md`, "Storage
 * full"): the data's own build opens and shows every entry, as opening it again writes
 * nothing; a new entry is refused in plain words; an update stays away, saying why, and
 * changes nothing; once there is space again, every entry is there and saving works.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { openOrStay } = require("../src/browser/engine_open");
const { readStoredVersion } = require("../src/generators");
const { STORAGE_FULL_MESSAGE, answerStorageFull, isStorageFullError } = require("../src/storage_full");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { dump, entries, goOffline, makeBrowserStorage, post, realWait, save, start, stop, switchTo } = require("./browser_update_helpers");

jest.setTimeout(600000);

/** @param {*} engine @param {string} own @param {Array<string>} migrateFrom */
async function open(engine, own, migrateFrom) {
    switchTo(engine);
    return await openOrStay(engine.capabilities, { own, migrateFrom, wait: realWait, beforeOpen: engine.prepare });
}

describe("isStorageFullError", () => {
    test("knows a full storage's error, also as the cause of another", () => {
        const full = new DOMException("", "QuotaExceededError");
        expect(isStorageFullError(full)).toBe(true);
        expect(isStorageFullError(new Error("wrapped", { cause: full }))).toBe(true);
        expect(isStorageFullError(new Error("other"))).toBe(false);
        expect(isStorageFullError(undefined)).toBe(false);
    });

    test("answerStorageFull answers 507 with plain words for it, and nothing for another error", () => {
        const answered = { code: 0, body: undefined };
        const res = {
            headersSent: false,
            status: (/** @type {number} */ code) => { answered.code = code; return res; },
            json: (/** @type {unknown} */ body) => { answered.body = body; },
        };
        expect(answerStorageFull(res, new Error("other"))).toBe(false);
        expect(answered.code).toBe(0);
        expect(answerStorageFull(res, new Error("wrapped", { cause: new DOMException("", "QuotaExceededError") }))).toBe(true);
        expect(answered).toEqual({ code: 507, body: { error: STORAGE_FULL_MESSAGE, storageFull: true } });
    });
});

describe("a browser whose storage is full", () => {
    test("opens the data's own build, refuses a new entry in plain words, and keeps the update away", async () => {
        const world = await makeSkryniaWorld();
        const browser = makeBrowserStorage("a");
        let a = await start(world, browser, "v-a");
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        await post(a, "note one");
        await post(a, "note two");
        const before = await entries(a);
        await stop(a);
        const rows = await dump(a);

        browser.full = true;
        a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        expect(await entries(a)).toEqual(before);
        const refused = await save(a, "note three");
        expect(refused.status).toBe(507);
        expect(JSON.parse(new TextDecoder().decode(refused.body))).toEqual({ error: STORAGE_FULL_MESSAGE, storageFull: true });
        await stop(a);

        // The update fails before its switch, says why, and leaves the data as it was.
        const b = await start(world, browser, "v-b");
        goOffline(b);
        expect(await open(b, "v-b", ["v-a"])).toMatchObject({ status: "stayed", storedVersion: "v-a", reason: "storage-full", detail: "This browser's storage is full." });
        await stop(b);
        browser.full = false;
        expect(await dump(b)).toEqual(rows);
        expect((await readStoredVersion(b.capabilities)).version).toBe("v-a");

        // The storage fills up during the migration itself: the switch is not made, and
        // the error says the storage is full, even where reading the stored version
        // again needs a write too (the starter then says so in plain words).
        const filling = await start(world, browser, "v-b");
        goOffline(filling);
        switchTo(filling);
        const fillAfterPrepare = async () => { await filling.prepare(); browser.full = true; };
        const failed = await openOrStay(filling.capabilities, { own: "v-b", migrateFrom: ["v-a"], wait: realWait, beforeOpen: fillAfterPrepare })
            .then((answer) => answer, (error) => error);
        expect(isStorageFullError(failed) || (failed.status === "stayed" && failed.reason === "storage-full")).toBe(true);
        await stop(filling).catch(() => undefined);
        browser.full = false;
        expect((await readStoredVersion(filling.capabilities)).version).toBe("v-a");

        a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        await post(a, "note three");
        expect(await entries(a)).toEqual([...before, "note three"].sort());
        await stop(a);
    });

    test("lists every entry though the list computes a value the storage has no room to keep", async () => {
        const world = await makeSkryniaWorld();
        const browser = makeBrowserStorage("a");
        let a = await start(world, browser, "v-a");
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        // Saved, and never listed: the list's first read computes what it reads.
        await post(a, "note one");
        await post(a, "note two");
        await stop(a);
        const rows = await dump(a);

        browser.full = true;
        a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        expect(await entries(a)).toEqual(["note one", "note two"]);
        expect(await entries(a)).toEqual(["note one", "note two"]);
        await stop(a);
        // Nothing was kept of what the list computed.
        browser.full = false;
        expect(await dump(a)).toEqual(rows);

        // With room again, the list keeps what it computes, and a save goes through.
        a = await start(world, browser, "v-a");
        goOffline(a);
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        expect(await entries(a)).toEqual(["note one", "note two"]);
        await post(a, "note three");
        expect(await entries(a)).toEqual(["note one", "note three", "note two"]);
        await stop(a);
    });
});
