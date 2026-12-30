/**
 * A browser's full storage (`docs/specs/skrynia-browser-runtime.md`, "Storage full").
 *
 * When the browser refuses a write for want of space, IndexedDB fails it with a
 * `QuotaExceededError`, often with no message, and a Level database may wrap it as the
 * cause of an error of its own. Firefox may also fail it with the file error
 * `NS_ERROR_FILE_NO_DEVICE_SPACE`, as its Cache Storage does. A Node installation never
 * meets one.
 */

/**
 * What the page is told when a request needed a write that the full storage refused:
 * saving an entry, and also a read that keeps what it worked out, such as an entry's
 * photos listed.
 */
const STORAGE_FULL_MESSAGE = "This browser's storage is full, and this needed to write to it, so it was not done. Nothing saved before is lost. Free some space on this device, then try again. Do not clear this site's data: that deletes every entry saved in this browser that has not reached vau.place yet.";

/** How deep a chain of causes is followed. */
const MAX_CAUSES = 8;

/** The names a browser gives a write it refused for want of space. */
const STORAGE_FULL_NAMES = ["QuotaExceededError", "NS_ERROR_FILE_NO_DEVICE_SPACE", "NS_ERROR_DOM_QUOTA_EXCEEDED_ERR"];

/** The legacy code of a `DOMException` named `QuotaExceededError`. */
const QUOTA_EXCEEDED_CODE = 22;

/**
 * Whether `error` itself is a full storage's refusal: by its name, or as a
 * `DOMException` by its legacy code.
 * @param {object} error
 * @returns {boolean}
 */
function isRefusalForSpace(error) {
    if ("name" in error && typeof error.name === "string" && STORAGE_FULL_NAMES.includes(error.name)) return true;
    return typeof DOMException === "function" && error instanceof DOMException && error.code === QUOTA_EXCEEDED_CODE;
}

/**
 * Whether `error`, or an error it was caused by, is a full storage's refusal.
 * @param {unknown} error
 * @returns {boolean}
 */
function isStorageFullError(error) {
    let current = error;
    for (let depth = 0; depth < MAX_CAUSES; depth += 1) {
        if (current === null || typeof current !== "object") return false;
        if (isRefusalForSpace(current)) return true;
        current = "cause" in current ? current.cause : undefined;
    }
    return false;
}

/**
 * Answer 507 with `storageFull` when `error` is a full storage's refusal.
 * @param {import('express').Response} res
 * @param {unknown} error
 * @returns {boolean} - Whether it answered.
 */
function answerStorageFull(res, error) {
    if (!isStorageFullError(error) || res.headersSent) return false;
    res.status(507).json({ error: STORAGE_FULL_MESSAGE, storageFull: true });
    return true;
}

module.exports = {
    STORAGE_FULL_MESSAGE,
    answerStorageFull,
    isStorageFullError,
};
