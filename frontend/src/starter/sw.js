/**
 * The starter's service worker (`docs/specs/skrynia-browser-runtime.md`, "Installing
 * and updating the app"). A classic script with no imports.
 *
 * It touches no data and replaces no build: it keeps the starter's own files, so the
 * app opens offline, and serves each build's files from that build's own cache, which
 * the starter page fills (`registry.js`). A new service worker comes with a new
 * starter, takes over at once and deletes only older starters' caches, never a build's.
 * An element's request under `api/`, such as an `<img>` of a photo, is answered by the
 * tab that runs the engine, as there is no server.
 */
{
    // The release step puts a hash of the starter's files here, so a new starter is a
    // new service worker.
    const STARTER_CACHE = "vy-starter-" + "__STARTER_HASH__";
    const STARTER_FILES = ["index.html", "starter.js", "choose.js", "registry.js", "mount.js", "contract.js", "manifest.json", "icon-192.png", "icon-512.png"];
    const ENGINE_ANSWER_MILLIS = 30000;

    /**
     * @param {unknown} scope
     * @returns {scope is ServiceWorkerGlobalScope}
     */
    const isServiceWorker = (scope) => typeof scope === "object" && scope !== null && "registration" in scope && "skipWaiting" in scope;

    /**
     * @param {ServiceWorkerGlobalScope} worker
     * @param {string} clientId
     * @returns {Promise<Client | undefined>}
     */
    const engineClient = async (worker, clientId) => {
        const own = clientId === "" ? undefined : await worker.clients.get(clientId);
        if (own !== undefined) return own;
        const windows = await worker.clients.matchAll({ type: "window" });
        return windows[0];
    };

    /**
     * @param {ServiceWorkerGlobalScope} worker
     * @param {Request} request
     * @param {string} clientId
     * @returns {Promise<Response>}
     */
    const askEngine = async (worker, request, clientId) => {
        const client = await engineClient(worker, clientId);
        if (client === undefined) return fetch(request);
        /** @type {unknown} */
        const answer = await new Promise((resolve) => {
            const channel = new MessageChannel();
            const timer = setTimeout(() => resolve(undefined), ENGINE_ANSWER_MILLIS);
            channel.port1.onmessage = (event) => {
                clearTimeout(timer);
                resolve(event.data);
            };
            client.postMessage({ type: "volodyslav-engine-request", url: request.url }, [channel.port2]);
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

    /** @param {ServiceWorkerGlobalScope} worker */
    const serve = (worker) => {
        const scope = () => new URL(worker.registration.scope);
        worker.addEventListener("install", (event) => {
            // Past the HTTP cache, so a new starter never keeps an older copy of a file.
            const requests = STARTER_FILES.map((file) => new Request(new URL(file, scope()).href, { cache: "reload" }));
            event.waitUntil(caches.open(STARTER_CACHE).then((cache) => cache.addAll(requests)).then(() => worker.skipWaiting()));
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
                const version = decodeURIComponent(rest.split("/")[1] ?? "");
                event.respondWith(cachedOrFetched("vy-build-" + version, url.origin + url.pathname, request));
            } else if (rest.startsWith("api/")) {
                event.respondWith(askEngine(worker, request, event.clientId || event.resultingClientId));
            } else if (request.mode === "navigate") {
                event.respondWith(cachedOrFetched(STARTER_CACHE, new URL("index.html", root).href, request));
            } else if (STARTER_FILES.includes(rest)) {
                event.respondWith(cachedOrFetched(STARTER_CACHE, url.origin + url.pathname, request));
            }
        });
    };

    const scope = globalThis;
    if (isServiceWorker(scope)) serve(scope);
}
