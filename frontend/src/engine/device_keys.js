/**
 * AI keys in the browser build: entered on each device and kept only there
 * (decision D7, `docs/specs/skrynia-browser-runtime.md`). The engine reads them
 * into its environment when it starts.
 */

/** The engine's environment variable for each key, and where the page keeps it. */
const DEVICE_KEYS = [
    { variable: "VOLODYSLAV_OPENAI_API_KEY", storage: "volodyslav-openai-key", label: "OpenAI API key" },
    { variable: "VOLODYSLAV_GEMINI_API_KEY", storage: "volodyslav-gemini-key", label: "Gemini API key" },
];

/**
 * @param {string} storage
 * @returns {string}
 */
function readDeviceKey(storage) {
    return globalThis.localStorage?.getItem(storage) ?? "";
}

/**
 * @param {string} storage
 * @param {string} value - An empty value removes the key from this device.
 */
function writeDeviceKey(storage, value) {
    if (value === "") globalThis.localStorage?.removeItem(storage);
    else globalThis.localStorage?.setItem(storage, value);
}

/** @returns {boolean} */
function isBrowserBuild() {
    return globalThis.VOLODYSLAV_BUILD?.browserOnly === true;
}

export { DEVICE_KEYS, isBrowserBuild, readDeviceKey, writeDeviceKey };
