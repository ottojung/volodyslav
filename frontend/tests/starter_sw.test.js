/**
 * The starter's service worker (`src/starter/sw.js`), run in a sandbox that stands in
 * for a service worker's scope: each build's files come from that build's own cache,
 * pages from the starter's, a new starter deletes only older starters' caches, and a
 * starter whose files do not match their hashes is never installed.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createHash, webcrypto } = require("crypto");

const SCOPE = "https://vau.place/a/volodyslav/";
const FILES = ["index.html", "starter.js", "choose.js", "manifest.json", "icon-192.png"];

/** What the fake network serves at `url`. @param {string} url */
const served = (url) => "network " + url;

/** The worker as the release step writes it, its files listed with the hash of what the network serves. */
function released() {
    const listed = Object.fromEntries(FILES.map((file) => [file, createHash("sha256").update(served(SCOPE + file)).digest("hex")]));
    return fs.readFileSync(path.join(__dirname, "..", "src", "starter", "sw.js"), "utf8")
        .replace('{ "__STARTER_FILES__": "" }', JSON.stringify(listed))
        .replace("__STARTER_HASH__", "new");
}

/** Minimal `Headers`: what was given, read by name. */
class FakeHeaders {
    /** @param {Record<string, string>} given */
    constructor(given) { this.all = { ...given }; }
    /** @param {string} name */
    get(name) { return this.all[name.toLowerCase()] ?? null; }
}

/** A minimal `Response`. */
class FakeResponse {
    /** @param {unknown} body @param {{ status?: number, headers?: Record<string, string> }} [init] */
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; this.ok = this.status < 300; this.headers = new FakeHeaders(init.headers ?? {}); }
    async arrayBuffer() {
        const bytes = new TextEncoder().encode(String(this.body));
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
}

/** The text of what the worker answered. @param {*} answer */
function textOf(answer) {
    const body = answer?.body;
    return typeof body === "string" ? body : Buffer.from(body).toString("utf8");
}

/** @param {{ serve?: (url: string) => string, headers?: Record<string, string> }} [how] */
function sandbox(how = {}) {
    /** @type {Map<string, Map<string, unknown>>} */
    const stores = new Map();
    /** @type {Record<string, (event: *) => void>} */
    const handlers = {};
    const fetched = [];
    /** @type {Array<{ url: string, cache: string | undefined }>} */
    const installed = [];
    const serve = how.serve ?? served;
    const scope = {
        registration: { scope: SCOPE },
        skipWaiting: jest.fn(async () => undefined),
        clients: { claim: jest.fn(async () => undefined), get: async () => undefined, matchAll: async () => [] },
        addEventListener: (/** @type {string} */ type, /** @type {*} */ handler) => { handlers[type] = handler; },
        caches: {
            open: async (/** @type {string} */ name) => {
                const store = stores.get(name) ?? new Map();
                stores.set(name, store);
                return {
                    put: async (/** @type {string} */ url, /** @type {unknown} */ response) => { store.set(url, response); },
                    match: async (/** @type {string} */ url) => store.get(url),
                };
            },
            match: async (/** @type {string} */ url, /** @type {*} */ { cacheName }) => stores.get(cacheName)?.get(url),
            keys: async () => [...stores.keys()],
            delete: async (/** @type {string} */ name) => stores.delete(name),
        },
        fetch: async (/** @type {*} */ request) => {
            if (request.cache === "reload") installed.push(request);
            else fetched.push(request.url);
            return new FakeResponse(serve(request.url), { headers: how.headers ?? {} });
        },
        crypto: webcrypto,
        TextEncoder,
        URL,
        Request: class FakeRequest {
            /** @param {string} url @param {{ cache?: string }} [init] */
            constructor(url, init = {}) { this.url = url; this.cache = init.cache; }
        },
        Response: FakeResponse,
        // jsdom has none: what the far port is sent reaches the near port's handler.
        MessageChannel: class FakeChannel {
            constructor() {
                /** @type {{ onmessage: ((event: { data: unknown }) => void) | null }} */
                this.port1 = { onmessage: null };
                this.port2 = { postMessage: (/** @type {unknown} */ data) => { this.port1.onmessage?.({ data }); } };
            }
        },
        setTimeout,
        clearTimeout,
        Uint8Array,
    };
    vm.runInNewContext(released(), scope);
    return { scope, stores, handlers, fetched, installed };
}

