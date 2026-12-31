/**
 * The page side of the browser build (`docs/specs/skrynia-browser-runtime.md`,
 * "One engine per browser profile" and "Screens to engine").
 *
 * The tab of the browser profile that holds the Web Lock runs the engine worker
 * (`../starter/starter.js`); the screens keep calling `fetch(API_BASE_URL + ...)`,
 * and those requests are handed to the worker instead of a server.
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
 * The AI keys saved on this device, as the engine's environment holds them; a key never
 * saved is empty.
 * @returns {Record<string, string>}
 */
function deviceKeysEnvironment() {
    /** @type {Record<string, string>} */
    const env = {};
    for (const { variable, storage } of DEVICE_KEYS) {
        env[variable] = readDeviceKey(storage);
    }
    return env;
}

/**
 * @returns {Record<string, string>}
 */
function environment() {
    return { ...ENVIRONMENT, ...deviceKeysEnvironment() };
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
 * @property {string} [status] - The open decision's answer: `open` or `stayed`.
 * @property {string} [storedVersion]
 * @property {string} [reason]
 * @property {string} [detail]
 * @property {string} [build] - The version of the build whose engine answered.
 * @property {boolean} [restart] - A join brought data at another version: start again.
 */

/**
 * An engine's refusal as the page gets it: the worker's error with its name, and why a
 * link was not opened, when it was a join (`worker.js`, `joinRefusalOf`).
 */
class EngineError extends Error {
    /**
     * @param {string} message
     * @param {string} name
     * @param {string} reason
     */
    constructor(message, name, reason) {
        super(message);
        if (name !== "") this.name = name;
        this.reason = reason;
    }
}

/**
 * Why a link was not opened, as the engine said it; `""` when it did not say.
 * @param {unknown} error
 * @returns {string}
 */
function joinRefusalOf(error) {
    return error instanceof EngineError ? error.reason : "";
}

/** Whether the screens run on this tab's engine, so a restart may lose what they hold. */
let screensShown = false;

/** What the page says before it starts again under the screens. */
const RESTART_WORDS = "Volodyslav has to start again to open your diary: what this browser loaded is at another release, which another build of the app opens. Nothing can be saved until then. Copy anything you typed that is not saved yet, then press “Start again”.";

/**
 * Start again for the starter to open the build the data needs: at once while no
 * screen is shown, and otherwise only once the user says so, so nothing they typed is
 * lost by a reload they did not expect.
 */
function startAgain() {
    if (!screensShown) {
        globalThis.location.reload();
        return;
    }
    if (document.getElementById("volodyslav-restart") !== null) return;
    const banner = document.createElement("div");
    banner.id = "volodyslav-restart";
    banner.setAttribute("role", "alert");
    banner.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:10000;padding:12px;background:#fff4e5;color:#222;border-bottom:1px solid #d9a440;font:15px sans-serif";
    const words = document.createElement("p");
    words.textContent = RESTART_WORDS;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Start again";
    button.addEventListener("click", () => globalThis.location.reload());
    banner.append(words, button);
    document.body.append(banner);
}

/**
 * @param {Worker} worker
 */
function makeCaller(worker) {
    let next = 0;
    /** @type {Map<number, { resolve: (value: EngineAnswer) => void, reject: (error: Error) => void }>} */
    const waiting = new Map();
    worker.addEventListener("message", (event) => {
        // The data turned out to be at another version than this build's, as a restore
        // link's may (`worker.js`): the starter starts again and opens the build it needs.
        if (event.data?.type === "restart") {
            startAgain();
            return;
        }
        const entry = waiting.get(event.data.id);
        if (entry === undefined) return;
        waiting.delete(event.data.id);
        if (event.data.ok) {
            entry.resolve(event.data);
            return;
        }
        // The worker's error keeps its name, so a full storage is told apart.
        const name = typeof event.data.errorName === "string" ? event.data.errorName : "";
        entry.reject(new EngineError(event.data.error, name, typeof event.data.reason === "string" ? event.data.reason : ""));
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
 * Hand the AI keys saved on this device to the engine running in this tab, so its next
 * AI call uses them.
 * @returns {Promise<boolean>} - Whether the engine took them: `false` when it does not
 *   run in this tab or refused them, and then only a new start of the app reads them.
 */
async function applyDeviceKeys() {
    const call = runningCall;
    if (call === undefined) return false;
    return await call({ type: "device-keys", keys: deviceKeysEnvironment() }).then(() => true, () => false);
}

/**
 * Hand the screens' `/api` requests in this tab, and the service worker's requests for
 * what the page does not fetch itself, to the engine behind `call`. The starter calls
 * this through `mount` only once the engine opened, so a build that was only tried
 * leaves nothing behind in the page.
 * @param {(message: Record<string, unknown>) => Promise<EngineAnswer>} call
 */
function installEngine(call) {
    runningCall = call;
    screensShown = true;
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
}

export { RESTART_WORDS, applyDeviceKeys, engineCall, environment, installEngine, joinRefusalOf, makeCaller };
