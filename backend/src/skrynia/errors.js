/**
 * Outcomes of a grant operation that are not a success.
 *
 * The grant protocol separates two failures, and so does every caller here:
 * - a definitive refusal, a complete error frame from the service: the operation did
 *   not commit, and its code says why;
 * - an unknown outcome: the transport failed or the reply was malformed, so a
 *   mutation may or may not have committed. A caller settles it by reading the
 *   affected key before it decides anything (`skrynia-move/specs/08`).
 */

class GrantRefusedError extends Error {
    /**
     * @param {string} code - The service's stable error string, e.g. `object_exists`.
     * @param {string} operation
     * @param {string | undefined} key
     */
    constructor(code, operation, key) {
        super(`grant ${operation}${key === undefined ? "" : " " + key} refused: ${code}`);
        this.name = "GrantRefusedError";
        this.code = code;
        this.operation = operation;
        this.key = key;
    }
}

/**
 * @param {unknown} object
 * @returns {object is GrantRefusedError}
 */
function isGrantRefusedError(object) {
    return object instanceof GrantRefusedError;
}

/**
 * Whether `object` is a refusal with exactly this code.
 * @param {unknown} object
 * @param {string} code
 * @returns {boolean}
 */
function isRefusal(object, code) {
    return isGrantRefusedError(object) && object.code === code;
}

/**
 * Refusals that say the service could not serve the call now, not that it refused the
 * caller: `busy` once the client's retries ran out (`client.js`), and `internal`. The
 * call did not commit, and the same call may succeed later.
 */
const TEMPORARY_REFUSALS = ["busy", "internal"];

/**
 * Whether `object` is a refusal that says the service could not serve the call now.
 * @param {unknown} object
 * @returns {boolean}
 */
function isTemporaryRefusal(object) {
    return isGrantRefusedError(object) && TEMPORARY_REFUSALS.includes(object.code);
}

class GrantUnknownOutcomeError extends Error {
    /**
     * @param {string} operation
     * @param {string | undefined} key
     * @param {string} reason
     */
    constructor(operation, key, reason) {
        super(`grant ${operation}${key === undefined ? "" : " " + key} has an unknown outcome: ${reason}`);
        this.name = "GrantUnknownOutcomeError";
        this.operation = operation;
        this.key = key;
        this.reason = reason;
    }
}

/**
 * @param {unknown} object
 * @returns {object is GrantUnknownOutcomeError}
 */
function isGrantUnknownOutcomeError(object) {
    return object instanceof GrantUnknownOutcomeError;
}

class GrantTransportError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = "GrantTransportError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is GrantTransportError}
 */
function isGrantTransportError(object) {
    return object instanceof GrantTransportError;
}

module.exports = {
    GrantRefusedError,
    GrantTransportError,
    GrantUnknownOutcomeError,
    isGrantRefusedError,
    isGrantTransportError,
    isGrantUnknownOutcomeError,
    isRefusal,
    isTemporaryRefusal,
};
