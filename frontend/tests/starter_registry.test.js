/**
 * The starter's builds and registry in Cache Storage (`src/starter/registry.js`): a
 * download cut off halfway is never a whole build, a second one fetches only what is
 * missing, and pruning keeps exactly the builds named.
 */

import { createHash } from "node:crypto";
import { ReadableStream } from "node:stream/web";
import { CONTRACTS, buildCacheName, buildFileUrl, completeBuilds, download, downloadNewest, fetchBuildManifest, isComplete, lookForUpdates, parseManifest, prune, readRegistry, registryFromBuilds, writeRegistry } from "../src/starter/registry.js";
import { emptyRegistry } from "../src/starter/choose.js";

/** Minimal `Headers`: what was given, read by name. */
class FakeHeaders {
    /** @param {Record<string, string>} given */
    constructor(given) { this.all = { ...given }; }
    /** @param {string} name */
    get(name) { return this.all[name.toLowerCase()] ?? null; }
}

/** A minimal `Response`: jsdom has none. */
class FakeResponse {
    /** @param {string | null | ArrayBuffer | ReadableStream} body @param {{ status?: number, headers?: Record<string, string> }} [init] */
    constructor(body, init = {}) {
        this.given = body;
        this.status = init.status ?? 200;
        this.ok = this.status >= 200 && this.status < 300;
        this.headers = new FakeHeaders(init.headers ?? {});
    }
    /** The body as `fetch` gives it: a stream of its bytes, here in one part unless given as a stream. */
    get body() {
        if (this.given instanceof ReadableStream) return this.given;
        const bytes = new Uint8Array(this.bytes());
        return new ReadableStream({ start: (controller) => { controller.enqueue(bytes); controller.close(); } });
    }
    /** @returns {ArrayBuffer} */
    bytes() { return typeof this.given === "string" || this.given === null ? new TextEncoder().encode(String(this.given)).buffer : this.given; }
    async json() { return JSON.parse(String(this.given)); }
    async text() { return new TextDecoder().decode(this.bytes()); }
    async arrayBuffer() { return this.bytes(); }
}

/**
 * A body that arrives as `text` in `parts` parts, one every `millis`, and stalls for
 * good after `stopAfter` of them.
 * @param {string} text @param {number} parts @param {number} millis @param {number} [stopAfter]
 */
function trickling(text, parts, millis, stopAfter = parts) {
    const size = Math.ceil(text.length / parts);
    let sent = 0;
    return new ReadableStream({
        pull: (controller) => new Promise((resolve) => {
            if (sent === stopAfter) return;
            setTimeout(() => {
                controller.enqueue(new TextEncoder().encode(text.slice(sent * size, (sent + 1) * size)));
                sent += 1;
                if (sent === parts) controller.close();
                resolve(undefined);
            }, millis);
        }),
    });
}

/**
 * Fake time run on ten seconds at a time until `promise` settles, at most `limit`.
 * @param {Promise<unknown>} promise @param {number} limit
 * @returns {Promise<number>} How long it ran.
 */
async function runUntilSettled(promise, limit) {
    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    let elapsed = 0;
    while (!settled && elapsed < limit) {
        await jest.advanceTimersByTimeAsync(10 * 1000);
        elapsed += 10 * 1000;
    }
    return elapsed;
}


