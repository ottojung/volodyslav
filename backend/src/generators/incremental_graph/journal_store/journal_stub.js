/**
 * The stubs that stand for dropped Journal rows in a browser database
 * (`docs/specs/skrynia-local-storage-limit.md`, "The stub").
 *
 * A dropped run of one writer's rows `a..b` is replaced by one **range stub** under its
 * own key, beside the record keys:
 *
 * ```text
 * dropped|<author>|<coordinate a>|<coordinate b>  {"stub":1,"sha256":...,"bytes":N}
 * ```
 *
 * `sha256` and `bytes` describe the packed rows: each replaced row's key, a tab and its
 * stored text, one row per line, in key order. A record's canonical JSON never holds a
 * raw tab or newline, so the packing is reversible. A large row is dropped as a range of
 * one row.
 *
 * A row in a dropped range that is a node's head in either replica keeps a **header
 * stub** at its own record key, so that a cold start reads the head's header without
 * the range: `{"stub":1,"sha256":<the record text's hash>,"header":<the record without
 * its payload>}`. A header stub never holds bytes of its own: they are in the range
 * stub that covers its coordinate.
 *
 * A record's canonical text starts with `{"id":`, a stub's with `{"stub":1`, so the two
 * are told apart by their first characters, and a stub is never decoded as a record.
 * The Journal learns nothing about node values from any of this: a stub names bytes by
 * their hash and size only.
 */

const { encodeRecordCoordinate, decodeRecordCoordinate } = require('./record_coordinate_key');

/** The key family of range stubs. It sorts before `record|`, beside the records. */
const RANGE_STUB_KEY_PREFIX = 'dropped|';

const STUB_TEXT_START = '{"stub":1,';

/**
 * The properties that this class carries are:
 * - `sha256` is 64 lowercase hexadecimal digits and `bytes` a non-negative safe integer:
 *   the hash and size of the packed rows the stub stands for.
 *
 * The proof of those properties is guaranteed by:
 * - This class can only be introduced through these functions:
 *   - `parseJournalStub(text)`: returns a range stub only after checking that the text
 *     is a JSON object with exactly the keys `stub` (1), `sha256` (matching
 *     `/^[0-9a-f]{64}$/`) and `bytes` (a non-negative safe integer).
 *   - `rangeStubOf(sha256, bytes)`: its only caller, `planDrop` in
 *     `journal_cache/drop.js`, passes the hash and length of the bytes
 *     `packJournalRowsChecked` just packed, which unpack to exactly the rows dropped.
 */
class RangeStubClass {
    /** @type {undefined} */
    __brand = undefined;
    /** @param {string} sha256 @param {number} bytes */
    constructor(sha256, bytes) {
        this.sha256 = sha256;
        this.bytes = bytes;
        Object.freeze(this);
    }
}

/**
 * The properties that this class carries are:
 * - `sha256` is 64 lowercase hexadecimal digits: the hash of one record's stored text;
 * - `header` is the text of that record without its payload, as `encodeHeadHeader`
 *   writes it.
 *
 * The proof of those properties is guaranteed by:
 * - This class can only be introduced through these functions:
 *   - `parseJournalStub(text)`: returns a header stub only after checking that the text
 *     is a JSON object with exactly the keys `stub` (1), `sha256` (matching
 *     `/^[0-9a-f]{64}$/`) and `header` (a string). Whether `header` decodes and names
 *     the same record is checked by its reader, `readHeadHeader`, against the shard.
 *   - `headerStubOf(sha256, header)`: its callers pass a head's record hash and the
 *     text `encodeHeadHeader` wrote of that head's header: `encodeHeadHeaderStub` in
 *     `journal_cache/eligibility.js`, from the record itself after checking that its
 *     header's hash is the stored text's, and `keepHeadHeader` in
 *     `retained_shard_writer.js`, from the retained state's own header.
 */
class HeaderStubClass {
    /** @type {undefined} */
    __brand = undefined;
    /** @param {string} sha256 @param {string} header */
    constructor(sha256, header) {
        this.sha256 = sha256;
        this.header = header;
        Object.freeze(this);
    }
}

/** @typedef {RangeStubClass} RangeStub */
/** @typedef {HeaderStubClass} HeaderStub */

/**
 * @param {unknown} value
 * @returns {value is RangeStub}
 */
function isRangeStub(value) {
    return value instanceof RangeStubClass;
}

/**
 * @param {unknown} value
 * @returns {value is HeaderStub}
 */
