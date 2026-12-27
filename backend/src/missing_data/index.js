/**
 * The error a read throws when the bytes it needs are kept on vau.place only
 * (`docs/specs/skrynia-local-storage-limit.md`, "Where the seam is").
 *
 * It lives in a module of its own, with no dependencies, because three layers throw or
 * pass it, and so does `NeedsVauPlaceError`, which a fetch of such an item throws when
 * vau.place cannot be reached: the database (a value row or a Journal row whose bytes are dropped), the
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
     * @param {number} [bytes] - The size of the missing bytes, when the stub that names them says it.
     */
    constructor(key, sha256, item, bytes = undefined) {
        super(`The data stored at '${key}' is kept as item ${sha256}, which is not stored locally`);
        this.name = 'MissingDataError';
        this.key = key;
        this.sha256 = sha256;
        this.item = item;
        this.bytes = bytes;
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
 * @param {number} [bytes] - The size of the missing bytes, when known.
 * @returns {MissingDataError}
 */
function makeMissingDataError(key, sha256, item, bytes = undefined) {
    return new MissingDataError(key, sha256, item, bytes);
}

/** Thrown when an operation needs data that only vau.place holds now, and vau.place cannot be reached. */
class NeedsVauPlaceError extends Error {
    /**
     * @param {MissingDataError} missing - What the operation needed.
     * @param {unknown} [cause] - The failed fetch, when there was one.
     * @param {string} [message] - What the page shows, when the operation has words of its own.
     */
    constructor(missing, cause, message) {
        super(message ?? `This needs vau.place: the data stored at '${missing.key}' is kept there, and vau.place cannot be reached now`);
        this.name = 'NeedsVauPlaceError';
        this.status = 503;
        this.missing = missing;
        this.cause = cause;
        /** The operation's own words for the page, when it has them (an update has). */
        this.ownWords = message;
    }
}

/**
 * @param {unknown} object
 * @returns {object is NeedsVauPlaceError}
 */
function isNeedsVauPlaceError(object) {
    return object instanceof NeedsVauPlaceError;
}

/**
 * @param {MissingDataError} missing - What the operation needed.
 * @param {unknown} [cause] - The failed fetch, when there was one.
 * @param {string} [message] - What the page shows, when the operation has words of its own.
 * @returns {NeedsVauPlaceError}
 */
function makeNeedsVauPlaceError(missing, cause, message) {
    return new NeedsVauPlaceError(missing, cause, message);
}

/**
 * Whether code that wraps the errors it meets lets `error` through as it is: an item
 * that is not stored locally, and a fetch of one that failed for want of vau.place, say
 * what they are only unwrapped, so the operation that started the code can fetch the
 * item or report that it waits for vau.place.
 * @param {unknown} error
 * @returns {boolean}
 */
function passesUnwrapped(error) {
    return isMissingDataError(error) || isNeedsVauPlaceError(error);
}

module.exports = {
    MissingDataError,
    NeedsVauPlaceError,
    isMissingDataError,
    isNeedsVauPlaceError,
    makeMissingDataError,
    makeNeedsVauPlaceError,
    passesUnwrapped,
};
