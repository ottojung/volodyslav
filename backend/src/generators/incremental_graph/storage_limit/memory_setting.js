/**
 * The memory setting of a browser (`docs/specs/skrynia-local-storage-limit.md`,
 * "Memory"): one number of bytes, kept in a file of the working directory next to the
 * storage limit, applied to this process when the engine opens and when it changes
 * (`memory_caps.js`).
 */

const path = require('path');
const { DEFAULT_MEMORY_CAP_BYTES, MINIMUM_MEMORY_CAP_BYTES, applyMemoryCap } = require('../memory_caps');

/** @typedef {import('./limit_setting').LimitSettingCapabilities} LimitSettingCapabilities */
/** @typedef {import('../memory_caps').MemoryCaps} MemoryCaps */

/** Where the setting is kept, under the working directory. */
const MEMORY_SETTING_WORKING_PATH = 'memory-cap';

/** Thrown when a memory cap that is not a whole number of bytes of at least the minimum is set. */
class InvalidMemoryCapError extends Error {
    /** @param {unknown} value */
    constructor(value) {
        super(`A memory cap must be a whole number of bytes of at least ${String(MINIMUM_MEMORY_CAP_BYTES)}, not ${String(value)}`);
        this.name = 'InvalidMemoryCapError';
        this.value = value;
    }
}

/**
 * @param {unknown} object
 * @returns {object is InvalidMemoryCapError}
 */
function isInvalidMemoryCapError(object) {
    return object instanceof InvalidMemoryCapError;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isCap(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= MINIMUM_MEMORY_CAP_BYTES;
}

/**
 * @param {LimitSettingCapabilities} capabilities
 * @returns {string}
 */
function settingPath(capabilities) {
    return path.join(capabilities.environment.workingDirectory(), MEMORY_SETTING_WORKING_PATH);
}

/**
 * The cap set, or the default when none is set or the file holds no cap.
 * @param {LimitSettingCapabilities} capabilities
 * @returns {Promise<number>}
 */
async function readMemoryCap(capabilities) {
    const file = await capabilities.checker.fileExists(settingPath(capabilities));
    if (file === null) return DEFAULT_MEMORY_CAP_BYTES;
    const value = Number((await capabilities.reader.readFileAsText(file.path)).trim());
    return isCap(value) ? value : DEFAULT_MEMORY_CAP_BYTES;
}

/**
 * Set the cap and apply it to this process.
 * @param {LimitSettingCapabilities} capabilities
 * @param {unknown} capBytes
 * @returns {Promise<MemoryCaps>} - What each cache may now keep.
 */
async function writeMemoryCap(capabilities, capBytes) {
    if (!isCap(capBytes)) throw new InvalidMemoryCapError(capBytes);
    const target = settingPath(capabilities);
    const file = await capabilities.checker.fileExists(target) === null
        ? await capabilities.creator.createFile(target)
        : await capabilities.checker.instantiate(target);
    await capabilities.writer.writeFile(file, String(capBytes));
    return applyMemoryCap(capBytes);
}

/**
 * Apply the cap set to this process.
 * @param {LimitSettingCapabilities} capabilities
 * @returns {Promise<MemoryCaps>}
 */
async function applyStoredMemoryCap(capabilities) {
    return applyMemoryCap(await readMemoryCap(capabilities));
}

module.exports = {
    applyStoredMemoryCap,
    isInvalidMemoryCapError,
    readMemoryCap,
    writeMemoryCap,
};
