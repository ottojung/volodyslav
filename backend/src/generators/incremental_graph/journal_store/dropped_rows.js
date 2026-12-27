/**
 * Reading one replica's Journal rows where some of them are dropped
 * (`docs/specs/skrynia-local-storage-limit.md`, "Readers of local Journal rows").
 *
 * A dropped row is either absent from its key or replaced by a header stub, and a range
 * stub beside the records covers its coordinate (`journal_stub.js`). Every reader of
 * local records reads through this module, which answers a dropped row with its stored
 * text, fetched from the cache folder by the running maintenance pass's fetcher
 * (`journal_item_fetcher.js`), or throws `MissingDataError` naming the range when no
 * pass is running. It never yields a stub's text as a record. A coordinate that is
 * absent and that no range stub covers stays absent, so a reader that refuses holes
 * still refuses it.
 *
 * Fetched rows are not written back. A reader keeps the one range it is reading in
 * memory and lets go of it when it moves past it; the pass keeps the ranges it fetched,
 * up to a bound, so a read of one record after another in the same range fetches the
 * range once (`fetched_ranges.js`).
 */

const { createHash } = require('node:crypto');
const { journalKeyToString, journalTextToString, makeMissingDataError, stringToJournalKey } = require('../database');
const { decodeRecordCoordinate, encodeRecordCoordinate } = require('./record_coordinate_key');
const {
    RANGE_STUB_KEY_PREFIX, isHeaderStub, isRangeStub, looksLikeStub, parseJournalStub, parseRangeStubKey,
    unpackJournalRows,
} = require('./journal_stub');
const { rowsOfPassRange } = require('./fetched_ranges');

/** @typedef {import('./sublevel_source').JournalRanges} JournalRanges */
/** @typedef {import('./journal_item_fetcher').JournalItemFetcher} JournalItemFetcher */
/** @typedef {import('./journal_stub').RangeStub} RangeStub */
/** @typedef {import('./journal_stub').HeaderStub} HeaderStub */
/** @typedef {import('../database/types').JournalKey} JournalKey */
/** @typedef {import('../database/root_database').JournalDatabase} JournalDatabase */

const UPPER = '\uFFFF';

/** The first coordinate of every writer's stream. */
const FIRST_SEQUENCE = BigInt(1);

/**
 * The range reads of a replica's journal, for a caller which holds its `JournalDatabase`.
 * @param {JournalDatabase} journalDatabase
 * @returns {JournalRanges}
 */
function rangesOfJournal(journalDatabase) {
    return { iterator: (options) => journalDatabase.entries(options), keepsEveryRow: journalDatabase.keepsEveryRow === true };
}

/** Thrown when a fetched range does not hold the rows its stub key names. */
class DroppedRangeError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'DroppedRangeError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is DroppedRangeError}
 */
function isDroppedRangeError(object) {
    return object instanceof DroppedRangeError;
}

/**
 * One range stub as stored: its key, the writer and coordinates it names, and the stub.
 * @typedef {object} StoredRange
 * @property {string} key
 * @property {string} author
 * @property {bigint} from
 * @property {bigint} to
 * @property {RangeStub} stub
 */

/**
 * The record key of `author`'s coordinate `sequence`, as text.
 * @param {string} author
 * @param {bigint} sequence
 * @returns {string}
 */
function recordKeyText(author, sequence) {
    return 'record|' + author + '|' + encodeRecordCoordinate(sequence.toString());
}

/**
 * The coordinate a record key names, or `undefined` for another key.
 * @param {string} key
 * @returns {bigint | undefined}
 */
function sequenceOfRecordKey(key) {
    if (!key.startsWith('record|')) return undefined;
    const digits = decodeRecordCoordinate(key.slice(key.lastIndexOf('|') + 1));
    return digits === undefined ? undefined : BigInt(digits);
}

