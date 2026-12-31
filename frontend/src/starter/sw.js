/**
 * The starter's service worker (`docs/specs/skrynia-browser-runtime.md`, "Installing
 * and updating the app"). A classic script with no imports.
 *
 * It touches no data and replaces no build: it keeps the starter's own files, so the
 * app opens offline, and serves each build's files from that build's own cache, which
 * the starter page fills (`registry.js`), but for a file the starter asks for past that
 * cache, which goes to the network. A new service worker comes with a new
 * starter, takes over at once and deletes only older starters' caches, never a build's.
 * It installs only once every starter file it fetched matches the hash the release
 * gave it, so a release published halfway, which serves files of two starters, never
 * becomes the starter: the install fails, the old service worker keeps serving the old
 * starter, and the browser tries the new one again at a later start.
 * An element's request under `api/`, such as an `<img>` of a photo, is answered by the
 * tab that runs the engine, as there is no server.
 */
{
    // The release step puts each starter file's SHA-256 here, and a hash of them in the
    // cache name, so a new starter is a new service worker
    // (`frontend/build/release_layout.js`).
    /** @type {Record<string, string>} */
    const STARTER_FILES = { "__STARTER_FILES__": "" };
    const STARTER_CACHE = "vy-starter-" + "__STARTER_HASH__";
    const ENGINE_ANSWER_MILLIS = 30000;
    /** A build's file asked with this in its query goes to vau.place, past the build's cache. */
    const PAST_CACHE = "vy-past-cache";

    /** @param {ArrayBuffer} bytes @returns {Promise<string>} */
    const sha256Hex = async (bytes) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

    /**
     * Fetch a starter file past the HTTP cache and keep it, or fail when its bytes do
     * not match the hash the release gave it.
     * @param {Cache} cache
     * @param {string} url
     * @param {string} hash
     */
    const keepChecked = async (cache, url, hash) => {
        const response = await fetch(new Request(url, { cache: "reload" }));
        if (!response.ok) throw new Error(`Fetching ${url} answered ${String(response.status)}`);
        const bytes = await response.arrayBuffer();
        if ((await sha256Hex(bytes)) !== hash) throw new Error(`${url} is not the file this starter was released with`);
        // Only its type is kept: the body is the decoded bytes, so the server's length and
        // encoding, of a gzipped answer for one, would not describe it.
        const type = response.headers.get("content-type");
        await cache.put(url, new Response(bytes, { status: response.status, headers: type === null ? {} : { "content-type": type } }));
    };

    /**
     * @param {unknown} scope
     * @returns {scope is ServiceWorkerGlobalScope}
     */
    const isServiceWorker = (scope) => typeof scope === "object" && scope !== null && "registration" in scope && "skipWaiting" in scope;

    /**
     * Ask every tab of the app for an element's request: only the one that runs the
     * engine answers (`frontend/src/engine/bridge.js`), as the engine runs in one tab at
     * a time (the Web Lock, `lock.js`), so the request reaches it whichever tab or frame
     * it came from, with no client id to match, which browsers do not give alike. A tab
     * of the app is one under its own address (`root`); other pages of the site are not
     * asked.
     * @param {ServiceWorkerGlobalScope} worker
     * @param {URL} root
     * @param {Request} request
     * @returns {Promise<Response>}
     */
    const askEngine = async (worker, root, request) => {
        const all = await worker.clients.matchAll({ type: "window", includeUncontrolled: true });
        const windows = all.filter((client) => client.url.startsWith(root.href));
        if (windows.length === 0) return fetch(request);
        /** @type {unknown} */
        const answer = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(undefined), ENGINE_ANSWER_MILLIS);
            for (const client of windows) {
                const channel = new MessageChannel();
                channel.port1.onmessage = (event) => {
                    clearTimeout(timer);
                    resolve(event.data);
                };
                client.postMessage({ type: "volodyslav-engine-request", url: request.url }, [channel.port2]);
            }
        });
        if (answer === null || typeof answer !== "object" || !("ok" in answer) || answer.ok !== true) {
            return new Response("The engine did not answer.", { status: 504 });
        }
        const status = "status" in answer && typeof answer.status === "number" ? answer.status : 500;
        const body = "body" in answer && answer.body instanceof Uint8Array ? new Uint8Array(answer.body) : null;
        /** @type {Record<string, string>} */
        const headers = {};
        const given = "headers" in answer ? answer.headers : undefined;
        if (given !== null && typeof given === "object") {
            for (const [name, value] of Object.entries(given)) if (typeof value === "string") headers[name] = value;
        }
        return new Response(status === 204 ? null : body, { status, headers });
    };

    /**
     * A file from `cacheName`, or from the network when that cache lacks it.
     * @param {string} cacheName
     * @param {string} url
     * @param {Request} request
     * @returns {Promise<Response>}
     */
    const cachedOrFetched = async (cacheName, url, request) => {
        const cached = await caches.match(url, { cacheName });
        return cached ?? fetch(request);
    };

    /** The refill of the starter's cache under way, if any (`refill`). @type {Promise<void> | undefined} */
    let refilling = undefined;

    /**
     * Fetch again, checked as the install checks them, the starter files the starter's
     * cache lacks. A browser may clear Cache Storage and keep the service worker, whose
     * install, which filled that cache, does not run again: without this the app would
     * not open offline again. A file whose bytes are not the ones this starter was
     * released with is not kept; it belongs to a newer starter, which installs itself.
     * One refill runs at a time.
     * @param {URL} root
     * @returns {Promise<void>}
     */
    const refill = (root) => {
        if (refilling === undefined) {
            refilling = caches.open(STARTER_CACHE)
                // Every file has its try, whatever another's: one that does not match
                // holds back none that does.
                .then((cache) => Promise.allSettled(Object.entries(STARTER_FILES).map(async ([file, hash]) => {
                    const url = new URL(file, root).href;
                    if ((await cache.match(url)) === undefined) await keepChecked(cache, url, hash);
                })))
                .then(() => undefined)
                .finally(() => { refilling = undefined; });
        }
        return refilling;
    };

    /**
     * Answer a starter file, `url`, from the starter's cache, or from the network when
     * the cache lacks it, which then fills the cache again (`refill`).
     * @param {FetchEvent} event
     * @param {URL} root
     * @param {string} url
     */
    const starterFile = (event, root, url) => {
        const cached = caches.match(url, { cacheName: STARTER_CACHE });
        event.waitUntil(cached.then((hit) => (hit === undefined ? refill(root) : undefined)).catch(() => undefined));
        event.respondWith(cached.then((hit) => hit ?? fetch(event.request)));
    };

    /** @param {ServiceWorkerGlobalScope} worker */
    const serve = (worker) => {
        const scope = () => new URL(worker.registration.scope);
        worker.addEventListener("install", (event) => {
            // Past the HTTP cache, so a new starter never keeps an older copy of a file.
            event.waitUntil(caches.open(STARTER_CACHE)
                .then((cache) => Promise.all(Object.entries(STARTER_FILES).map(([file, hash]) => keepChecked(cache, new URL(file, scope()).href, hash))))
                .then(() => worker.skipWaiting()));
        });
        worker.addEventListener("activate", (event) => {
            event.waitUntil(caches.keys()
                .then((names) => Promise.all(names.filter((name) => name.startsWith("vy-starter-") && name !== STARTER_CACHE).map((name) => caches.delete(name))))
                .then(() => worker.clients.claim()));
        });
        worker.addEventListener("fetch", (event) => {
            const request = event.request;
            const root = scope();
            const url = new URL(request.url);
            if (request.method !== "GET" || url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) return;
            const rest = url.pathname.slice(root.pathname.length);
            if (rest.startsWith("b/")) {
                // The starter asks so for a file it fetches again because the build's cache
                // holds it damaged or not at all (`registry.js`, `pastCache`).
                if (url.searchParams.has(PAST_CACHE)) return;
                const version = decodeURIComponent(rest.split("/")[1] ?? "");
                event.respondWith(cachedOrFetched("vy-build-" + version, url.origin + url.pathname, request));
            } else if (rest.startsWith("api/")) {
                event.respondWith(askEngine(worker, root, request));
            } else if (request.mode === "navigate") {
                starterFile(event, root, new URL("index.html", root).href);
            } else if (Object.prototype.hasOwnProperty.call(STARTER_FILES, rest)) {
                starterFile(event, root, url.origin + url.pathname);
            }
        });
    };

    const scope = globalThis;
    if (isServiceWorker(scope)) serve(scope);
}
