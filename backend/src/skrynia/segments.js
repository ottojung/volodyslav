/**
 * Immutable objects of a device folder: segments, pages and big records
 * (`docs/specs/skrynia-store-layout.md` §Segments and pages).
 *
 * - A segment is a contiguous run of one author's records: a JSON header line, then
 *   one line per record holding the record's canonical text exactly as the Journal
 *   codec writes it. A record whose text exceeds `BIG_RECORD_BYTES` is a big record:
 *   its line is `{"bigRecord":"<sha of manifest>"}` and its text lives in chunk
 *   objects named by a manifest.
 * - A page lists up to `PAGE_SEGMENTS` sealed segments of one author.
 *
 * Every object is named by the SHA-256 of its bytes, so identical content always has
 * the same name.
 */

const { fromUtf8, sha256Hex, utf8 } = require("./bytes");

const SEGMENT_BYTES = 1024 * 1024;
const BIG_RECORD_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;
const TAIL_SEGMENTS = 32;
const PAGE_SEGMENTS = 64;

class SegmentIntegrityError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = "SegmentIntegrityError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is SegmentIntegrityError}
 */
function isSegmentIntegrityError(object) {
    return object instanceof SegmentIntegrityError;
}

/**
 * One line of a segment as its writer meant it: the record text, or a pointer to a
 * big record's manifest.
 * @typedef {{ text: string } | { bigRecord: string }} SegmentLine
 */

/**
 * @param {string} author
 * @param {string} start
 * @param {string} end
 * @param {ReadonlyArray<SegmentLine>} lines
 * @returns {Uint8Array}
 */
function encodeSegment(author, start, end, lines) {
    const header = JSON.stringify({ format: 1, kind: "segment", author, start, end });
    const body = lines.map((line) => "text" in line ? line.text : JSON.stringify({ bigRecord: line.bigRecord }));
    return utf8([header, ...body].join("\n") + "\n");
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function fields(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new SegmentIntegrityError("object header is not a JSON object");
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = v;
    return out;
}

/**
 * Decode and check a segment against what its reference promised.
 * @param {Uint8Array} bytes
 * @param {{ sha: string, author: string, start: string, end: string }} expected
 * @returns {Array<SegmentLine>}
 */
function decodeSegment(bytes, expected) {
    if (sha256Hex(bytes) !== expected.sha) {
        throw new SegmentIntegrityError("segment " + expected.sha + " has other bytes than its name");
    }
    const text = fromUtf8(bytes);
    if (!text.endsWith("\n")) throw new SegmentIntegrityError("segment " + expected.sha + " is truncated");
    const lines = text.slice(0, -1).split("\n");
    const head = fields(JSON.parse(lines[0] ?? ""));
    if (head["kind"] !== "segment" || head["format"] !== 1 || head["author"] !== expected.author ||
        head["start"] !== expected.start || head["end"] !== expected.end) {
        throw new SegmentIntegrityError("segment " + expected.sha + " header disagrees with its reference");
    }
    const count = BigInt(expected.end) - BigInt(expected.start) + BigInt(1);
    if (BigInt(lines.length - 1) !== count) {
        throw new SegmentIntegrityError("segment " + expected.sha + " holds the wrong number of records");
    }
    return lines.slice(1).map((line) => {
        if (line.startsWith("{\"bigRecord\":")) {
            const pointer = fields(JSON.parse(line));
            const sha = pointer["bigRecord"];
            if (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha) || Object.keys(pointer).length !== 1) {
                throw new SegmentIntegrityError("segment " + expected.sha + " has a malformed big record pointer");
            }
            return { bigRecord: sha };
        }
        return { text: line };
    });
}

/**
 * @param {string} author
 * @param {ReadonlyArray<{ sha: string, start: string, end: string, bytes: number }>} segments
 * @returns {Uint8Array}
 */
function encodePage(author, segments) {
    const first = segments[0];
    const last = segments[segments.length - 1];
    if (first === undefined || last === undefined) throw new Error("encodePage: empty page");
    return utf8(JSON.stringify({
        format: 1, kind: "page", author, start: first.start, end: last.end,
        segments: segments.map((s) => ({ sha: s.sha, start: s.start, end: s.end, bytes: s.bytes })),
    }));
}

