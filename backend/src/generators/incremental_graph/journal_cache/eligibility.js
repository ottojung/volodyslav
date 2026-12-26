/**
 * When a run of one writer's Journal rows may be dropped from a replica, and what the
 * drop writes (`docs/specs/skrynia-local-storage-limit.md`, "What may be dropped", "The
 * stub").
 *
 * A run `from..to` of writer A may be dropped from replica r only when:
 * - r is at the database version of this device's last confirmed published state;
 * - a sealed segment or page of A in that state's layout covers `to`, so every row of
 *   the run is in a segment the publish never reads again (a tail segment never counts);
 * - `to` is below A's published end, whose row the next publish reads to check for a
 *   rollback;
 * - `to` is below A's last row and below the committed frontier for A in r, so every
 *   reader that looks only at a writer's end (its length, its head, its frontier, the
 *   catch-up's comparison) reads a full row, and below them in the other replica too,
 *   unless that one is the inactive replica and the next catch-up copies it whole, so
 *   that the catch-up, which reads and copies only records past the inactive replica's
 *   frontier, never copies a dropped row of the run (`keptLimit`);
 * - r holds every row of the run as a record, none of them dropped already, and a run
 *   of more than one row holds only rows under 4 KiB (a larger row is dropped alone).
 *
 * The drop writes, in each replica that qualifies and holds the same rows: one range
 * stub, the deletion of every row, and, for every row that is a node's head in either
 * replica, a header stub at its key instead of the deletion.
 */

const { createHash } = require('node:crypto');
const skrynia = require('../../../skrynia');
const { journalKeyToString, journalTextToString, stringToJournalKey } = require('../database');
const {
    headerStubOf, journalStubText, looksLikeStub, overlapsDroppedRange, rangesOfJournal, readCommittedWriterState,
    readRetainedLengths, recordKeyText, retainedShardKeyText, sequenceOfRecordKey,
} = require('../journal_store');
const { encodeHeadHeader, headHeaderOf } = require('../journal_retained');
const {
    compareJournalSequence, isDeleteEvent, isJournalError, isValueEvent, journalAuthorToString,
    journalRecordIdToString, journalSequenceAtFrontier, journalSequenceToString, nodeKeyToCanonicalString,
    tryDecodeJournalRecord,
} = require('../journal');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../../../skrynia').PublishedRecord} PublishedRecord */
/** @typedef {import('../journal_store').PackedRow} PackedRow */
/** @typedef {'x' | 'y'} Replica */

/** @type {ReadonlyArray<Replica>} */
const REPLICAS = Object.freeze(['x', 'y']);

/** A row of this many stored bytes or more is dropped alone. */
const LARGE_ROW_BYTES = 4096;

/**
 * What this device's last confirmed published state covers of each writer.
 * @typedef {object} PublishedCover
 * @property {string} databaseVersion
 * @property {Map<string, { sealedEnd: bigint, end: bigint }>} authors - `sealedEnd` is
 *   the last coordinate a sealed segment or page covers (0 when none does); `end` the
 *   published end.
 */

/**
 * @param {PublishedRecord | undefined} record
 * @returns {PublishedCover | undefined}
 */
function publishedCover(record) {
    if (record === undefined) return undefined;
    const state = skrynia.parseDeviceState(skrynia.utf8(record.stateText));
    /** @type {Map<string, { sealedEnd: bigint, end: bigint }>} */
    const authors = new Map();
    for (const [author, coverage] of Object.entries(state.authors)) {
        const layout = record.layouts[author];
        let sealedEnd = BigInt(0);
        for (const ref of [...(layout?.pages ?? []), ...(layout?.sealed ?? [])]) {
            if (BigInt(ref.end) > sealedEnd) sealedEnd = BigInt(ref.end);
        }
        authors.set(author, { sealedEnd, end: BigInt(coverage.end) });
    }
    return { databaseVersion: state.databaseVersion, authors };
}

/**
 * The greatest coordinate of `author` that replica `replica` must keep as a full row:
 * its last row and its committed frontier, the lower of the two.
 * @param {RootDatabase} db
 * @param {Replica} replica
 * @param {string} author
 * @returns {Promise<bigint | undefined>}
 */
async function lastKept(db, replica, author) {
    const journal = db.schemaStorageForReplica(replica).journal;
    const lengths = await readRetainedLengths(rangesOfJournal(journal));
    if (isJournalError(lengths)) return undefined;
    const last = lengths.get(author);
    const state = await readCommittedWriterState(journal, db.getFingerprint(), true);
    if (last === undefined || isJournalError(state)) return undefined;
    const name = journalAuthorToString(state.localWriter);
    let frontier = undefined;
    for (const [writer] of state.committedFrontier) {
        if (journalAuthorToString(writer) !== author) continue;
        const at = journalSequenceAtFrontier(state.committedFrontier, writer);
        frontier = name === author && compareJournalSequence(state.writerHead, at) > 0 ? state.writerHead : at;
    }
    if (frontier === undefined) return undefined;
    const kept = BigInt(journalSequenceToString(frontier));
    const lastValue = BigInt(journalSequenceToString(last));
    return kept < lastValue ? kept : lastValue;
}

/**
 * The greatest coordinate of `author` that replica `replica` may drop up to, 0 when none:
 * below its own last kept row, and below the other replica's (0 when the other holds no
 * row of `author`), so that the replica catch-up, which copies only records past the
 * inactive replica's frontier, never copies a dropped row. The other replica sets no
 * bound when it is the inactive one and is not faithful
 * (`RootDatabase.inactiveReplicaIsFaithful`): the next catch-up copies it whole, stubs
 * included.
 * @param {RootDatabase} db
 * @param {Replica} replica
 * @param {string} author
 * @returns {Promise<bigint>}
 */