/**
 * The range stub covering `author`'s coordinate `sequence`, or `undefined`. A Journal
 * that keeps every row (a Node database's) holds no range stub, so it is not read.
 * @param {JournalRanges} ranges
 * @param {string} author
 * @param {bigint} sequence
 * @returns {Promise<StoredRange | undefined>}
 */
async function coveringRange(ranges, author, sequence) {
    if (ranges.keepsEveryRow === true) return undefined;
    const prefix = RANGE_STUB_KEY_PREFIX + author + '|';
    const bound = prefix + encodeRecordCoordinate(sequence.toString()) + '|' + UPPER;
    for await (const [rawKey, rawText] of ranges.iterator({
        gte: stringToJournalKey(prefix), lte: stringToJournalKey(bound), reverse: true, limit: 1,
    })) {
        const key = journalKeyToString(rawKey);
        const named = parseRangeStubKey(key);
        const stub = parseJournalStub(journalTextToString(rawText));
        if (named === undefined || named.author !== author || !isRangeStub(stub)) {
            throw new DroppedRangeError('the range stub ' + key + ' is malformed');
        }
        return named.to >= sequence ? { key, author, from: named.from, to: named.to, stub } : undefined;
    }
    return undefined;
}

/**
 * Where the first range stub of `author` that starts after `sequence` starts, or
 * `undefined` when there is none.
 * @param {JournalRanges} ranges
 * @param {string} author
 * @param {bigint} sequence
 * @returns {Promise<bigint | undefined>}
 */
async function nextRangeFrom(ranges, author, sequence) {
    if (ranges.keepsEveryRow === true) return undefined;
    const prefix = RANGE_STUB_KEY_PREFIX + author + '|';
    const lower = prefix + encodeRecordCoordinate((sequence + BigInt(1)).toString());
    for await (const [rawKey] of ranges.iterator({ gte: stringToJournalKey(lower), lte: stringToJournalKey(prefix + UPPER), limit: 1 })) {
        const key = journalKeyToString(rawKey);
        const named = parseRangeStubKey(key);
        if (named === undefined || named.author !== author) {
            throw new DroppedRangeError('the range stub ' + key + ' is malformed');
        }
        return named.from;
    }
    return undefined;
}

/**
 * Whether some range stub of `author` overlaps the coordinates `from..to`.
 * @param {JournalRanges} ranges
 * @param {string} author
 * @param {bigint} from
 * @param {bigint} to
 * @returns {Promise<boolean>}
 */
async function overlapsDroppedRange(ranges, author, from, to) {
    if (ranges.keepsEveryRow === true) return false;
    if (await coveringRange(ranges, author, from) !== undefined) return true;
    const prefix = RANGE_STUB_KEY_PREFIX + author + '|';
    const lower = prefix + encodeRecordCoordinate(from.toString());
    const upper = prefix + encodeRecordCoordinate(to.toString()) + '|' + UPPER;
    for await (const _key of ranges.iterator({ gte: stringToJournalKey(lower), lte: stringToJournalKey(upper), limit: 1 })) {
        return true;
    }
    return false;
}

/**
 * Every range stub of a replica's Journal, in key order.
 * @param {JournalRanges} ranges
 * @returns {AsyncGenerator<StoredRange>}
 */
async function* storedRanges(ranges) {
    for await (const [rawKey, rawText] of ranges.iterator({
        gte: stringToJournalKey(RANGE_STUB_KEY_PREFIX),
        lte: stringToJournalKey(RANGE_STUB_KEY_PREFIX + UPPER),
    })) {
        const key = journalKeyToString(rawKey);
        const named = parseRangeStubKey(key);
        const stub = parseJournalStub(journalTextToString(rawText));
        if (named === undefined || !isRangeStub(stub)) {
            throw new DroppedRangeError('the range stub ' + key + ' is malformed');
        }
        yield { key, author: named.author, from: named.from, to: named.to, stub };
    }
}