/**
 * @param {Uint8Array} bytes
 * @param {{ sha: string, author: string, start: string, end: string }} expected
 * @returns {Array<{ sha: string, start: string, end: string, bytes: number }>}
 */
function decodePage(bytes, expected) {
    if (sha256Hex(bytes) !== expected.sha) {
        throw new SegmentIntegrityError("page " + expected.sha + " has other bytes than its name");
    }
    const page = fields(JSON.parse(fromUtf8(bytes)));
    const segments = page["segments"];
    if (page["kind"] !== "page" || page["author"] !== expected.author || page["start"] !== expected.start ||
        page["end"] !== expected.end || !Array.isArray(segments)) {
        throw new SegmentIntegrityError("page " + expected.sha + " disagrees with its reference");
    }
    let next = BigInt(expected.start);
    const out = segments.map((value) => {
        const s = fields(value);
        const sha = s["sha"];
        const start = s["start"];
        const end = s["end"];
        const size = s["bytes"];
        if (typeof sha !== "string" || typeof start !== "string" || typeof end !== "string" ||
            typeof size !== "number" || BigInt(start) !== next) {
            throw new SegmentIntegrityError("page " + expected.sha + " has a malformed entry");
        }
        next = BigInt(end) + BigInt(1);
        return { sha, start, end, bytes: size };
    });
    if (next - BigInt(1) !== BigInt(expected.end)) {
        throw new SegmentIntegrityError("page " + expected.sha + " does not cover its range");
    }
    return out;
}

/**
 * Cut a big record's text into a manifest and chunks.
 * @param {string} text
 * @returns {{ manifest: Uint8Array, chunks: Array<Uint8Array> }}
 */
function encodeBigRecord(text) {
    const bytes = utf8(text);
    /** @type {Array<Uint8Array>} */
    const chunks = [];
    for (let at = 0; at < bytes.length; at += CHUNK_BYTES) {
        chunks.push(bytes.slice(at, at + CHUNK_BYTES));
    }
    const manifest = utf8(JSON.stringify({
        format: 1, kind: "big-record", bytes: bytes.length, sha256: sha256Hex(bytes),
        chunks: chunks.map((c) => ({ sha256: sha256Hex(c), bytes: c.length })),
    }));
    return { manifest, chunks };
}

/**
 * @param {Uint8Array} manifestBytes
 * @param {string} manifestSha
 * @returns {{ bytes: number, sha256: string, chunks: Array<{ sha256: string, bytes: number }> }}
 */
function decodeBigRecordManifest(manifestBytes, manifestSha) {
    if (sha256Hex(manifestBytes) !== manifestSha) {
        throw new SegmentIntegrityError("big record manifest " + manifestSha + " has other bytes than its name");
    }
    const m = fields(JSON.parse(fromUtf8(manifestBytes)));
    const chunks = m["chunks"];
    const size = m["bytes"];
    const sha = m["sha256"];
    if (m["kind"] !== "big-record" || typeof size !== "number" || typeof sha !== "string" || !Array.isArray(chunks)) {
        throw new SegmentIntegrityError("big record manifest " + manifestSha + " is malformed");
    }
    return {
        bytes: size,
        sha256: sha,
        chunks: chunks.map((c) => {
            const chunk = fields(c);
            const chunkSha = chunk["sha256"];
            const chunkBytes = chunk["bytes"];
            if (typeof chunkSha !== "string" || typeof chunkBytes !== "number") {
                throw new SegmentIntegrityError("big record manifest " + manifestSha + " has a malformed chunk");
            }
            return { sha256: chunkSha, bytes: chunkBytes };
        }),
    };
}

module.exports = {
    BIG_RECORD_BYTES,
    CHUNK_BYTES,
    PAGE_SEGMENTS,
    SEGMENT_BYTES,
    TAIL_SEGMENTS,
    SegmentIntegrityError,
    decodeBigRecordManifest,
    decodePage,
    decodeSegment,
    encodeBigRecord,
    encodePage,
    encodeSegment,
    isSegmentIntegrityError,
};