/** @param {string} text */
function hashOf(text) {
    return createHash("sha256").update(text).digest("hex");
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
            delete: async (/** @type {string} */ url) => store.delete(url),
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

/**
 * The address a fake network serves for `url`: the mark that sends a request past a
 * build's cache (`pastCache`) is no part of it.
 * @param {string} url
 */
function plain(url) {
    const unmarked = new URL(url);
    unmarked.searchParams.delete("vy-past-cache");
    return unmarked.href;
}

/** Whether `url` was asked past the build's cache. @param {string} url */
function marked(url) {
    return new URL(url).searchParams.has("vy-past-cache");
}

/**
 * `manifest` with the hash of each of its files as `bodyOf` serves it.
 * @param {*} manifest
 * @param {(url: string) => string} [bodyOf]
 */
function hashed(manifest, bodyOf = () => "code") {
    return { ...manifest, hashes: Object.fromEntries(manifest.files.map((/** @type {string} */ file) => [file, hashOf(bodyOf(buildFileUrl(ROOT, manifest.version, file)))])) };
}

const MANIFEST = hashed({ contract: 1, version: "v2", files: ["boot-1.js", "main-1.js", "engine-worker.js", "assets/x-1.js"], boot: "boot-1.js", main: "main-1.js", css: [] }, (url) => "code of " + url);

/** The platform's SHA-256, which jsdom lacks. */
const subtle = { digest: async (/** @type {string} */ _name, /** @type {ArrayBuffer} */ bytes) => new Uint8Array(createHash("sha256").update(new Uint8Array(bytes)).digest()).buffer };

beforeAll(() => {
    globalThis.Response = FakeResponse;
    Object.defineProperty(globalThis.crypto, "subtle", { value: subtle, configurable: true });
});
afterAll(() => { delete globalThis.Response; });

describe("a build's files", () => {
    test("live under b/<version>/", () => {
        expect(buildFileUrl(ROOT, "v0.1.0-7-gabc", "boot-1.js")).toBe("https://vau.place/a/volodyslav/b/v0.1.0-7-gabc/boot-1.js");
    });

    test("a download cut off halfway is not a whole build; the next one fetches only what is missing", async () => {
        const caches = fakeCaches();
        const fetched = [];
        let failAt = 3;
        const fetcher = jest.fn(async (/** @type {string} */ asked) => {
            const url = plain(asked);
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

    test("a file already here with other bytes than its hash names is fetched again, and a whole, checked build is not written to", async () => {
        const caches = fakeCaches();
        const url = buildFileUrl(ROOT, "v2", "engine-worker.js");
        // Another build of the same name left its engine worker here.
        await (await caches.open(buildCacheName("v2"))).put(url, new FakeResponse("the engine of another build"));
        const fetched = [];
        const fetcher = async (/** @type {string} */ asked) => { fetched.push(plain(asked)); return new FakeResponse("code of " + plain(asked)); };
        await download(caches, fetcher, ROOT, MANIFEST);
        expect(fetched).toContain(url);
        expect(await caches.stores.get(buildCacheName("v2"))?.get(url)?.text()).toBe("code of " + url);
        const writes = [];
        const watched = { ...caches, open: async (/** @type {string} */ name) => { const cache = await caches.open(name); return { ...cache, put: async (/** @type {string} */ at, /** @type {*} */ response) => { writes.push(at); await cache.put(at, response); } }; } };
        fetched.length = 0;
        await download(watched, fetcher, ROOT, MANIFEST);
        expect(fetched).toEqual([]);
        expect(writes).toEqual([]);
    });

    test("a file damaged in its cache is fetched from vau.place, past the service worker, which answers from the cache first, and put over it", async () => {
        const caches = fakeCaches();
        await download(caches, async (/** @type {string} */ url) => new FakeResponse("code of " + plain(url)), ROOT, MANIFEST);
        const url = buildFileUrl(ROOT, "v2", "main-1.js");
        await (await caches.open(buildCacheName("v2"))).put(url, new FakeResponse("code of half"));
        // As the starter's service worker does (`sw.js`): a marked request goes to the
        // network, any other from the build's cache first.
        const throughWorker = async (/** @type {string} */ asked) => (marked(asked) ? undefined : await caches.match(asked, { cacheName: buildCacheName("v2") })) ?? new FakeResponse("code of " + plain(asked));
        // The damaged file stays until its replacement is put over it, never missing.
        const deleted = [];
        const watched = { ...caches, open: async (/** @type {string} */ name) => { const cache = await caches.open(name); return { ...cache, delete: async (/** @type {string} */ at) => { deleted.push(at); return await cache.delete(at); } }; } };
        await download(watched, throughWorker, ROOT, MANIFEST);
        expect(await caches.stores.get(buildCacheName("v2"))?.get(url)?.text()).toBe("code of " + url);
        expect(deleted).toEqual([]);
    });

    test("a file whose fetch again is cut off leaves the damaged one in place, never a gap", async () => {
        const caches = fakeCaches();
        await download(caches, async (/** @type {string} */ url) => new FakeResponse("code of " + plain(url)), ROOT, MANIFEST);
        const url = buildFileUrl(ROOT, "v2", "main-1.js");
        await (await caches.open(buildCacheName("v2"))).put(url, new FakeResponse("code of half"));
        await expect(download(caches, async () => { throw new Error("the tab closed"); }, ROOT, MANIFEST)).rejects.toThrow("the tab closed");
        expect(await caches.stores.get(buildCacheName("v2"))?.get(url)?.text()).toBe("code of half");
    });

    test("two downloads of one build at once: the second waits for the first and takes its check, fetching nothing itself", async () => {
        const caches = fakeCaches();
        /** @type {() => void} */
        let release = () => undefined;
        const gate = new Promise((resolve) => { release = () => resolve(undefined); });
        const fetched = [];
        const fetcher = async (/** @type {string} */ url) => { fetched.push(plain(url)); await gate; return new FakeResponse("code of " + plain(url)); };
        const first = download(caches, fetcher, ROOT, MANIFEST);
        const second = download(caches, fetcher, ROOT, MANIFEST);
        await new Promise((resolve) => { setTimeout(resolve, 10); });
        release();
        await Promise.all([first, second]);
        expect(fetched.sort()).toEqual(MANIFEST.files.map((file) => buildFileUrl(ROOT, "v2", file)).sort());
        expect(await isComplete(caches, ROOT, "v2")).toBe(true);
    });

    test("a download waiting for a failed one of the same build does its own work", async () => {
        const caches = fakeCaches();
        const failing = download(caches, async () => { throw new Error("offline"); }, ROOT, MANIFEST);
        const second = download(caches, async (/** @type {string} */ url) => new FakeResponse("code of " + plain(url)), ROOT, MANIFEST);
        await expect(failing).rejects.toThrow("offline");
        await second;
        expect(await isComplete(caches, ROOT, "v2")).toBe(true);
    });

    test("a fetch that hangs fails its download after two minutes, and a download of the same build waiting for it then does its own work", async () => {
        jest.useFakeTimers();
        try {
            const caches = fakeCaches();
            const hung = download(caches, () => new Promise(() => undefined), ROOT, MANIFEST);
            const failed = hung.then(() => undefined, (error) => error);
            const second = download(caches, async (/** @type {string} */ url) => new FakeResponse("code of " + plain(url)), ROOT, MANIFEST);
            // The hung download reaches its first fetch.
            for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
            jest.advanceTimersByTime(2 * 60 * 1000);
            expect(String(await failed)).toContain("received nothing for 120 seconds");
            await second;
            expect(await isComplete(caches, ROOT, "v2")).toBe(true);
        } finally {
            jest.useRealTimers();
        }
    });

    test("a file whose body keeps arriving, however slowly, is fetched whole past two minutes", async () => {
        jest.useFakeTimers();
        try {
            const caches = fakeCaches();
            // Each file arrives in four parts a minute and a half apart: six minutes in all.
            const steady = async (/** @type {string} */ url) => new FakeResponse(trickling("code of " + plain(url), 4, 90 * 1000));
            const downloading = download(caches, steady, ROOT, MANIFEST);
            expect(await runUntilSettled(downloading, 60 * 60 * 1000)).toBeGreaterThan(6 * 60 * 1000);
            await downloading;
            expect(await isComplete(caches, ROOT, "v2")).toBe(true);
        } finally {
            jest.useRealTimers();
        }
    });

    test("a file whose body stops arriving fails its download two minutes after its last part, and its fetch is ended", async () => {
        jest.useFakeTimers();
        try {
            const caches = fakeCaches();
            /** @type {Array<AbortSignal>} */
            const signals = [];
            // Two parts a minute and a half apart, then nothing more.
            const stalling = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
                if (init.signal) signals.push(init.signal);
                return new FakeResponse(trickling("code of " + plain(url), 4, 90 * 1000, 2));
            };
            const downloading = download(caches, stalling, ROOT, MANIFEST);
            const failed = downloading.then(() => undefined, (error) => error);
            // Past two minutes in all, it is still receiving.
            expect(await runUntilSettled(downloading, 4 * 60 * 1000)).toBe(4 * 60 * 1000);
            // Two minutes after its last part, it fails.
            expect(await runUntilSettled(downloading, 2 * 60 * 1000)).toBe(60 * 1000);
            expect(String(await failed)).toContain("received nothing for 120 seconds");
            expect(signals.map((signal) => signal.aborted)).toEqual([true]);
            expect(await isComplete(caches, ROOT, "v2")).toBe(false);
        } finally {
            jest.useRealTimers();
        }
    });

    test("a build.json whose fetch hangs reads as none after two minutes", async () => {
        jest.useFakeTimers();
        try {
            const read = fetchBuildManifest(() => new Promise(() => undefined), ROOT, "v2");
            for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
            jest.advanceTimersByTime(2 * 60 * 1000);
            for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
            jest.advanceTimersByTime(2 * 60 * 1000);
            expect(await read).toBeUndefined();
        } finally {
            jest.useRealTimers();
        }
    });

    test("a file the server refuses fails the download", async () => {
        const caches = fakeCaches();
        await expect(download(caches, async () => new FakeResponse("no", { status: 404 }), ROOT, MANIFEST)).rejects.toThrow(/404/);
        expect(await isComplete(caches, ROOT, "v2")).toBe(false);
    });

    test("a file whose bytes do not match its hash is fetched again, and a file that never matches fails the download", async () => {
        const caches = fakeCaches();
        const url = buildFileUrl(ROOT, "v2", "boot-1.js");
        const hashes = Object.fromEntries(MANIFEST.files.map((file) => [file, hashOf("code of " + buildFileUrl(ROOT, "v2", file))]));
        let wrong = 1;
        const fetched = [];
        const fetcher = async (/** @type {string} */ marking) => {
            const asked = plain(marking);
            fetched.push(asked);
            if (asked === url && wrong > 0) { wrong -= 1; return new FakeResponse("cut off"); }
            return new FakeResponse("code of " + asked);
        };
        await download(caches, fetcher, ROOT, { ...MANIFEST, hashes });
        expect(await isComplete(caches, ROOT, "v2")).toBe(true);
        expect(fetched.filter((asked) => asked === url)).toHaveLength(2);
        const other = fakeCaches();
        await expect(download(other, async () => new FakeResponse("always wrong"), ROOT, { ...MANIFEST, hashes })).rejects.toThrow(/does not match/);
        expect(await isComplete(other, ROOT, "v2")).toBe(false);
    });

    test("a file kept keeps only its type of the server's headers, as its body is the bytes decoded", async () => {
        const caches = fakeCaches();
        const hashes = Object.fromEntries(MANIFEST.files.map((file) => [file, hashOf("code of " + buildFileUrl(ROOT, "v2", file))]));
        const gzipped = { "content-type": "text/javascript", "content-encoding": "gzip", "content-length": "17", etag: "x" };
        await download(caches, async (/** @type {string} */ url) => new FakeResponse("code of " + plain(url), { headers: gzipped }), ROOT, { ...MANIFEST, hashes });
        const kept = caches.stores.get(buildCacheName("v2"))?.get(buildFileUrl(ROOT, "v2", "boot-1.js"));
        expect(kept?.headers.all).toEqual({ "content-type": "text/javascript" });
        expect(Buffer.from(await kept?.arrayBuffer()).toString("utf8")).toBe("code of " + buildFileUrl(ROOT, "v2", "boot-1.js"));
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
        // Every file it lists has its hash, or no file of it could be checked.
        const unhashed = Object.fromEntries(Object.entries(MANIFEST).filter(([key]) => key !== "hashes"));
        expect(parseManifest(unhashed)).toBeUndefined();
        expect(parseManifest({ ...MANIFEST, hashes: { ...MANIFEST.hashes, "boot-1.js": 5 } })).toBeUndefined();
        expect(parseManifest({ ...MANIFEST, hashes: { ...MANIFEST.hashes, "main-1.js": undefined } })).toBeUndefined();
        expect(parseManifest({ ...MANIFEST, hashes: { ...MANIFEST.hashes, "main-1.js": "not a hash" } })).toBeUndefined();
        expect(parseManifest({ ...MANIFEST, contract: 2 })).toBeUndefined();
        expect(parseManifest({ ...MANIFEST, contract: "1" })).toBeUndefined();
        expect(parseManifest({ ...MANIFEST, version: "" })).toBeUndefined();
        expect(parseManifest({ ...MANIFEST, files: [1] })).toBeUndefined();
        expect(parseManifest("<!DOCTYPE html>")).toBeUndefined();
    });
});

describe("the contracts this starter runs", () => {
    test("are a list, and a build of any contract in it is read", () => {
        expect(CONTRACTS).toEqual([1]);
        for (const contract of CONTRACTS) expect(parseManifest({ ...MANIFEST, contract })).toEqual({ ...MANIFEST, contract });
        CONTRACTS.push(7);
        try {
            expect(parseManifest({ ...MANIFEST, contract: 7 })).toEqual({ ...MANIFEST, contract: 7 });
            expect(parseManifest({ ...MANIFEST, contract: 1 })).toEqual(MANIFEST);
        } finally {
            CONTRACTS.pop();
        }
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

    test("lost, is made again from the whole builds here, the newest of them live", async () => {
        const caches = fakeCaches();
        for (const version of ["v0.1.0-5-gaaaaaaaa", "v0.1.0-9-gbbbbbbbb"]) {
            await download(caches, async () => new FakeResponse("code"), ROOT, hashed({ ...MANIFEST, version }));
        }
        await caches.open(buildCacheName("v0.1.0-12-gcccccccc"));
        expect(await registryFromBuilds(caches, ROOT)).toEqual({ ...emptyRegistry(), live: "v0.1.0-9-gbbbbbbbb" });
        expect(await registryFromBuilds(fakeCaches(), ROOT)).toEqual(emptyRegistry());
        expect(await completeBuilds(caches, ROOT)).toEqual(["v0.1.0-9-gbbbbbbbb", "v0.1.0-5-gaaaaaaaa"]);
        expect(await completeBuilds(fakeCaches(), ROOT)).toEqual([]);
    });

    test("lost, takes as live the same build whatever order the caches were made in, when their names are of two tags", async () => {
        const [older, newer] = ["v0.1.0-9009-gaaaaaaa", "v0.2.0-2-gbbbbbbb"];
        for (const order of [[older, newer], [newer, older]]) {
            const caches = fakeCaches();
            for (const version of order) await download(caches, async () => new FakeResponse("code"), ROOT, hashed({ ...MANIFEST, version }));
            expect(await completeBuilds(caches, ROOT)).toEqual([newer, older]);
            expect(await registryFromBuilds(caches, ROOT)).toEqual({ ...emptyRegistry(), live: newer });
        }
    });
});

describe("a look for updates", () => {
    /** @param {Record<string, string>} served - Each file's address and its text. */
    function server(served) {
        return async (/** @type {string} */ url) => (plain(url) in served ? new FakeResponse(served[plain(url)]) : new FakeResponse("no", { status: 404 }));
    }

    test("a live build that cannot be made whole does not hold back a newer release", async () => {
        const caches = fakeCaches();
        const live = { ...MANIFEST, version: "v0.1.0-5-gaaaaaaaa", files: ["boot-1.js"], hashes: { "boot-1.js": hashOf("right") } };
        const newest = hashed({ ...MANIFEST, version: "v0.1.0-9-gbbbbbbbb", files: ["boot-1.js"] });
        const fetcher = server({
            [buildFileUrl(ROOT, live.version, "build.json")]: JSON.stringify(live),
            [buildFileUrl(ROOT, live.version, "boot-1.js")]: "wrong",
            [new URL("build.json", ROOT).href]: JSON.stringify(newest),
            [buildFileUrl(ROOT, newest.version, "boot-1.js")]: "code",
        });
        const state = { registry: { ...emptyRegistry(), live: live.version } };
        await lookForUpdates(caches, fetcher, ROOT, state, { prune: false });
        expect(state.registry.next).toBe(newest.version);
        expect(await isComplete(caches, ROOT, newest.version)).toBe(true);
        expect(await isComplete(caches, ROOT, live.version)).toBe(false);
    });

    /**
     * As the starter's service worker answers (`sw.js`): a build's file from that
     * build's cache first, else from `network`; one asked past that cache from `network`.
     * @param {*} caches
     * @param {(url: string) => Promise<*>} network
     */
    function throughWorker(caches, network) {
        return async (/** @type {string} */ url) => {
            if (marked(url)) return await network(url);
            const folder = /\/b\/([^/]+)\//.exec(url);
            const cached = folder === null || folder[1] === undefined ? undefined : await caches.match(url, { cacheName: buildCacheName(decodeURIComponent(folder[1])) });
            return cached ?? await network(url);
        };
    }

    test("a release published again with other bytes is fetched again, though its download was whole", async () => {
        const caches = fakeCaches();
        const version = "v0.1.0-9-gbbbbbbbb";
        const worker = buildFileUrl(ROOT, version, "engine-worker.js");
        const published = (/** @type {string} */ bytes) => hashed({ ...MANIFEST, version, files: ["engine-worker.js"] }, () => bytes);
        const network = (/** @type {string} */ bytes) => server({ [new URL("build.json", ROOT).href]: JSON.stringify(published(bytes)), [worker]: bytes });
        const state = { registry: { ...emptyRegistry(), live: "v0.1.0-5-gaaaaaaaa" } };
        await lookForUpdates(caches, throughWorker(caches, network("code of another build")), ROOT, state, { prune: false });
        expect(state.registry.next).toBe(version);
        await lookForUpdates(caches, throughWorker(caches, network("code of this build")), ROOT, state, { prune: false });
        expect(await caches.stores.get(buildCacheName(version))?.get(worker)?.text()).toBe("code of this build");
        expect(JSON.parse(await caches.stores.get(buildCacheName(version))?.get(buildFileUrl(ROOT, version, "build.json"))?.text() ?? "null")).toEqual(published("code of this build"));
        expect(state.registry.next).toBe(version);
    });

    test("after the live build did not load, its files are checked again, and a damaged one is fetched again", async () => {
        const caches = fakeCaches();
        const live = hashed({ ...MANIFEST, version: "v0.1.0-5-gaaaaaaaa" }, (url) => "code of " + url);
        const network = server(Object.fromEntries([
            [buildFileUrl(ROOT, live.version, "build.json"), JSON.stringify(live)],
            ...live.files.map((file) => [buildFileUrl(ROOT, live.version, file), "code of " + buildFileUrl(ROOT, live.version, file)]),
        ]));
        await download(caches, network, ROOT, live);
        const main = buildFileUrl(ROOT, live.version, "main-1.js");
        await (await caches.open(buildCacheName(live.version))).put(main, new FakeResponse("code of half"));
        const state = { registry: { ...emptyRegistry(), live: live.version } };
        // An ordinary look leaves a whole live build as it is.
        await lookForUpdates(caches, throughWorker(caches, network), ROOT, state, { prune: false });
        expect(await caches.stores.get(buildCacheName(live.version))?.get(main)?.text()).toBe("code of half");
        await lookForUpdates(caches, throughWorker(caches, network), ROOT, state, { prune: false, recheck: true });
        expect(await caches.stores.get(buildCacheName(live.version))?.get(main)?.text()).toBe("code of " + main);
    });

    /** A live build downloaded whole, the network that serves it, and its file `main-1.js`. */
    async function liveHere() {
        const caches = fakeCaches();
        const live = hashed({ ...MANIFEST, version: "v0.1.0-5-gaaaaaaaa" }, (url) => "code of " + url);
        const network = server(Object.fromEntries([
            [buildFileUrl(ROOT, live.version, "build.json"), JSON.stringify(live)],
            ...live.files.map((file) => [buildFileUrl(ROOT, live.version, file), "code of " + buildFileUrl(ROOT, live.version, file)]),
        ]));
        await download(caches, network, ROOT, live);
        return { caches, live, network, main: buildFileUrl(ROOT, live.version, "main-1.js") };
    }

    test("a check of the live build's files that leaves it whole is recorded with its time, and read back", async () => {
        const { caches, live, network, main } = await liveHere();
        await (await caches.open(buildCacheName(live.version))).put(main, new FakeResponse("code of half"));
        const state = { registry: { ...emptyRegistry(), live: live.version } };
        await lookForUpdates(caches, throughWorker(caches, network), ROOT, state, { prune: false, recheck: true, nowMillis: 77 });
        expect(await caches.stores.get(buildCacheName(live.version))?.get(main)?.text()).toBe("code of " + main);
        expect(state.registry.checked).toEqual({ version: live.version, atMillis: 77 });
        expect((await readRegistry(caches, ROOT)).checked).toEqual({ version: live.version, atMillis: 77 });
        // A check that can't make it whole (offline) is not recorded.
        const offline = { registry: { ...emptyRegistry(), live: live.version } };
        await lookForUpdates(fakeCaches(), server({}), ROOT, offline, { prune: false, recheck: true, nowMillis: 78 });
        expect(offline.registry.checked).toBeUndefined();
    });

    test("a file missing from a live build's cache that holds its build.json is damage: any look fetches it again", async () => {
        const { caches, live, network, main } = await liveHere();
        await (await caches.open(buildCacheName(live.version))).delete(main);
        expect(await isComplete(caches, ROOT, live.version)).toBe(true);
        const state = { registry: { ...emptyRegistry(), live: live.version } };
        await lookForUpdates(caches, throughWorker(caches, network), ROOT, state, { prune: false });
        expect(await caches.stores.get(buildCacheName(live.version))?.get(main)?.text()).toBe("code of " + main);
    });

    test("a live build's build.json damaged in its cache is read from vau.place past it, and put back by any look", async () => {
        const { caches, live, network } = await liveHere();
        const manifestUrl = buildFileUrl(ROOT, live.version, "build.json");
        await (await caches.open(buildCacheName(live.version))).put(manifestUrl, new FakeResponse("{ cut off"));
        expect(await fetchBuildManifest(throughWorker(caches, network), ROOT, live.version)).toEqual(live);
        expect(await fetchBuildManifest(throughWorker(caches, server({})), ROOT, live.version)).toBeUndefined();
        const state = { registry: { ...emptyRegistry(), live: live.version } };
        await lookForUpdates(caches, throughWorker(caches, network), ROOT, state, { prune: false });
        expect(JSON.parse(await caches.stores.get(buildCacheName(live.version))?.get(manifestUrl)?.text() ?? "null")).toEqual(live);
    });

    test("a new release takes the files it shares with the builds and half downloads here from them, fetching only the rest", async () => {
        const caches = fakeCaches();
        // Only the engine worker differs between builds, as the name of every other file is its content's.
        const bodyOf = (/** @type {string} */ url) => (url.endsWith("engine-worker.js") ? "engine of " + url : "code of " + url.split("/").pop());
        const at = (/** @type {string} */ version) => hashed({ ...MANIFEST, version }, bodyOf);
        const network = (/** @type {string} */ url) => (plain(url).endsWith("/a/volodyslav/build.json") ? new FakeResponse(JSON.stringify(at("v0.1.0-9-gbbbbbbb"))) : new FakeResponse(bodyOf(plain(url))));
        await download(caches, network, ROOT, at("v0.1.0-5-gaaaaaaa"));
        // A half download of a release the newest takes the place of.
        await (await caches.open(buildCacheName("v0.1.0-7-gaaaaaaa"))).put(buildFileUrl(ROOT, "v0.1.0-7-gaaaaaaa", "assets/x-1.js"), new FakeResponse(bodyOf("assets/x-1.js")));
        const fetched = [];
        const state = { registry: { ...emptyRegistry(), live: "v0.1.0-5-gaaaaaaa", next: "v0.1.0-7-gaaaaaaa" } };
        await writeRegistry(caches, ROOT, state.registry);
        await lookForUpdates(caches, async (/** @type {string} */ url) => { fetched.push(plain(url)); return network(url); }, ROOT, state, { prune: true });
        expect(fetched).toEqual([new URL("build.json", ROOT).href, buildFileUrl(ROOT, "v0.1.0-9-gbbbbbbb", "engine-worker.js")]);
        expect(await completeBuilds(caches, ROOT)).toEqual(["v0.1.0-9-gbbbbbbb", "v0.1.0-5-gaaaaaaa"]);
        expect(await caches.stores.get(buildCacheName("v0.1.0-9-gbbbbbbb"))?.get(buildFileUrl(ROOT, "v0.1.0-9-gbbbbbbb", "main-1.js"))?.text()).toBe("code of main-1.js");
    });

    test("as a start begins, the newest release is downloaded if it may be the update, and no registry is written", async () => {
        const caches = fakeCaches();
        const newest = hashed({ ...MANIFEST, version: "v0.1.0-9-gbbbbbbb", files: ["boot-1.js"] });
        const fetcher = server({ [new URL("build.json", ROOT).href]: JSON.stringify(newest), [buildFileUrl(ROOT, newest.version, "boot-1.js")]: "code" });
        await downloadNewest(caches, fetcher, ROOT, { ...emptyRegistry(), live: "v0.1.0-10-gaaaaaaa" });
        expect(await isComplete(caches, ROOT, newest.version)).toBe(false);
        await downloadNewest(caches, fetcher, ROOT, { ...emptyRegistry(), live: "v0.1.0-5-gaaaaaaa" });
        expect(await isComplete(caches, ROOT, newest.version)).toBe(true);
        expect(await readRegistry(caches, ROOT)).toEqual(emptyRegistry());
    });

    test("a release whose name is not ordered after the data's is not downloaded, and is named as refused", async () => {
        const caches = fakeCaches();
        const final = hashed({ ...MANIFEST, version: "v0.3.1", files: [] });
        const state = { registry: { ...emptyRegistry(), live: "v0.3.1-rc2" } };
        await lookForUpdates(caches, server({ [new URL("build.json", ROOT).href]: JSON.stringify(final) }), ROOT, state, { prune: false });
        expect(state.registry.next).toBeUndefined();
        expect(state.refused).toBe("v0.3.1");
        const live = { registry: { ...emptyRegistry(), live: "v0.3.1" } };
        await lookForUpdates(caches, server({ [new URL("build.json", ROOT).href]: JSON.stringify(final) }), ROOT, live, { prune: false });
        expect(live.refused).toBeUndefined();
    });

    test("a release that goes back is not downloaded", async () => {
        const caches = fakeCaches();
        const older = hashed({ ...MANIFEST, version: "v0.1.0-5-gaaaaaaaa", files: [] });
        const state = { registry: { ...emptyRegistry(), live: "v0.1.0-9-gbbbbbbbb" } };
        await lookForUpdates(caches, server({ [new URL("build.json", ROOT).href]: JSON.stringify(older) }), ROOT, state, { prune: false });
        expect(state.registry.next).toBeUndefined();
        expect(state.refused).toBeUndefined();
        expect(await isComplete(caches, ROOT, older.version)).toBe(false);
    });

    test("old builds are pruned while the download of a new one fails, and live and next are kept", async () => {
        const caches = fakeCaches();
        const put = async (/** @type {string} */ version) => {
            await download(caches, server({}), ROOT, hashed({ ...MANIFEST, version, files: [] }));
        };
        for (const version of ["v0.1.0-3-gaaaaaaa", "v0.1.0-5-gaaaaaaa", "v0.1.0-7-gaaaaaaa"]) await put(version);
        const newest = hashed({ ...MANIFEST, version: "v0.1.0-9-gbbbbbbb", files: ["boot-1.js"] });
        // The newest release's file cannot be fetched: its download fails halfway.
        const fetcher = server({ [new URL("build.json", ROOT).href]: JSON.stringify(newest) });
        const state = { registry: { ...emptyRegistry(), live: "v0.1.0-5-gaaaaaaa", next: "v0.1.0-7-gaaaaaaa" } };
        await writeRegistry(caches, ROOT, state.registry);
        await expect(lookForUpdates(caches, fetcher, ROOT, state, { prune: true })).rejects.toThrow();
        expect(state.registry.next).toBe("v0.1.0-7-gaaaaaaa");
        expect(await completeBuilds(caches, ROOT)).toEqual(["v0.1.0-7-gaaaaaaa", "v0.1.0-5-gaaaaaaa"]);
        // The newest release's half download stays, so the next look goes on with it.
        expect([...caches.stores.keys()].filter((name) => name.startsWith("vy-build-")).sort())
            .toEqual([buildCacheName("v0.1.0-5-gaaaaaaa"), buildCacheName("v0.1.0-7-gaaaaaaa"), buildCacheName("v0.1.0-9-gbbbbbbb")]);
    });

    test("a newer release taking next's place prunes the old next in the same look, once the registry names the new one", async () => {
        const caches = fakeCaches();
        for (const version of ["v0.1.0-5-gaaaaaaa", "v0.1.0-7-gaaaaaaa"]) await download(caches, server({}), ROOT, hashed({ ...MANIFEST, version, files: [] }));
        const newest = hashed({ ...MANIFEST, version: "v0.1.0-9-gbbbbbbb", files: [] });
        const state = { registry: { ...emptyRegistry(), live: "v0.1.0-5-gaaaaaaa", next: "v0.1.0-7-gaaaaaaa" } };
        await lookForUpdates(caches, server({ [new URL("build.json", ROOT).href]: JSON.stringify(newest) }), ROOT, state, { prune: true });
        expect(state.registry.next).toBe(newest.version);
        expect(await completeBuilds(caches, ROOT)).toEqual([newest.version, "v0.1.0-5-gaaaaaaa"]);
    });

    test("a half download of an older release goes, and the newest one's files fetched already are not fetched again", async () => {
        const caches = fakeCaches();
        for (const version of ["v0.1.0-5-gaaaaaaa"]) await download(caches, server({}), ROOT, hashed({ ...MANIFEST, version, files: [] }));
        const older = hashed({ ...MANIFEST, version: "v0.1.0-7-gaaaaaaa", files: ["boot-1.js", "main-1.js"] });
        await download(caches, server({ [buildFileUrl(ROOT, older.version, "boot-1.js")]: "code" }), ROOT, older).catch(() => undefined);
        const newest = hashed({ ...MANIFEST, version: "v0.1.0-9-gbbbbbbb", files: ["boot-1.js", "main-1.js"] });
        const firstHalf = server({ [new URL("build.json", ROOT).href]: JSON.stringify(newest), [buildFileUrl(ROOT, newest.version, "boot-1.js")]: "code" });
        const state = { registry: { ...emptyRegistry(), live: "v0.1.0-5-gaaaaaaa" } };
        await expect(lookForUpdates(caches, firstHalf, ROOT, state, { prune: true })).rejects.toThrow();
        expect(caches.stores.has(buildCacheName(older.version))).toBe(false);
        const fetched = [];
        const secondHalf = async (/** @type {string} */ url) => {
            fetched.push(plain(url));
            return await server({ [new URL("build.json", ROOT).href]: JSON.stringify(newest), [buildFileUrl(ROOT, newest.version, "main-1.js")]: "code" })(url);
        };
        await lookForUpdates(caches, secondHalf, ROOT, state, { prune: true });
        expect(state.registry.next).toBe(newest.version);
        expect(fetched).not.toContain(buildFileUrl(ROOT, newest.version, "boot-1.js"));
        expect(await completeBuilds(caches, ROOT)).toEqual([newest.version, "v0.1.0-5-gaaaaaaa"]);
    });

    test("with the registry not written, every build goes but the one open, those the registry here names and the newest half download", async () => {
        const caches = fakeCaches();
        for (const version of ["v0.1.0-3-gaaaaaaa", "v0.1.0-5-gaaaaaaa", "v0.1.0-7-gaaaaaaa"]) await download(caches, server({}), ROOT, hashed({ ...MANIFEST, version, files: [] }));
        // Two half downloads: only the newest release's stays.
        for (const version of ["v0.1.0-8-gaaaaaaa", "v0.1.0-9-gbbbbbbb"]) {
            await download(caches, server({ [buildFileUrl(ROOT, version, "boot-1.js")]: "code" }), ROOT, hashed({ ...MANIFEST, version, files: ["boot-1.js", "main-1.js"] })).catch(() => undefined);
        }
        // The registry here still names the build before the update; the update to 7
        // went through, but the write that names it live failed.
        await writeRegistry(caches, ROOT, { ...emptyRegistry(), live: "v0.1.0-5-gaaaaaaa", next: "v0.1.0-7-gaaaaaaa" });
        const state = { registry: { ...emptyRegistry(), live: "v0.1.0-7-gaaaaaaa" } };
        // Offline: no release is read.
        await lookForUpdates(caches, server({}), ROOT, state, { prune: true });
        expect([...caches.stores.keys()].filter((name) => name.startsWith("vy-build-")).sort())
            .toEqual(["v0.1.0-5-gaaaaaaa", "v0.1.0-7-gaaaaaaa", "v0.1.0-9-gbbbbbbb"].map(buildCacheName));
    });

    test("a registry that cannot be read holds back every build", async () => {
        const caches = fakeCaches();
        for (const version of ["v0.1.0-3-gaaaaaaa", "v0.1.0-5-gaaaaaaa"]) await download(caches, server({}), ROOT, hashed({ ...MANIFEST, version, files: [] }));
        const refusing = { ...caches, match: async () => { throw Object.assign(new Error("File error: No device space"), { name: "NS_ERROR_FILE_NO_DEVICE_SPACE" }); } };
        const state = { registry: { ...emptyRegistry(), live: "v0.1.0-5-gaaaaaaa" } };
        await expect(lookForUpdates(refusing, server({}), ROOT, state, { prune: true })).rejects.toThrow();
        expect(await completeBuilds(caches, ROOT)).toEqual(["v0.1.0-5-gaaaaaaa", "v0.1.0-3-gaaaaaaa"]);
    });

    test("without the registry naming the data's build, nothing is pruned when the download fails", async () => {
        const caches = fakeCaches();
        await download(caches, server({}), ROOT, hashed({ ...MANIFEST, version: "v0.1.0-3-gaaaaaaa", files: [] }));
        const newest = hashed({ ...MANIFEST, version: "v0.1.0-9-gbbbbbbb", files: ["boot-1.js"] });
        const state = { registry: { ...emptyRegistry(), live: "v0.1.0-5-gaaaaaaa" } };
        await expect(lookForUpdates(caches, server({ [new URL("build.json", ROOT).href]: JSON.stringify(newest) }), ROOT, state, { prune: false })).rejects.toThrow();
        expect(await isComplete(caches, ROOT, "v0.1.0-3-gaaaaaaa")).toBe(true);
    });
});