/** @param {*} handler @param {{ url: string, mode?: string, method?: string }} request */
async function fetchEvent(handler, request) {
    let answer;
    /** @type {Array<Promise<unknown>>} */
    const waits = [];
    handler({
        request: { method: "GET", mode: "cors", ...request },
        clientId: "",
        resultingClientId: "",
        respondWith: (/** @type {*} */ promise) => { answer = promise; },
        waitUntil: (/** @type {Promise<unknown>} */ promise) => { waits.push(promise); },
    });
    const answered = answer === undefined ? undefined : await answer;
    await Promise.all(waits);
    return answered;
}

describe("the starter's service worker", () => {
    test("serves a build's file from that build's cache, and from the network when it lacks it", async () => {
        const { stores, handlers, fetched } = sandbox();
        const url = SCOPE + "b/v1/assets/main-1.js";
        stores.set("vy-build-v1", new Map([[url, new FakeResponse("cached main")]]));
        expect(textOf(await fetchEvent(handlers.fetch, { url }))).toBe("cached main");
        expect(textOf(await fetchEvent(handlers.fetch, { url: SCOPE + "b/v2/assets/main-2.js" }))).toBe("network " + SCOPE + "b/v2/assets/main-2.js");
        expect(fetched).toEqual([SCOPE + "b/v2/assets/main-2.js"]);
        // No cache is made for a build only asked for.
        expect([...stores.keys()]).toEqual(["vy-build-v1"]);
    });

    test("answers every page in its scope with the starter, offline too", async () => {
        const { handlers } = sandbox();
        let installed;
        handlers.install({ waitUntil: (/** @type {Promise<void>} */ promise) => { installed = promise; } });
        await installed;
        expect(textOf(await fetchEvent(handlers.fetch, { url: SCOPE + "entry/abc", mode: "navigate" }))).toBe("network " + SCOPE + "index.html");
        expect(textOf(await fetchEvent(handlers.fetch, { url: SCOPE + "choose.js" }))).toBe("network " + SCOPE + "choose.js");
    });

    test("a starter cache the browser cleared, the service worker kept, is filled again from the network, checked, so the app opens offline again", async () => {
        const network = { offline: false };
        const { handlers, stores } = sandbox({ serve: (url) => { if (network.offline) throw new Error("offline"); return served(url); } });
        let installed;
        handlers.install({ waitUntil: (/** @type {Promise<void>} */ promise) => { installed = promise; } });
        await installed;
        stores.delete("vy-starter-new");
        // Online, the page comes from the network as it is asked, and the cache is filled.
        expect(textOf(await fetchEvent(handlers.fetch, { url: SCOPE + "entry/abc", mode: "navigate" }))).toBe("network " + SCOPE + "entry/abc");
        expect([...stores.get("vy-starter-new")?.keys() ?? []].sort()).toEqual(FILES.map((file) => SCOPE + file).sort());
        network.offline = true;
        expect(textOf(await fetchEvent(handlers.fetch, { url: SCOPE + "entry/abc", mode: "navigate" }))).toBe("network " + SCOPE + "index.html");
        expect(textOf(await fetchEvent(handlers.fetch, { url: SCOPE + "starter.js" }))).toBe("network " + SCOPE + "starter.js");
    });

    test("a starter cache filled again keeps no file of another release", async () => {
        const network = { other: false };
        const { handlers, stores } = sandbox({ serve: (url) => (network.other && url.endsWith("choose.js") ? "choose.js of another release" : served(url)) });
        let installed;
        handlers.install({ waitUntil: (/** @type {Promise<void>} */ promise) => { installed = promise; } });
        await installed;
        stores.delete("vy-starter-new");
        network.other = true;
        await fetchEvent(handlers.fetch, { url: SCOPE + "starter.js" });
        expect([...stores.get("vy-starter-new")?.keys() ?? []].sort()).toEqual(FILES.filter((file) => file !== "choose.js").map((file) => SCOPE + file).sort());
    });

    test("stores every starter file it lists, fetched past the HTTP cache", async () => {
        const { handlers, installed, stores, scope } = sandbox();
        let done;
        handlers.install({ waitUntil: (/** @type {Promise<void>} */ promise) => { done = promise; } });
        await done;
        expect(installed.map((request) => request.url).sort()).toEqual(FILES.map((file) => SCOPE + file).sort());
        expect([...stores.get("vy-starter-new")?.keys() ?? []].sort()).toEqual(FILES.map((file) => SCOPE + file).sort());
        expect(scope.skipWaiting).toHaveBeenCalled();
    });

    test("a starter file kept keeps only its type of the server's headers, as its body is the bytes decoded", async () => {
        const { handlers, stores } = sandbox({ headers: { "content-type": "text/javascript", "content-encoding": "gzip", "content-length": "17" } });
        let done;
        handlers.install({ waitUntil: (/** @type {Promise<void>} */ promise) => { done = promise; } });
        await done;
        const kept = stores.get("vy-starter-new")?.get(SCOPE + "starter.js");
        expect(kept).toMatchObject({ headers: { all: { "content-type": "text/javascript" } } });
        expect(kept).not.toMatchObject({ headers: { all: { "content-encoding": "gzip" } } });
        expect(textOf(kept)).toBe("network " + SCOPE + "starter.js");
    });

    test("a starter file that does not match its hash fails the install, so the old starter stays", async () => {
        const { handlers, scope } = sandbox({ serve: (url) => (url.endsWith("choose.js") ? "choose.js of another release" : served(url)) });
        let done;
        handlers.install({ waitUntil: (/** @type {Promise<void>} */ promise) => { done = promise; } });
        await expect(done).rejects.toThrow("is not the file this starter was released with");
        expect(scope.skipWaiting).not.toHaveBeenCalled();
    });

    test("leaves a build's file asked past its cache to the network, though the cache holds it", async () => {
        const { stores, handlers } = sandbox();
        const url = SCOPE + "b/v1/assets/main-1.js";
        stores.set("vy-build-v1", new Map([[url, new FakeResponse("damaged main")]]));
        expect(await fetchEvent(handlers.fetch, { url: url + "?vy-past-cache=1" })).toBeUndefined();
        expect(textOf(await fetchEvent(handlers.fetch, { url }))).toBe("damaged main");
    });

    test("leaves the newest release's build.json, vau.place and other sites to the network", async () => {
        const { handlers } = sandbox();
        expect(await fetchEvent(handlers.fetch, { url: SCOPE + "build.json" })).toBeUndefined();
        expect(await fetchEvent(handlers.fetch, { url: "https://vau.place/_skrynia/" })).toBeUndefined();
        expect(await fetchEvent(handlers.fetch, { url: SCOPE + "b/v1/x.js", method: "POST" })).toBeUndefined();
    });

    test("a new starter takes over and deletes only older starters' caches", async () => {
        const { scope, stores, handlers } = sandbox();
        for (const name of ["vy-starter-old", "vy-build-v1", "vy-build-v2", "vy-registry"]) stores.set(name, new Map());
        let installed;
        handlers.install({ waitUntil: (/** @type {Promise<void>} */ promise) => { installed = promise; } });
        await installed;
        let activated;
        handlers.activate({ waitUntil: (/** @type {Promise<void>} */ promise) => { activated = promise; } });
        await activated;
        expect([...stores.keys()].sort()).toEqual(["vy-build-v1", "vy-build-v2", "vy-registry", "vy-starter-new"]);
        expect(scope.skipWaiting).toHaveBeenCalled();
        expect(scope.clients.claim).toHaveBeenCalled();
    });

    test("an element's request under api/ is asked of every tab of the app, and answered by the one that runs the engine, not the first tab", async () => {
        const { scope, handlers } = sandbox();
        const asked = [];
        /** @param {string} id @param {boolean} runsEngine @param {string} url */
        const tab = (id, runsEngine, url) => ({
            id,
            url,
            postMessage: (/** @type {unknown} */ _message, /** @type {Array<*>} */ [port]) => {
                asked.push(id);
                if (runsEngine) port.postMessage({ ok: true, status: 200, body: new Uint8Array([1, 2, 3]), headers: { "content-type": "image/jpeg" } });
            },
        });
        /** @type {Record<string, *>} */
        const tabs = {
            "tab-elsewhere": tab("tab-elsewhere", false, SCOPE + "entry/abc"),
            "tab-engine": tab("tab-engine", true, SCOPE),
            // Another page of the site, outside the app, is not asked.
            "tab-other-page": tab("tab-other-page", false, "https://vau.place/a/other/"),
        };
        // Browsers give the clients of their lists of locks in ids no client matches.
        scope.clients.get = async () => undefined;
        scope.clients.matchAll = async () => [tabs["tab-elsewhere"], tabs["tab-other-page"], tabs["tab-engine"]];
        const answer = await fetchEvent(handlers.fetch, { url: SCOPE + "api/assets/x.jpg" });
        expect(asked).toEqual(["tab-elsewhere", "tab-engine"]);
        expect(answer.status).toBe(200);
        expect(answer.headers.get("content-type")).toBe("image/jpeg");
    });

    test("with no tab of the app open, an element's request under api/ goes to the network", async () => {
        const { handlers } = sandbox();
        expect(textOf(await fetchEvent(handlers.fetch, { url: SCOPE + "api/assets/x.jpg" }))).toBe("network " + SCOPE + "api/assets/x.jpg");
    });
});
