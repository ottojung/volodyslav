/**
 * The storage limit a browser keeps its stored bytes under
 * (`docs/specs/skrynia-local-storage-limit.md`, "Plain summary"): one number of bytes,
 * 200 MB unless changed, kept in a file of the working directory, so it exists before
 * the database does and before the browser joins vau.place.
 */

const path = require('path');

/** @typedef {import('../../../environment').Environment} Environment */
/** @typedef {import('../../../filesystem/checker').FileChecker} FileChecker */
/** @typedef {import('../../../filesystem/creator').FileCreator} FileCreator */
/** @typedef {import('../../../filesystem/reader').FileReader} FileReader */
/** @typedef {import('../../../filesystem/writer').FileWriter} FileWriter */

/**
 * @typedef {object} LimitSettingCapabilities
 * @property {Environment} environment
 * @property {FileChecker} checker
 * @property {FileCreator} creator
 * @property {FileReader} reader
 * @property {FileWriter} writer
 */

/** The limit when none is set. */
const DEFAULT_LIMIT_BYTES = 200 * 1000 * 1000;

/** Where the limit is kept, under the working directory. */
const LIMIT_SETTING_WORKING_PATH = 'storage-limit';

/** Thrown when a limit that is not a positive whole number of bytes is set. */
class InvalidStorageLimitError extends Error {
    /** @param {unknown} value */
    constructor(value) {
        super(`A storage limit must be a positive whole number of bytes, not ${String(value)}`);
        this.name = 'InvalidStorageLimitError';
        this.value = value;
    }
}

/**
 * @param {unknown} object
 * @returns {object is InvalidStorageLimitError}
 */
function isInvalidStorageLimitError(object) {
    return object instanceof InvalidStorageLimitError;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isLimit(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * @param {LimitSettingCapabilities} capabilities
 * @returns {string}
 */
function limitPath(capabilities) {
    return path.join(capabilities.environment.workingDirectory(), LIMIT_SETTING_WORKING_PATH);
}

/**
 * The limit set, or the default when none is set or the file holds no limit.
 * @param {LimitSettingCapabilities} capabilities
 * @returns {Promise<number>}
 */
async function readStorageLimit(capabilities) {
    const file = await capabilities.checker.fileExists(limitPath(capabilities));
    if (file === null) return DEFAULT_LIMIT_BYTES;
    const value = Number((await capabilities.reader.readFileAsText(file.path)).trim());
    return isLimit(value) ? value : DEFAULT_LIMIT_BYTES;
}

/**
 * Set the limit.
 * @param {LimitSettingCapabilities} capabilities
 * @param {unknown} limitBytes
 * @returns {Promise<number>} - The limit now set.
 */
async function writeStorageLimit(capabilities, limitBytes) {
    if (!isLimit(limitBytes)) throw new InvalidStorageLimitError(limitBytes);
    const target = limitPath(capabilities);
    const file = await capabilities.checker.fileExists(target) === null
        ? await capabilities.creator.createFile(target)
        : await capabilities.checker.instantiate(target);
    await capabilities.writer.writeFile(file, String(limitBytes));
    return limitBytes;
}

module.exports = {
    DEFAULT_LIMIT_BYTES,
    isInvalidStorageLimitError,
    readStorageLimit,
    writeStorageLimit,
};
