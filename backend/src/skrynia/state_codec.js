/**
 * The device state object `R/d/<device>/state` (`docs/specs/skrynia-store-layout.md`).
 *
 * One object is one consistent cut of one device: everything it names is immutable and
 * content-addressed, so a reader that holds these bytes holds one moment of that device.
 * Sequences are canonical decimal strings, so any Journal width round-trips.
 */

const { fromUtf8, utf8 } = require("./bytes");

const STATE_FORMAT = 1;

/**
 * @typedef {object} SegmentRef
 * @property {string} sha
 * @property {string} start - First record sequence it holds.
 * @property {string} end - Last record sequence it holds.
 * @property {number} bytes - Bytes of the object.
 */

/**
 * @typedef {object} PageRef
 * @property {string} sha
 * @property {string} start
 * @property {string} end
 */

/**
 * The segments that together hold records `1..end` of one author, with no gap and
 * no overlap, in order: pages, then sealed segments, then tail segments.
 * @typedef {object} AuthorCoverage
 * @property {string} end
 * @property {string} endSha - SHA-256 of record `end`'s text.
 * @property {Array<PageRef>} pages
 * @property {Array<SegmentRef>} sealed
 * @property {Array<SegmentRef>} tail
 */

/**
 * @typedef {object} DeviceState
 * @property {number} format
 * @property {string} device
 * @property {number} counter
 * @property {string | null} previous - SHA-256 of the previous state's bytes.
 * @property {string} fingerprint - The writer this folder belongs to.
 * @property {string} databaseVersion
 * @property {string} graphScheme
 * @property {string} writerState - The committed writer state text, exactly as stored.
 * @property {number} lastNodeIndex
 * @property {Record<string, AuthorCoverage>} authors
 */

