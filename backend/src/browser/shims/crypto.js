/**
 * The part of Node's `crypto` module the engine uses, for the browser build:
 * synchronous SHA-256 hashing, random bytes, and WebCrypto.
 */

const { Buffer } = require("buffer");
const { sha256 } = require("../sha256");

const encoder = new TextEncoder();

/**
 * @param {string | Uint8Array} data
 * @returns {Uint8Array}
 */
function bytesOf(data) {
    return typeof data === "string" ? encoder.encode(data) : data;
}

/**
 * @param {string} algorithm
 */
function createHash(algorithm) {
    if (algorithm !== "sha256") throw new Error("only sha256 is available in the browser, not " + algorithm);
    /** @type {Array<Uint8Array>} */
    const parts = [];
    const hash = {
        /** @param {string | Uint8Array} data */
        update(data) {
            parts.push(bytesOf(data));
            return hash;
        },
        /** @param {string} [encoding] */
        digest(encoding) {
            const total = parts.reduce((n, p) => n + p.length, 0);
            const all = new Uint8Array(total);
            let offset = 0;
            for (const p of parts) { all.set(p, offset); offset += p.length; }
            const digest = Buffer.from(sha256(all));
            return encoding === undefined ? digest : digest.toString(encoding === "hex" ? "hex" : "base64");
        },
    };
    return hash;
}

/**
 * @param {number} size
 */
function randomBytes(size) {
    const out = new Uint8Array(size);
    globalThis.crypto.getRandomValues(out);
    return Buffer.from(out);
}

module.exports = {
    createHash,
    randomBytes,
    getRandomValues: (/** @type {Uint8Array} */ array) => globalThis.crypto.getRandomValues(array),
    randomUUID: () => globalThis.crypto.randomUUID(),
    get subtle() { return globalThis.crypto.subtle; },
    get webcrypto() { return globalThis.crypto; },
};
