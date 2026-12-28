/**
 * The page side of the browser build (`docs/specs/skrynia-browser-runtime.md`,
 * "One engine per browser profile" and "Screens to engine").
 *
 * One tab of the browser profile holds the Web Lock and runs the engine worker; the
 * screens keep calling `fetch(API_BASE_URL + ...)`, and those requests are handed to
 * the worker instead of a server.
 */

import { API_BASE_URL } from "../api_base_url.js";
import { DEVICE_KEYS, readDeviceKey } from "./device_keys.js";

/** The working directory and other settings the engine reads from its environment. */
const ENVIRONMENT = {
    VOLODYSLAV_WORKING_DIRECTORY: "/vy/wd",
    VOLODYSLAV_EVENT_LOG_ASSETS_DIRECTORY: "/vy/assets",
    VOLODYSLAV_DIARY_RECORDINGS_DIRECTORY: "/vy/recordings",
    VOLODYSLAV_LOG_LEVEL: "info",
    VOLODYSLAV_LOG_FILE: "/vy/log.txt",
    VOLODYSLAV_SERVER_PORT: "0",
    VOLODYSLAV_HOSTNAME: "browser",
    VOLODYSLAV_ANALYZER_HOSTNAME: "browser",
    VOLODYSLAV_GENERATORS_REPOSITORY: "/vy/none",
    VOLODYSLAV_EVENT_LOG_ASSETS_REPOSITORY: "/vy/none",
};

/**
 * @returns {Record<string, string>}
 */
function environment() {
    /** @type {Record<string, string>} */
    const env = { ...ENVIRONMENT };
    for (const { variable, storage } of DEVICE_KEYS) {
        env[variable] = readDeviceKey(storage);
    }
    return env;
}

/**
 * @typedef {object} EngineAnswer
 * @property {number} id
 * @property {boolean} ok
 * @property {string} [error]
 * @property {boolean} [joined]
 * @property {{ status: number, headers: Record<string, string>, body: Uint8Array }} [response]
 * @property {unknown} [storage]
 * @property {unknown} [memory]
 * @property {unknown} [mended]
 * @property {number} [limitBytes]
 */

/**
 * @param {Worker} worker
 */
function makeCaller(worker) {
    let next = 0;
    /** @type {Map<number, { resolve: (value: EngineAnswer) => void, reject: (error: Error) => void }>} */
    const waiting = new Map();
    worker.addEventListener("message", (event) => {
        const entry = waiting.get(event.data.id);
        if (entry === undefined) return;
        waiting.delete(event.data.id);
        if (event.data.ok) entry.resolve(event.data);
        else entry.reject(new Error(event.data.error));
    });
    /**
     * @param {Record<string, unknown>} message
     * @returns {Promise<EngineAnswer>}
     */
    return (message) => new Promise((resolve, reject) => {
        next += 1;
        waiting.set(next, { resolve, reject });
        worker.postMessage({ ...message, id: next });
    });
}

/**
 * @param {Request} request
 * @param {string} apiPrefix - The page's `/api/` path, base path included.
 */
async function toBridgeRequest(request, apiPrefix) {
    const url = new URL(request.url);
    const target = "/api/" + url.pathname.slice(apiPrefix.length) + url.search;
    /** @type {Record<string, string>} */
    const headers = {};
    request.headers.forEach((value, name) => { headers[name.toLowerCase()] = value; });
    const type = headers["content-type"] ?? "";
    if (type.includes("multipart/form-data")) {
        const data = await request.formData();
        /** @type {Array<Promise<{ name: string, value?: string, file?: { bytes: Uint8Array, filename: string, type: string } }>>} */
        const parts = [];
        data.forEach((value, name) => {
            if (typeof value === "string") {
                parts.push(Promise.resolve({ name, value }));
            } else {
                parts.push(value.arrayBuffer().then((buffer) => ({
                    name, file: { bytes: new Uint8Array(buffer), filename: value.name, type: value.type },
                })));
            }
        });
        const form = await Promise.all(parts);
        return { method: request.method, url: target, headers, form };
    }
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : new Uint8Array(await request.arrayBuffer());
    return { method: request.method, url: target, headers, body };
}

