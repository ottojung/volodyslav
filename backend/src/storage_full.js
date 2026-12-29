/**
 * A browser's full storage (`docs/specs/skrynia-browser-runtime.md`, "Storage full").
 *
 * When the browser refuses a write for want of space, IndexedDB fails it with a
 * `QuotaExceededError`, often with no message, and a Level database may wrap it as the
 * cause of an error of its own. A Node installation never meets one.
 */

/**
 * What the page is told when a request needed a write that the full storage refused:
 * saving an entry, and also a read that keeps what it worked out, such as an entry's
 * photos listed.
 */
const STORAGE_FULL_MESSAGE = "This browser's storage is full, and this needed to write to it, so it was not done. Nothing saved before is lost. Free some space on this device, then try again. Do not clear this site's data: that deletes every entry saved in this browser that has not reached vau.place yet.";

/** How deep a chain of causes is followed. */
const MAX_CAUSES = 8;

/**
 * Whether `error`, or an error it was caused by, is a full storage's refusal.
 * @param {unknown} error
 * @returns {boolean}
 */
function isStorageFullError(error) {
    let current = error;
    for (let depth = 0; depth < MAX_CAUSES; depth += 1) {
        if (current === null || typeof current !== "object") return false;
        if ("name" in current && current.name === "QuotaExceededError") return true;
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
