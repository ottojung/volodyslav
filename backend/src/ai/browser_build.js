/**
 * What the AI libraries need when the engine runs in a browser
 * (`docs/specs/skrynia-browser-runtime.md`, "AI keys").
 *
 * The browser build bundles the browser builds of the AI libraries and runs them in
 * the engine's worker. There the OpenAI library refuses to make a client unless it is
 * told that running in a browser is intended. The key is this device's own, entered on
 * its Manage Config screen, so it leaves the device only in requests to OpenAI itself.
 *
 * A Node installation makes the same calls it always does: a client from the key alone.
 */

const { OpenAI } = require("openai");

/**
 * Whether this engine is the browser build: a constant the build carries
 * (`frontend/vite.config.js`), absent in a Node installation.
 * @returns {boolean}
 */
function isBrowserBuild() {
    return globalThis.VOLODYSLAV_BUILD?.browserOnly === true;
}

/**
 * An OpenAI client for `apiKey`.
 * @param {string} apiKey
 * @returns {OpenAI}
 */
function makeOpenAIClient(apiKey) {
    if (isBrowserBuild()) {
        return new OpenAI({ apiKey, dangerouslyAllowBrowser: true });
    }
    return new OpenAI({ apiKey });
}

module.exports = {
    isBrowserBuild,
    makeOpenAIClient,
};
