/**
 * The starter page (`src/starter/starter.js`) when this browser's storage is full, a
 * build is missing, or a fixed release is still downloading
 * (`docs/specs/skrynia-browser-runtime.md`, "An update is one switch", "Storage full"):
 * the data's build still opens, an update runs only once it is marked, no build is
 * deleted while the registry here names it, a whole build here that is the data's own
 * opens when the registry's is gone, and "Try again" waits for a download.
 */

import { readRegistry } from "../src/starter/registry.js";
import { emptyRegistry } from "../src/starter/choose.js";
import { isQuotaError } from "../src/starter/page.js";
import { OPEN, ROOT, STAYS_AT, buildCaches, settle, startPage } from "./starter_page_helpers.js";

afterEach(() => {
    jest.restoreAllMocks();
    globalThis.sessionStorage.clear();
    delete globalThis.caches;
    delete globalThis.Response;
    delete globalThis.fetch;
});

describe("the starter page", () => {
    test("the storage full: the data's build opens, the update waits for a start that can mark it, and a note says the storage is full", async () => {
        const registry = { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] };
        const data = { stored: "a" };
        const b = (/** @type {Array<string>} */ from) => { if (from.includes(data.stored)) data.stored = "b"; return OPEN(); };
        const page = await startPage({ registry, answers: { a: OPEN, b }, newest: "c", served: ["a", "b", "c"], full: true });
        // Without the mark that it was interrupted, an update that ends the tab would
        // run at every start, so it is not tried.
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([["a", []]]);
        expect(page.mounted).toEqual(["a"]);
        expect(document.getElementById("volodyslav-storage-note")?.textContent).toContain("storage for Volodyslav is full");
        expect(await readRegistry(page.caches, ROOT)).toEqual(registry);
        // The build that opened stays, with those the registry here names.
        expect(buildCaches(page.caches)).toContain("vy-build-a");
        jest.restoreAllMocks();
        const again = await startPage({ registry, answers: { b }, newest: "b", served: ["a", "b"] });
        expect(again.engines.map((e) => [e.version, e.migrateFrom])).toEqual([["b", ["a"]]]);
        expect(again.mounted).toEqual(["b"]);
    });

    test("the storage full just after an update went through: no build is deleted, and the next start opens the data's build offline", async () => {
        const registry = { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] };
        const data = { stored: "a" };
        // The migration goes through and fills the storage, so the registry write after it fails.
        const quota = { full: false };
        const b = (/** @type {Array<string>} */ from) => {
            if (from.includes(data.stored)) {
                data.stored = "b";
                quota.full = true;
            }
            return data.stored === "b" ? OPEN() : STAYS_AT(data.stored)();
        };
        const a = () => (data.stored === "a" ? OPEN() : STAYS_AT(data.stored)());
        const page = await startPage({ registry, answers: { a, b }, newest: "b", served: ["a", "b"], cached: ["a", "b"], quota });
        expect(page.mounted).toEqual(["b"]);
        // The registry here still names a live, so its build is kept.
        const kept = await readRegistry(page.caches, ROOT);
        expect(kept).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "interrupted" } });
        expect(buildCaches(page.caches)).toEqual(["vy-build-a", "vy-build-b"]);
        jest.restoreAllMocks();
        // Had a's build gone all the same, offline: the whole build here that is the
        // data's own opens, and nothing says files are missing.
        const again = await startPage({ registry: kept, answers: { a, b }, newest: undefined, served: [], cached: ["b"] });
        expect(again.engines.map((e) => [e.version, e.migrateFrom])).toEqual([["b", []]]);
        expect(again.mounted).toEqual(["b"]);
        expect(await readRegistry(again.caches, ROOT)).toMatchObject({ live: "b", next: undefined });
    });

    test("the storage full: an old build goes all the same, though the registry cannot be written", async () => {
        const registry = { ...emptyRegistry(), live: "a", wasLive: ["z", "a"] };
        const page = await startPage({ registry, answers: { a: OPEN }, newest: undefined, served: [], cached: ["z", "a"], full: true });
        expect(page.mounted).toEqual(["a"]);
        expect(buildCaches(page.caches)).toEqual(["vy-build-a"]);
    });

    test("a storage so full that the browser refuses to list its caches: plain words, not the browser's exception", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", wasLive: ["a"] }, answers: { a: OPEN }, newest: "a", served: ["a"], refuseReads: true });
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain("refused even to read the app's own files");
        expect(page.text()).not.toContain("NS_ERROR");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });

    test("the data's build missing, with another whole build here that is not the data's: it says the files are missing", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a" }, answers: { b: STAYS_AT("a") }, newest: undefined, served: [], cached: ["b"] });
        // `b` stays away from the data at `a`, so it is tried as the update from `a`
        // too, which stays away here as well.
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([["b", []], ["b", ["a"]]]);
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain("last opened by Volodyslav a");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });

    test("the data's build that cannot open for a full storage: it says so plainly, with Try again", async () => {
        const full = () => ({ status: "crashed", reason: "storage-full", detail: "This browser's storage is full." });
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", wasLive: ["a"] }, answers: { a: full }, newest: "a", served: ["a"] });
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain("this browser's storage is full, and opening Volodyslav needed to write to it");
        expect(page.text()).toContain("Do not clear this site's data");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });

    test("an update that fails for a full storage: recorded as that, and the data's build opens", async () => {
        const full = () => ({ status: "crashed", reason: "storage-full", detail: "This browser's storage is full." });
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] }, answers: { a: OPEN, b: full }, newest: "b", served: ["a", "b"] });
        expect(page.mounted).toEqual(["a"]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "storage-full" } });
    });

    test("Try again pressed while a fixed release downloads: it waits for the download, then starts again with it", async () => {
        /** @type {() => void} */
        let arrive = () => undefined;
        const until = new Promise((resolve) => { arrive = () => resolve(undefined); });
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", wasLive: ["a"] }, answers: { a: OPEN }, newest: "c", served: ["a", "c"], mountFails: ["a"], slow: { version: "c", until } });
        expect(page.text()).toContain("the screens of this version (a) did not load");
        [...document.querySelectorAll("button")].find((button) => button.textContent === "Try again")?.click();
        await settle();
        expect(page.text()).toContain("looking for a new version on vau.place");
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ next: undefined, retry: false });
        arrive();
        await settle();
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "a", next: "c", retry: true });
    });

    test("the screens failing while the storage is too full for the fix: the page says so, with Try again", async () => {
        const quota = { full: false };
        const fills = () => { quota.full = true; return OPEN(); };
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", wasLive: ["a"] }, answers: { a: fills }, newest: "c", served: ["a", "c"], mountFails: ["a"], quota });
        expect(page.text()).toContain("the screens of this version (a) did not load");
        expect(page.text()).toContain("A new version could not be downloaded: this browser's storage is full.");
        expect(page.text()).toContain("Do not clear this site's data");
        expect([...document.querySelectorAll("#root button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });
});

describe("a full storage's refusal", () => {
    test("is known by Firefox's file error too, so the note says the storage is full", () => {
        expect(isQuotaError(Object.assign(new Error("Quota exceeded."), { name: "QuotaExceededError" }))).toBe(true);
        expect(isQuotaError(Object.assign(new Error("File error: No device space"), { name: "NS_ERROR_FILE_NO_DEVICE_SPACE" }))).toBe(true);
        expect(isQuotaError(new Error("other"))).toBe(false);
        expect(isQuotaError(undefined)).toBe(false);
    });

    test("is known also as Firefox's own exception, which is no Error, and as the cause of another error", () => {
        const exception = { name: "NS_ERROR_FILE_NO_DEVICE_SPACE", result: 0x80520010 };
        expect(isQuotaError(exception)).toBe(true);
        expect(isQuotaError({ result: 0x80520010 })).toBe(true);
        expect(isQuotaError({ toString: () => '[Exception... "File error: No device space" nsresult: "0x80520010 (NS_ERROR_FILE_NO_DEVICE_SPACE)"]' })).toBe(true);
        expect(isQuotaError(new Error("wrapped", { cause: exception }))).toBe(true);
        expect(isQuotaError(Object.create(null))).toBe(false);
    });
});