/**
 * Answer the service worker's requests for what the page does not fetch itself, such
 * as an `<img>` of a photo (`src/sw.js`).
 * @param {(message: Record<string, unknown>) => Promise<EngineAnswer>} call
 * @param {string} apiPrefix
 */
function answerServiceWorker(call, apiPrefix) {
    const container = globalThis.navigator?.serviceWorker;
    if (container === undefined) return;
    container.addEventListener("message", (event) => {
        const port = event.ports[0];
        if (event.data?.type !== "volodyslav-engine-request" || port === undefined) return;
        toBridgeRequest(new Request(event.data.url), apiPrefix)
            .then((request) => call({ type: "request", request }))
            .then((answer) => {
                const response = answer.response;
                if (response === undefined) throw new Error("the engine answered no response");
                port.postMessage({ ok: true, status: response.status, headers: response.headers, body: response.body });
            })
            .catch((error) => port.postMessage({ ok: false, error: String(error) }));
    });
    container.startMessages();
}

/**
 * The engine's message channel once it runs in this tab, for screens that ask the
 * engine itself rather than its `/api` routes, such as Settings' storage section.
 * @type {((message: Record<string, unknown>) => Promise<EngineAnswer>) | undefined}
 */
let runningCall = undefined;

/**
 * @returns {((message: Record<string, unknown>) => Promise<EngineAnswer>) | undefined} - `undefined`
 *   when the engine does not run in this tab.
 */
function engineCall() {
    return runningCall;
}

/**
 * Start the engine in this tab, or report that another tab runs it, or that this
 * browser has no Web Locks to make sure no other tab does. Two engines on one profile
 * would each keep their own count of which blob each row names, and could delete a
 * blob the other had just named (the test round of Dec 27), so none starts without
 * the lock.
 * @returns {Promise<{ status: 'running', joined: boolean, call: (message: Record<string, unknown>) => Promise<EngineAnswer> } | { status: 'elsewhere' } | { status: 'no-locks' }>}
 */
async function startEngine() {
    const locks = globalThis.navigator?.locks;
    if (locks === undefined || typeof locks.request !== "function") return { status: "no-locks" };
    const held = await new Promise((resolve) => {
        locks.request("volodyslav-engine", { ifAvailable: true }, (lock) => {
            if (lock === null) { resolve(false); return undefined; }
            resolve(true);
            // Keep the lock for as long as this tab lives.
            return new Promise(() => {});
        });
    });
    if (!held) return { status: "elsewhere" };
    globalThis.navigator?.storage?.persist?.();
    const worker = new Worker(__BASE_PATH__ + "engine-worker.js", { type: "module" });
    const call = makeCaller(worker);
    runningCall = call;
    const opened = await call({ type: "open", environment: environment() });
    const apiPrefix = new URL(API_BASE_URL + "/", globalThis.location.href).pathname;
    const nativeFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin !== globalThis.location.origin || !url.pathname.startsWith(apiPrefix)) {
            return nativeFetch(input, init);
        }
        const answer = await call({ type: "request", request: await toBridgeRequest(request, apiPrefix) });
        const response = answer.response;
        if (response === undefined) throw new Error("the engine answered no response");
        return new Response(response.status === 204 ? null : new Uint8Array(response.body), { status: response.status, headers: response.headers });
    };
    answerServiceWorker(call, apiPrefix);
    // Access times in memory are written out before the page goes away, as a best effort.
    globalThis.addEventListener?.("pagehide", () => { call({ type: "write-out-access-times" }).catch(() => undefined); });
    return { status: "running", joined: opened.joined === true, call };
}

export { engineCall, startEngine };