/**
 * The rows a range stub stands for, by coordinate, checked against the stub key.
 * @param {StoredRange} range
 * @param {string} packed - The packed bytes, already checked against the stub's hash.
 * @returns {Map<bigint, string>}
 */
function rowsOfPacked(range, packed) {
    const rows = unpackJournalRows(packed);
    /** @type {Map<bigint, string>} */
    const out = new Map();
    let expected = range.from;
    for (const row of rows ?? []) {
        if (row.key !== recordKeyText(range.author, expected)) {
            throw new DroppedRangeError('the range ' + range.key + ' holds row ' + row.key + ' out of place');
        }
        out.set(expected, row.text);
        expected += BigInt(1);
    }
    if (rows === undefined || expected !== range.to + BigInt(1)) {
        throw new DroppedRangeError('the range ' + range.key + ' does not hold every row it names');
    }
    return out;
}

/**
 * Fetch the rows of a range with `fetcher`, or throw `MissingDataError` when there is
 * none. The pass of `fetcher` fetches each range once while it keeps it in memory
 * (`fetched_ranges.js`).
 * @param {StoredRange} range
 * @param {JournalItemFetcher | undefined} fetcher
 * @returns {Promise<Map<bigint, string>>}
 */
async function fetchRangeRows(range, fetcher) {
    if (fetcher === undefined) {
        throw makeMissingDataError('journal ' + range.key, range.stub.sha256, 'journal');
    }
    return await rowsOfPassRange(fetcher, range.key + '|' + range.stub.sha256, range.stub.bytes, async () => {
        const packed = await fetcher(range.stub.sha256, range.stub.bytes, { author: range.author, from: range.from, to: range.to });
        if (createHash('sha256').update(packed, 'utf8').digest('hex') !== range.stub.sha256) {
            throw new DroppedRangeError('the fetched range ' + range.key + ' does not hash to its stub');
        }
        return rowsOfPacked(range, packed);
    });
}

/**
 * A reader's one range in memory: the range covering a coordinate, fetched once.
 * @param {JournalRanges} ranges
 * @param {string} author
 * @param {JournalItemFetcher | undefined} fetcher
 * @returns {(sequence: bigint) => Promise<{ range: StoredRange, rows: Map<bigint, string> } | undefined>}
 */
function rangeHolder(ranges, author, fetcher) {
    /** @type {{ range: StoredRange, rows: Map<bigint, string> } | undefined} */
    let held = undefined;
    return async (sequence) => {
        if (held !== undefined && held.range.from <= sequence && sequence <= held.range.to) return held;
        const range = await coveringRange(ranges, author, sequence);
        if (range === undefined) return undefined;
        held = undefined;
        held = { range, rows: await fetchRangeRows(range, fetcher) };
        return held;
    };
}

/**
 * One writer's rows `start..end` in coordinate order, dropped ones read from their
 * ranges. A stored row is yielded as it is stored, so a reader decodes and checks it as
 * before. A coordinate that is absent and covered by no range is skipped, and the rows
 * after it are read on, from the next range or row. Coordinates start at 1, so a read
 * from 0 starts there: a writer whose first rows are dropped, with no row left at 1, is
 * read from its first range (the test round of Dec 27 met a reset that refused such a
 * Journal as having a hole at 1).
 * @param {JournalRanges} ranges
 * @param {string} author
 * @param {bigint} start
 * @param {bigint} end
 * @param {JournalItemFetcher | undefined} fetcher
 * @returns {AsyncGenerator<[JournalKey, string]>}
 */