function isHeaderStub(value) {
    return value instanceof HeaderStubClass;
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function looksLikeStub(text) {
    return text.startsWith(STUB_TEXT_START);
}

/**
 * The stub a stored Journal text is, or `undefined` when it is not one.
 * @param {string} text
 * @returns {RangeStub | HeaderStub | undefined}
 */
function parseJournalStub(text) {
    if (!looksLikeStub(text)) return undefined;
    /** @type {unknown} */
    let value;
    try {
        value = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const keys = Object.keys(value).sort().join(',');
    const sha256 = Reflect.get(value, 'sha256');
    if (Reflect.get(value, 'stub') !== 1 || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
        return undefined;
    }
    const bytes = Reflect.get(value, 'bytes');
    if (keys === 'bytes,sha256,stub' && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0) {
        return new RangeStubClass(sha256, bytes);
    }
    const header = Reflect.get(value, 'header');
    if (keys === 'header,sha256,stub' && typeof header === 'string') {
        return new HeaderStubClass(sha256, header);
    }
    return undefined;
}

/**
 * @param {string} sha256
 * @param {number} bytes
 * @returns {RangeStub}
 */
function rangeStubOf(sha256, bytes) {
    return new RangeStubClass(sha256, bytes);
}

/**
 * @param {string} sha256
 * @param {string} header
 * @returns {HeaderStub}
 */
function headerStubOf(sha256, header) {
    return new HeaderStubClass(sha256, header);
}

/**
 * The stored text of a stub.
 * @param {RangeStub | HeaderStub} stub
 * @returns {string}
 */
function journalStubText(stub) {
    return isRangeStub(stub)
        ? JSON.stringify({ stub: 1, sha256: stub.sha256, bytes: stub.bytes })
        : JSON.stringify({ stub: 1, sha256: stub.sha256, header: stub.header });
}

/**
 * The key of the range stub of `author`'s rows `from..to`.
 * @param {string} author
 * @param {bigint} from
 * @param {bigint} to
 * @returns {string}
 */
function rangeStubKey(author, from, to) {
    return RANGE_STUB_KEY_PREFIX + author + '|' + encodeRecordCoordinate(from.toString()) + '|' +
        encodeRecordCoordinate(to.toString());
}

/**
 * The writer and coordinates a range stub key names, or `undefined` for another key.
 * @param {string} key
 * @returns {{ author: string, from: bigint, to: bigint } | undefined}
 */
function parseRangeStubKey(key) {
    if (!key.startsWith(RANGE_STUB_KEY_PREFIX)) return undefined;
    const parts = key.slice(RANGE_STUB_KEY_PREFIX.length).split('|');
    if (parts.length !== 3) return undefined;
    const [author, fromText, toText] = parts;
    if (author === undefined || fromText === undefined || toText === undefined) return undefined;
    const from = decodeRecordCoordinate(fromText);
    const to = decodeRecordCoordinate(toText);
    if (from === undefined || to === undefined || BigInt(from) > BigInt(to)) return undefined;
    return { author, from: BigInt(from), to: BigInt(to) };
}

/**
 * One packed row: its key in the Journal sublevel and its stored text.
 * @typedef {{ key: string, text: string }} PackedRow
 */

/**
 * The packed bytes of some rows, in the order given.
 * @param {ReadonlyArray<PackedRow>} rows
 * @returns {string}
 */
function packJournalRows(rows) {
    return rows.map((row) => row.key + '\t' + row.text + '\n').join('');
}

/**
 * The rows packed bytes hold, or `undefined` when they are not packed rows.
 * @param {string} packed
 * @returns {Array<PackedRow> | undefined}
 */
function unpackJournalRows(packed) {
    if (packed === '' || !packed.endsWith('\n')) return undefined;
    /** @type {Array<PackedRow>} */
    const rows = [];
    for (const line of packed.slice(0, -1).split('\n')) {
        const tab = line.indexOf('\t');
        if (tab <= 0) return undefined;
        rows.push({ key: line.slice(0, tab), text: line.slice(tab + 1) });
    }
    return rows;
}

/**
 * The packed bytes of some rows, or `undefined` when unpacking them would not give back
 * exactly the same rows (a key that holds a tab or a newline, or is empty, or a text that
 * holds a newline), so nothing is ever dropped that could not be read back as it was.
 * @param {ReadonlyArray<PackedRow>} rows
 * @returns {string | undefined}
 */
function packJournalRowsChecked(rows) {
    const packed = packJournalRows(rows);
    const back = unpackJournalRows(packed);
    const same = back !== undefined && back.length === rows.length &&
        back.every((row, i) => row.key === rows[i]?.key && row.text === rows[i]?.text);
    return same ? packed : undefined;
}

module.exports = {
    RANGE_STUB_KEY_PREFIX,
    headerStubOf,
    isHeaderStub,
    isRangeStub,
    journalStubText,
    looksLikeStub,
    packJournalRows,
    packJournalRowsChecked,
    parseJournalStub,
    parseRangeStubKey,
    rangeStubKey,
    rangeStubOf,
    unpackJournalRows,
};