class DeviceStateFormatError extends Error {
    /** @param {string} message */
    constructor(message) {
        super("malformed device state: " + message);
        this.name = "DeviceStateFormatError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is DeviceStateFormatError}
 */
function isDeviceStateFormatError(object) {
    return object instanceof DeviceStateFormatError;
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isSequence(value) {
    return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isHash(value) {
    return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/**
 * @param {unknown} value
 * @param {string} where
 * @returns {Record<string, unknown>}
 */
function record(value, where) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new DeviceStateFormatError(where + " is not an object");
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = v;
    return out;
}

/**
 * @param {unknown} value
 * @param {string} where
 * @param {boolean} withBytes
 * @returns {SegmentRef}
 */
function parseRef(value, where, withBytes) {
    const r = record(value, where);
    const bytes = withBytes ? r["bytes"] : 0;
    if (!isHash(r["sha"]) || !isSequence(r["start"]) || !isSequence(r["end"]) ||
        typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 ||
        BigInt(r["start"]) < BigInt(1) || BigInt(r["end"]) < BigInt(r["start"])) {
        throw new DeviceStateFormatError(where + " is not a valid reference");
    }
    return { sha: r["sha"], start: r["start"], end: r["end"], bytes };
}

/**
 * Check that the references cover `1..end` exactly, in order.
 * @param {Array<{ start: string, end: string }>} refs
 * @param {string} end
 * @param {string} author
 */
function checkContiguous(refs, end, author) {
    let next = BigInt(1);
    for (const ref of refs) {
        if (BigInt(ref.start) !== next) {
            throw new DeviceStateFormatError("author " + author + " has a gap or overlap at " + ref.start);
        }
        next = BigInt(ref.end) + BigInt(1);
    }
    if (next - BigInt(1) !== BigInt(end)) {
        throw new DeviceStateFormatError("author " + author + " coverage ends at " + String(next - BigInt(1)) + ", not " + end);
    }
}

/**
 * @param {unknown} value
 * @param {string} author
 * @returns {AuthorCoverage}
 */
function parseCoverage(value, author) {
    const r = record(value, "author " + author);
    const pages = r["pages"];
    const sealed = r["sealed"];
    const tail = r["tail"];
    if (!isSequence(r["end"]) || !isHash(r["endSha"]) || !Array.isArray(pages) ||
        !Array.isArray(sealed) || !Array.isArray(tail)) {
        throw new DeviceStateFormatError("author " + author + " has malformed coverage");
    }
    const coverage = {
        end: r["end"],
        endSha: r["endSha"],
        pages: pages.map((p, i) => {
            const ref = parseRef(p, `author ${author} page ${i}`, false);
            return { sha: ref.sha, start: ref.start, end: ref.end };
        }),
        sealed: sealed.map((s, i) => parseRef(s, `author ${author} sealed ${i}`, true)),
        tail: tail.map((s, i) => parseRef(s, `author ${author} tail ${i}`, true)),
    };
    checkContiguous([...coverage.pages, ...coverage.sealed, ...coverage.tail], coverage.end, author);
    return coverage;
}

/**
 * Parse and validate state bytes.
 * @param {Uint8Array} bytes
 * @returns {DeviceState}
 */
function parseDeviceState(bytes) {
    /** @type {unknown} */
    let parsed;
    try {
        parsed = JSON.parse(fromUtf8(bytes));
    } catch {
        throw new DeviceStateFormatError("not JSON text");
    }
    const r = record(parsed, "state");
    const counter = r["counter"];
    const previous = r["previous"];
    const lastNodeIndex = r["lastNodeIndex"];
    if (r["format"] !== STATE_FORMAT) throw new DeviceStateFormatError("unknown format");
    if (typeof r["device"] !== "string" || !/^[a-z]{16}$/.test(r["device"])) throw new DeviceStateFormatError("bad device");
    if (typeof counter !== "number" || !Number.isSafeInteger(counter) || counter < 1) throw new DeviceStateFormatError("bad counter");
    if (previous !== null && !isHash(previous)) throw new DeviceStateFormatError("bad previous");
    if (typeof r["fingerprint"] !== "string" || typeof r["databaseVersion"] !== "string" ||
        typeof r["graphScheme"] !== "string" || typeof r["writerState"] !== "string") {
        throw new DeviceStateFormatError("bad global fields");
    }
    if (typeof lastNodeIndex !== "number" || !Number.isSafeInteger(lastNodeIndex) || lastNodeIndex < 0) {
        throw new DeviceStateFormatError("bad lastNodeIndex");
    }
    const authors = record(r["authors"], "authors");
    /** @type {Record<string, AuthorCoverage>} */
    const coverage = {};
    for (const name of Object.keys(authors).sort()) {
        if (!/^[a-z]{9,}$/.test(name)) throw new DeviceStateFormatError("bad author name " + name);
        coverage[name] = parseCoverage(authors[name], name);
    }
    return {
        format: STATE_FORMAT,
        device: r["device"],
        counter,
        previous,
        fingerprint: r["fingerprint"],
        databaseVersion: r["databaseVersion"],
        graphScheme: r["graphScheme"],
        writerState: r["writerState"],
        lastNodeIndex,
        authors: coverage,
    };
}

/**
 * Canonical bytes of a state: fixed field order, authors sorted.
 * @param {DeviceState} state
 * @returns {Uint8Array}
 */
function serializeDeviceState(state) {
    /** @type {Record<string, unknown>} */
    const authors = {};
    for (const name of Object.keys(state.authors).sort()) {
        const c = state.authors[name];
        if (c === undefined) continue;
        authors[name] = {
            end: c.end,
            endSha: c.endSha,
            pages: c.pages.map((p) => ({ sha: p.sha, start: p.start, end: p.end })),
            sealed: c.sealed.map((s) => ({ sha: s.sha, start: s.start, end: s.end, bytes: s.bytes })),
            tail: c.tail.map((s) => ({ sha: s.sha, start: s.start, end: s.end, bytes: s.bytes })),
        };
    }
    return utf8(JSON.stringify({
        format: STATE_FORMAT,
        device: state.device,
        counter: state.counter,
        previous: state.previous,
        fingerprint: state.fingerprint,
        databaseVersion: state.databaseVersion,
        graphScheme: state.graphScheme,
        writerState: state.writerState,
        lastNodeIndex: state.lastNodeIndex,
        authors,
    }));
}

module.exports = {
    STATE_FORMAT,
    isDeviceStateFormatError,
    parseDeviceState,
    serializeDeviceState,
};
