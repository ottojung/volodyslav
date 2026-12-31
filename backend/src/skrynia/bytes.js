/**
 * Byte helpers shared by the Skrynia transport.
 *
 * The transport runs in Node and in browsers, so it works on `Uint8Array` and the
 * global `TextEncoder`/`TextDecoder` only. SHA-256 is computed synchronously because
 * segment and state names are hashes the publisher needs while it plans, before any
 * network call.
 */

const crypto = require("crypto");

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder("utf-8", { fatal: true });

/**
 * @param {string} text
 * @returns {Uint8Array}
 */
function utf8(text) {
    return ENCODER.encode(text);
}

/**
 * Decode UTF-8, refusing malformed bytes.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function fromUtf8(bytes) {
    return DECODER.decode(bytes);
}

/**
 * Lowercase hex SHA-256 of `bytes`.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function sha256Hex(bytes) {
    return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * @param {ReadonlyArray<Uint8Array>} parts
 * @returns {Uint8Array}
 */
function concatBytes(parts) {
    let total = 0;
    for (const part of parts) {
        total += part.length;
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

/**
 * @param {string} hex
 * @returns {Uint8Array}
 */
function hexToBytes(hex) {
    if (!/^([0-9a-f]{2})*$/.test(hex)) {
        throw new Error("hexToBytes: not lowercase hex");
    }
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) {
        out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function bytesToHex(bytes) {
    let out = "";
    for (const byte of bytes) {
        out += byte.toString(16).padStart(2, "0");
    }
    return out;
}

/**
 * Base64url without padding, for link fragments.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toBase64Url(bytes) {
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * @param {string} text
 * @returns {Uint8Array | undefined} - `undefined` when `text` is not base64url.
 */
function fromBase64Url(text) {
    if (!/^[A-Za-z0-9_-]*$/.test(text)) {
        return undefined;
    }
    const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
    let binary;
    try {
        binary = atob(padded);
    } catch {
        return undefined;
    }
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        out[i] = binary.charCodeAt(i);
    }
    return out;
}

/**
 * A copy of `bytes` backed by its own `ArrayBuffer`, as Web Crypto and `fetch` take.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array<ArrayBuffer>}
 */
function ownBuffer(bytes) {
    const out = new Uint8Array(bytes.length);
    out.set(bytes);
    return out;
}

/**
 * Fill a fresh array with cryptographically secure random bytes.
 * @param {number} length
 * @returns {Uint8Array}
 */
function randomBytes(length) {
    const out = new Uint8Array(length);
    globalThis.crypto.getRandomValues(out);
    return out;
}

/**
 * Random lowercase letters, used for device names.
 * @param {number} length
 * @returns {string}
 */
function randomLetters(length) {
    const alphabet = "abcdefghijklmnopqrstuvwxyz";
    let out = "";
    // 256 is not a multiple of 26, so bytes at or above 234 are redrawn to keep the
    // letters uniform.
    while (out.length < length) {
        for (const byte of randomBytes(length)) {
            if (byte < 234 && out.length < length) {
                out += alphabet.charAt(byte % 26);
            }
        }
    }
    return out;
}

module.exports = {
    bytesToHex,
    concatBytes,
    fromBase64Url,
    fromUtf8,
    hexToBytes,
    ownBuffer,
    randomBytes,
    randomLetters,
    sha256Hex,
    toBase64Url,
    utf8,
};
