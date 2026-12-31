/**
 * The AI keys of a browser installation (`docs/specs/skrynia-browser-runtime.md`,
 * decision D7). Each device keeps its own keys, entered on its Manage Config screen
 * under "AI keys on this device", and the page hands them to the engine's environment;
 * a key that was never entered there reaches the engine as an empty value.
 *
 * An AI call made without its key fails with words that name the missing key and the
 * place to enter it, so the screens that show the failure tell the user what to do.
 */

/** @typedef {import('../environment').Environment} Environment */

/** Where the screens take the keys, in the words the Manage Config screen shows. */
const WHERE_KEYS_GO = "Add it in Manage Config, under “AI keys on this device”.";

class MissingDeviceKeyError extends Error {
    /**
     * @param {string} label - The key's name as Manage Config shows it.
     */
    constructor(label) {
        super(`There is no ${label} on this device. ${WHERE_KEYS_GO}`);
        this.name = "MissingDeviceKeyError";
        this.label = label;
    }
}

/**
 * @param {unknown} object
 * @returns {object is MissingDeviceKeyError}
 */
function isMissingDeviceKeyError(object) {
    return object instanceof MissingDeviceKeyError;
}

/**
 * @param {() => string} read - Reads the key from the environment.
 * @param {string} label
 * @returns {() => string}
 */
function requireDeviceKey(read, label) {
    return () => {
        const key = read();
        if (key.trim() === "") {
            throw new MissingDeviceKeyError(label);
        }
        return key;
    };
}

/**
 * The environment of a browser installation: the same settings, with AI keys that
 * refuse to be used while this device has none. Each call reads the environment again,
 * so a key the page hands over later is used by the next AI call.
 * @param {Environment} environment
 * @returns {Environment}
 */
function withDeviceKeys(environment) {
    return {
        ...environment,
        openaiAPIKey: requireDeviceKey(environment.openaiAPIKey, "OpenAI API key"),
        geminiApiKey: requireDeviceKey(environment.geminiApiKey, "Gemini API key"),
    };
}

module.exports = {
    isMissingDeviceKeyError,
    withDeviceKeys,
};