async function keptLimit(db, replica, author) {
    const own = await lastKept(db, replica, author);
    if (own === undefined) return BigInt(0);
    const other = replica === 'x' ? 'y' : 'x';
    if (other === db.otherReplicaName() && !await db.inactiveReplicaIsFaithful()) return own - BigInt(1);
    const kept = await lastKept(db, other, author);
    if (kept === undefined) return BigInt(0);
    return kept < own ? kept - BigInt(1) : own - BigInt(1);
}

/**
 * The database version the active replica is at.
 * @param {RootDatabase} db
 * @returns {Promise<unknown>}
 */
async function activeVersion(db) {
    return await db.schemaStorageForReplica(db.currentReplicaName()).global.get('version');
}

/**
 * Why replica `replica` may not drop `author`'s rows `from..to`, or `undefined`.
 * @param {RootDatabase} db
 * @param {Replica} replica
 * @param {string} author
 * @param {bigint} from
 * @param {bigint} to
 * @param {PublishedCover} cover
 * @returns {Promise<string | undefined>}
 */
async function replicaRefusal(db, replica, author, from, to, cover) {
    if (from < BigInt(1) || to < from) return 'the range is empty';
    const version = await db.schemaStorageForReplica(replica).global.get('version');
    if (version !== cover.databaseVersion) return `replica ${replica} is not at the published database version`;
    // A replica left at the old version by an interrupted cut-over is replaced whole.
    if (version !== await activeVersion(db)) return `replica ${replica} is at another database version than the active replica`;
    const covered = cover.authors.get(author);
    if (covered === undefined || to > covered.sealedEnd) {
        return 'no sealed segment or page this device published covers it';
    }
    if (to >= covered.end) return 'it holds the row at the published end';
    if (to > await keptLimit(db, replica, author)) return `it is not below the writer's last kept row in both replicas`;
    return undefined;
}

/**
 * The rows `from..to` of `author` that replica `replica` holds, every one a record, or
 * why it does not hold them so.
 * @param {RootDatabase} db
 * @param {Replica} replica
 * @param {string} author
 * @param {bigint} from
 * @param {bigint} to
 * @returns {Promise<{ rows: Array<PackedRow> } | { refusal: string }>}
 */
async function heldRows(db, replica, author, from, to) {
    const ranges = rangesOfJournal(db.schemaStorageForReplica(replica).journal);
    if (await overlapsDroppedRange(ranges, author, from, to)) return { refusal: 'part of it is dropped already' };
    /** @type {Array<PackedRow>} */
    const rows = [];
    let expected = from;
    for await (const [rawKey, rawText] of ranges.iterator({
        gte: stringToJournalKey(recordKeyText(author, from)), lte: stringToJournalKey(recordKeyText(author, to)),
    })) {
        const key = journalKeyToString(rawKey);
        const text = journalTextToString(rawText);
        if (sequenceOfRecordKey(key) !== expected || looksLikeStub(text)) {
            return { refusal: `replica ${replica} does not hold row ${expected.toString()} as a record` };
        }
        if (from < to && skrynia.utf8(text).length >= LARGE_ROW_BYTES) {
            return { refusal: `row ${expected.toString()} is 4 KiB or more and is dropped alone` };
        }
        rows.push({ key, text });
        expected += BigInt(1);
    }
    if (expected !== to + BigInt(1)) return { refusal: `replica ${replica} does not hold every row of it` };
    return { rows };
}

/**
 * The header stub text, by row key, of every row that is a node's head in either
 * replica, or why one cannot be written.
 * @param {RootDatabase} db
 * @param {ReadonlyArray<PackedRow>} rows
 * @returns {Promise<{ headers: Map<string, string> } | { refusal: string }>}
 */
async function headerStubs(db, rows) {
    /** @type {Map<string, string>} */
    const headers = new Map();
    for (const row of rows) {
        const record = tryDecodeJournalRecord(row.text);
        if (record instanceof Error) return { refusal: `row ${row.key} is not a record` };
        if (!isValueEvent(record) && !isDeleteEvent(record)) continue;
        const shardKey = stringToJournalKey(retainedShardKeyText(nodeKeyToCanonicalString(record.node)));
        const idText = journalRecordIdToString(record.id);
        for (const replica of REPLICAS) {
            const shard = await db.schemaStorageForReplica(replica).journal.get(shardKey);
            if (shard === undefined || headIdOf(journalTextToString(shard)) !== idText) continue;
            const sha256 = createHash('sha256').update(row.text, 'utf8').digest('hex');
            const text = encodeHeadHeaderStub(record, sha256);
            if (text === undefined) return { refusal: `row ${row.key} is not stored in its canonical text` };
            headers.set(row.key, text);
        }
    }
    return { headers };
}

/**
 * The header stub text of a head record, from the record itself, or `undefined` when
 * the record's stored text (of hash `sha256`) is not its canonical text.
 * @param {import('../journal/records').ValueEvent | import('../journal/records').DeleteEvent} record
 * @param {string} sha256
 * @returns {string | undefined}
 */
function encodeHeadHeaderStub(record, sha256) {
    const header = headHeaderOf(record);
    if (header.recordHash !== sha256) return undefined;
    return journalStubText(headerStubOf(sha256, encodeHeadHeader(header).record));
}

/**
 * @param {string} shardText
 * @returns {unknown}
 */
function headIdOf(shardText) {
    try {
        const shard = JSON.parse(shardText);
        return shard !== null && typeof shard === 'object' ? Reflect.get(shard, 'headId') : undefined;
    } catch {
        return undefined;
    }
}

module.exports = {
    LARGE_ROW_BYTES,
    REPLICAS,
    activeVersion,
    headerStubs,
    heldRows,
    keptLimit,
    publishedCover,
    replicaRefusal,
};
