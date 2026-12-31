/**
 * Globals the engine's Node-style modules expect, set before any of them loads.
 */

import { Buffer } from "buffer";

/**
 * @param {string} name
 * @param {unknown} value
 */
function provide(name, value) {
    if (!(name in globalThis)) {
        Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
    }
}

provide("Buffer", Buffer);
provide("process", {
    env: {},
    platform: "browser",
    version: "",
    versions: {},
    // The logger names a console stream by its descriptor (`logger/setup.js`); without
    // these its setup failed, and every log line said "Logger not initialized".
    stdout: { fd: 1 },
    stderr: { fd: 2 },
    cwd: () => "/",
    nextTick: (/** @type {(...args: Array<unknown>) => void} */ fn, /** @type {Array<unknown>} */ ...args) => queueMicrotask(() => fn(...args)),
});
provide("__dirname", "/");
provide("__filename", "/index.js");
provide("global", globalThis);