async function* resolvedRecordRows(ranges, author, start, end, fetcher) {
    const inRange = rangeHolder(ranges, author, fetcher);
    let expected = start < FIRST_SEQUENCE ? FIRST_SEQUENCE : start;
    /**
     * @param {bigint} until
     * @returns {AsyncGenerator<[JournalKey, string]>}
     */
    async function* fill(until) {
        while (expected < until) {
            const held = await inRange(expected);
            if (held === undefined) {
                const next = await nextRangeFrom(ranges, author, expected);
                expected = next !== undefined && next < until ? next : until;
                continue;
            }
            const last = held.range.to < until - BigInt(1) ? held.range.to : until - BigInt(1);
            for (let s = expected; s <= last; s += BigInt(1)) {
                const text = held.rows.get(s);
                if (text !== undefined) yield [stringToJournalKey(recordKeyText(author, s)), text];
            }
            expected = last + BigInt(1);
        }
    }
    for await (const [rawKey, rawText] of ranges.iterator({
        gte: stringToJournalKey(recordKeyText(author, start)),
        lte: stringToJournalKey(recordKeyText(author, end)),
    })) {
        const sequence = sequenceOfRecordKey(journalKeyToString(rawKey));
        const text = journalTextToString(rawText);
        if (sequence === undefined) {
            yield [rawKey, text];
            continue;
        }
        yield* fill(sequence);
        if (looksLikeStub(text)) {
            // A stub's own text is never yielded as a record.
            const held = await inRange(sequence);
            const stored = held?.rows.get(sequence);
            if (stored === undefined) {
                throw new DroppedRangeError('the stub at ' + recordKeyText(author, sequence) + ' is covered by no range');
            }
            yield [rawKey, stored];
        } else {
            yield [rawKey, text];
        }
        expected = sequence + BigInt(1);
    }
    yield* fill(end + BigInt(1));
}

/**
 * What one coordinate of a replica's Journal holds:
 * - `record`: a stored record text;
 * - `stub`: a header stub, whose bytes are in `range`;
 * - `dropped`: nothing at its key, inside `range`;
 * - `absent`: nothing, and no range covers it.
 * @typedef {{ status: 'record', text: string } | { status: 'stub', stub: HeaderStub, range: StoredRange | undefined }
 *   | { status: 'dropped', range: StoredRange } | { status: 'absent' }} RecordRow
 */

/**
 * @param {JournalRanges} ranges
 * @param {string} author
 * @param {bigint} sequence
 * @returns {Promise<RecordRow>}
 */
async function recordRowAt(ranges, author, sequence) {
    const key = stringToJournalKey(recordKeyText(author, sequence));
    for await (const [found, rawText] of ranges.iterator({ gte: key, lte: key, limit: 1 })) {
        if (journalKeyToString(found) !== journalKeyToString(key)) break;
        const text = journalTextToString(rawText);
        const stub = parseJournalStub(text);
        if (isHeaderStub(stub)) return { status: 'stub', stub, range: await coveringRange(ranges, author, sequence) };
        return { status: 'record', text };
    }
    const range = await coveringRange(ranges, author, sequence);
    return range === undefined ? { status: 'absent' } : { status: 'dropped', range };
}

/**
 * The stored text of one record, read from its range when it is dropped, or
 * `undefined` when nothing is retained there.
 * @param {JournalRanges} ranges
 * @param {string} author
 * @param {bigint} sequence
 * @param {JournalItemFetcher | undefined} fetcher
 * @returns {Promise<string | undefined>}
 */
async function resolvedRecordText(ranges, author, sequence, fetcher) {
    const row = await recordRowAt(ranges, author, sequence);
    if (row.status === 'record') return row.text;
    if (row.status === 'absent') return undefined;
    if (row.range === undefined) {
        throw new DroppedRangeError('the header stub of ' + recordKeyText(author, sequence) + ' has no range');
    }
    return (await fetchRangeRows(row.range, fetcher)).get(sequence);
}

module.exports = {
    coveringRange,
    fetchRangeRows,
    isDroppedRangeError,
    overlapsDroppedRange,
    rangesOfJournal,
    recordKeyText,
    recordRowAt,
    resolvedRecordRows,
    resolvedRecordText,
    rowsOfPacked,
    sequenceOfRecordKey,
    storedRanges,
};
