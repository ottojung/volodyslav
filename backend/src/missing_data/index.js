/**
 * The error a read throws when the bytes it needs are kept on vau.place only
 * (`docs/specs/skrynia-local-storage-limit.md`, "Where the seam is").
 *
 * It lives in a module of its own, with no dependencies, because three layers throw or
 * pass it: the database (a value row or a Journal row whose bytes are dropped), the
 * browser's virtual file system (a file whose contents are dropped), and the file
 * system capabilities between them and the graph, which wrap every other error.
 */

/**
 * What a missing item is: the blob of a value row (`value`), fetched back into the
 * `blobs` table; a dropped Journal range (`journal`), which only a maintenance pass
 * fetches; or the contents of a media file (`media`), fetched back from its asset
 * objects on vau.place.
 * @typedef {'value' | 'journal' | 'media'} MissingItemKind
 */

/**
 * Thrown when a row or a file stands for bytes that are not stored locally: a value
 * row whose blob is dropped, a Journal row in a dropped range read where nothing may
 * fetch it, or a media file whose contents are dropped.
 */
class MissingDataError extends Error {
    /**
     * @param {string} key - The row's key (a value row, or a Journal range stub), or the file's path.
     * @param {string} sha256 - The hash of the missing bytes.
     * @param {MissingItemKind} item - What is missing.
     */
    constructor(key, sha256, item) {
        super(`The data stored at '${key}' is kept as item ${sha256}, which is not stored locally`);
        this.name = 'MissingDataError';
        this.key = key;
        this.sha256 = sha256;
        this.item = item;
    }
}

/**
 * @param {unknown} object
 * @returns {object is MissingDataError}
 */
function isMissingDataError(object) {
    return object instanceof MissingDataError;
}

/**
 * @param {string} key - The row's key, or the file's path.
 * @param {string} sha256 - The hash of the missing bytes.
 * @param {MissingItemKind} item - What is missing.
 * @returns {MissingDataError}
 */
function makeMissingDataError(key, sha256, item) {
    return new MissingDataError(key, sha256, item);
}

module.exports = {
    MissingDataError,
    isMissingDataError,
    makeMissingDataError,
};
