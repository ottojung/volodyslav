/**
 * The starter's builds and registry in Cache Storage (`src/starter/registry.js`): a
 * download cut off halfway is never a whole build, a second one fetches only what is
 * missing, and pruning keeps exactly the builds named.
 */

import { buildCacheName, buildFileUrl, download, isComplete, parseManifest, prune, readRegistry, writeRegistry } from "../src/starter/registry.js";
import { emptyRegistry } from "../src/starter/choose.js";

/** A minimal `Response`: jsdom has none. */
class FakeResponse {
    /** @param {string | null} body @param {{ status?: number }} [init] */
    constructor(body, init = {}) {
        this.body = body;
        this.status = init.status ?? 200;
        this.ok = this.status >= 200 && this.status < 300;
    }
    async json() { return JSON.parse(String(this.body)); }
}

/** A Cache Storage over maps of URL to response. */
function fakeCaches() {
    /** @type {Map<string, Map<string, FakeResponse>>} */
    const stores = new Map();
    const cacheOf = (/** @type {string} */ name) => {
        let store = stores.get(name);
        if (store === undefined) { store = new Map(); stores.set(name, store); }
        return {
            match: async (/** @type {string} */ url) => store.get(url),
            put: async (/** @type {string} */ url, /** @type {FakeResponse} */ response) => { store.set(url, response); },
        };
    };
    return {
        stores,
        open: async (/** @type {string} */ name) => cacheOf(name),
        match: async (/** @type {string} */ url, /** @type {{ cacheName: string }} */ { cacheName }) => stores.get(cacheName)?.get(url),
        keys: async () => [...stores.keys()],
        delete: async (/** @type {string} */ name) => stores.delete(name),
    };
}

const ROOT = new URL("https://vau.place/a/volodyslav/");
const MANIFEST = { contract: 1, version: "v2", files: ["boot-1.js", "main-1.js", "engine-worker.js", "assets/x-1.js"], boot: "boot-1.js", main: "main-1.js", css: [] };

beforeAll(() => { globalThis.Response = FakeResponse; });
afterAll(() => { delete globalThis.Response; });

describe("a build's files", () => {
    test("live under b/<version>/", () => {
        expect(buildFileUrl(ROOT, "v0.1.0-7-gabc", "boot-1.js")).toBe("https://vau.place/a/volodyslav/b/v0.1.0-7-gabc/boot-1.js");
    });

    test("a download cut off halfway is not a whole build; the next one fetches only what is missing", async () => {
        const caches = fakeCaches();
        const fetched = [];
        let failAt = 3;
        const fetcher = jest.fn(async (/** @type {string} */ url) => {
            fetched.push(url);
            if (fetched.length === failAt) throw new Error("offline");
            return new FakeResponse("code of " + url);
        });
        await expect(download(caches, fetcher, ROOT, MANIFEST)).rejects.toThrow("offline");
        expect(await isComplete(caches, ROOT, "v2")).toBe(false);
        failAt = -1;
        fetched.length = 0;
        await download(caches, fetcher, ROOT, MANIFEST);
        expect(await isComplete(caches, ROOT, "v2")).toBe(true);
        expect(fetched).toEqual(["engine-worker.js", "assets/x-1.js"].map((file) => buildFileUrl(ROOT, "v2", file)));
        expect([...caches.stores.get(buildCacheName("v2"))?.keys() ?? []].sort()).toEqual([...MANIFEST.files, "build.json"].map((file) => buildFileUrl(ROOT, "v2", file)).sort());
    });

    test("a file the server refuses fails the download", async () => {
        const caches = fakeCaches();
        await expect(download(caches, async () => new FakeResponse("no", { status: 404 }), ROOT, MANIFEST)).rejects.toThrow(/404/);
        expect(await isComplete(caches, ROOT, "v2")).toBe(false);
    });

    test("pruning keeps the builds named, and every cache that is no build's", async () => {
        const caches = fakeCaches();
        for (const name of ["vy-build-a", "vy-build-b", "vy-build-c", "vy-registry", "vy-starter-1"]) await caches.open(name);
        await prune(caches, ["b", undefined, "c"]);
        expect((await caches.keys()).sort()).toEqual(["vy-build-b", "vy-build-c", "vy-registry", "vy-starter-1"]);
    });
});

describe("a release's build.json", () => {
    test("is read when it is one this starter runs", () => {
        expect(parseManifest(MANIFEST)).toEqual(MANIFEST);
        expect(parseManifest({ ...MANIFEST, contract: 2 })).toBeUndefined();
        expect(parseManifest({ ...MANIFEST, version: "" })).toBeUndefined();
        expect(parseManifest({ ...MANIFEST, files: [1] })).toBeUndefined();
        expect(parseManifest("<!DOCTYPE html>")).toBeUndefined();
    });
});

describe("the registry", () => {
    test("is empty at first, and keeps what is written", async () => {
        const caches = fakeCaches();
        expect(await readRegistry(caches, ROOT)).toEqual(emptyRegistry());
        const kept = { live: "a", next: "b", failure: { version: "b", reason: "needs-vau-place", detail: "offline", atMillis: 5 }, retry: true };
        await writeRegistry(caches, ROOT, kept);
        expect(await readRegistry(caches, ROOT)).toEqual(kept);
        await writeRegistry(caches, ROOT, { ...kept, next: undefined, failure: undefined, retry: false });
        expect(await readRegistry(caches, ROOT)).toEqual({ live: "a", next: undefined, failure: undefined, retry: false });
    });
});
