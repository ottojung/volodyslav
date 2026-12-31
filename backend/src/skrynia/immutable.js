/**
 * Writing and reading immutable, content-addressed objects.
 *
 * Every object Volodyslav writes with `create` and never changes (segments, pages,
 * big-record chunks, media chunks and manifests) is written through
 * `createImmutable`, so a retry is always safe: an object that already holds the same
 * bytes counts as written, and one that holds other bytes is an integrity failure.
 */

const { sha256Hex } = require("./bytes");
const { isGrantUnknownOutcomeError, isRefusal } = require("./errors");

/** @typedef {import('./client').GrantClient} GrantClient */

class ImmutableObjectConflictError extends Error {
    /**
     * @param {string} key
     * @param {string} expected
     * @param {string} actual
     */
    constructor(key, expected, actual) {
        super(`object ${key} holds ${actual}, not the expected ${expected}`);
        this.name = "ImmutableObjectConflictError";
        this.key = key;
    }
}

/**
 * @param {unknown} object
 * @returns {object is ImmutableObjectConflictError}
 */
function isImmutableObjectConflictError(object) {
    return object instanceof ImmutableObjectConflictError;
}

/**
 * Whether `key` holds `bytes` already, as `head` says: `false` when it holds nothing.
 * @param {GrantClient} client
 * @param {string} key
 * @param {string} expected - The hash of the bytes.
 * @returns {Promise<boolean>}
 */
async function holdsAlready(client, key, expected) {
    try {
        const meta = await client.head(key);
        if (meta.sha256 === expected) return true;
        throw new ImmutableObjectConflictError(key, expected, meta.sha256);
    } catch (error) {
        if (isRefusal(error, "object_not_found")) return false;
        throw error;
    }
}

/**
 * Create `key` holding `bytes`, or confirm it already does. With `lookFirst`, the
 * store is asked first, so an object a crashed attempt stored already is not sent
 * again; a caller sets it only where that can be (the first object a resumed publish
 * sends), since every other create would pay a request for nothing.
 * @param {GrantClient} client
 * @param {string} token
 * @param {string} key
 * @param {Uint8Array} bytes
 * @param {boolean} [lookFirst]
 * @returns {Promise<void>}
 */
async function createImmutable(client, token, key, bytes, lookFirst = false) {
    const expected = sha256Hex(bytes);
    if (lookFirst && await holdsAlready(client, key, expected)) return;
    for (let attempt = 0; ; attempt += 1) {
        try {
            await client.create(token, key, bytes);
            return;
        } catch (error) {
            if (!isRefusal(error, "object_exists") && !isGrantUnknownOutcomeError(error)) throw error;
            // An existing object, or a create whose reply was lost: look before deciding.
            try {
                const meta = await client.head(key);
                if (meta.sha256 === expected) return;
                throw new ImmutableObjectConflictError(key, expected, meta.sha256);
            } catch (headError) {
                if (!isRefusal(headError, "object_not_found") || attempt >= 2) throw headError;
                // Definitely absent: the lost create did not commit, so it is safe to repeat.
            }
        }
    }
}

/**
 * Read an immutable object and check that its bytes match its expected hash.
 * @param {GrantClient} client
 * @param {string} key
 * @param {string} expected
 * @returns {Promise<Uint8Array>}
 */
async function readImmutable(client, key, expected) {
    const { value } = await client.get(key);
    const actual = sha256Hex(value);
    if (actual !== expected) throw new ImmutableObjectConflictError(key, expected, actual);
    return value;
}

module.exports = {
    createImmutable,
    isImmutableObjectConflictError,
    readImmutable,
};
