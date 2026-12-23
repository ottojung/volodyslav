/**
 * The shared grant service's native frame, version 1
 * (skrynia-apps `grant-service/protocol.md`).
 *
 * A frame is `u32 little-endian header length | UTF-8 JSON header | raw bytes`.
 * Requests carry `{v: 1, op, ...}`; responses carry `{v: 1, ok: true, result}` or
 * `{v: 1, ok: false, error}`.
 */

const { concatBytes, fromUtf8, utf8 } = require("./bytes");

const PROTOCOL_VERSION = 1;

class MalformedFrameError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = "MalformedFrameError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is MalformedFrameError}
 */
function isMalformedFrameError(object) {
    return object instanceof MalformedFrameError;
}

/**
 * @param {Record<string, unknown>} header
 * @param {Uint8Array | undefined} body
 * @returns {Uint8Array}
 */
function encodeFrame(header, body) {
    const headerBytes = utf8(JSON.stringify(header));
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, headerBytes.length, true);
    return concatBytes([length, headerBytes, body ?? new Uint8Array(0)]);
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ header: Record<string, unknown>, body: Uint8Array }}
 */
function decodeFrame(bytes) {
    if (bytes.length < 4) {
        throw new MalformedFrameError("malformed frame: too short");
    }
    const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
    if (4 + headerLength > bytes.length) {
        throw new MalformedFrameError("malformed frame: truncated header");
    }
    /** @type {unknown} */
    let header;
    try {
        header = JSON.parse(fromUtf8(bytes.subarray(4, 4 + headerLength)));
    } catch {
        throw new MalformedFrameError("malformed frame: header is not JSON");
    }
    if (header === null || typeof header !== "object" || Array.isArray(header)) {
        throw new MalformedFrameError("malformed frame: header is not an object");
    }
    /** @type {Record<string, unknown>} */
    const fields = {};
    for (const [key, value] of Object.entries(header)) {
        fields[key] = value;
    }
    if (fields["v"] !== PROTOCOL_VERSION) {
        throw new MalformedFrameError("malformed frame: unsupported version");
    }
    return { header: fields, body: bytes.subarray(4 + headerLength) };
}

module.exports = {
    PROTOCOL_VERSION,
    decodeFrame,
    encodeFrame,
    isMalformedFrameError,
};
