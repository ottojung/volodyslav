/**
 * When a large value counts as synced, so that losing its cache object loses nothing
 * (`docs/specs/skrynia-local-storage-limit.md`, "What may be dropped").
 *
 * A blob may be dropped only when every row that names it qualifies:
 * - the row is in a replica, not in the synchronization staging namespace;
 * - its node has no merge rule, because a merge node's value is not the payload of any
 *   one record;
 * - the replica's database version is the version of this device's last confirmed
 *   published state;
 * - the node's current value record in that replica (its occurrence) is at or before
 *   the end that state publishes for the record's author;
 * - and the record's payload, lowered into a row as the device writes its own value,
 *   hashes to the blob's hash.
 *
 * The last condition is stricter than the spec's test: it checks, before dropping, the
 * fact recovery from the published Journal rests on, instead of trusting the test that
 * keeps it true. So every dropped value can be rebuilt from a record the confirmed
 * state names.
 */

const { createHash } = require('crypto');
const { deserializeNodeKey, journalTextToString } = require('../database');
const { decodeJournalOccurrenceText, looksLikeStub, makeJournalOccurrenceKeyOfCanonical, makeJournalRecordKey } = require('../journal_store');
const { isJournalError, journalAuthorToString, journalSequenceToString, parseJournalRecordId } = require('../journal');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/value_blob_rows').BlobNamingRow} BlobNamingRow */
/** @typedef {import('../../../skrynia').DeviceState} DeviceState */
/** @typedef {import('../journal').MergeOf} MergeOf */

/**
 * The record a node's current value comes from in one replica, as stored there.
 * @typedef {object} ValueRecord
 * @property {string} author
 * @property {bigint} sequence
 * @property {string} text - The record's stored text.
 */

/**
 * The record a replica names as the current value of the node `nodeKey`, or
 * `undefined` when it names none or its row is not stored or is dropped.
 * @param {RootDatabase} db
 * @param {'x' | 'y'} replica
 * @param {string} nodeKey - The node's canonical key text.
 * @returns {Promise<ValueRecord | undefined>}
 */
async function currentValueRecord(db, replica, nodeKey) {
    const journal = db.schemaStorageForReplica(replica).journal;
    const occurrenceText = await journal.get(makeJournalOccurrenceKeyOfCanonical(nodeKey));
    if (occurrenceText === undefined) return undefined;
    const occurrence = decodeJournalOccurrenceText(occurrenceText);
    if (isJournalError(occurrence) || occurrence.node !== nodeKey) return undefined;
    const id = parseJournalRecordId(occurrence.valueId);
    if (isJournalError(id)) return undefined;
    const recordKey = makeJournalRecordKey(id.author, id.sequence);
    if (isJournalError(recordKey)) return undefined;
    const text = await journal.get(recordKey);
    // A dropped record (absent, or a header stub) holds no payload to check.
    if (text === undefined || looksLikeStub(journalTextToString(text))) return undefined;
    return {
        author: journalAuthorToString(id.author),
        sequence: BigInt(journalSequenceToString(id.sequence)),
        text: journalTextToString(text),
    };
}

/**
 * The text a device writes as its `values` row for a record's payload, or `undefined`
 * when the record holds no payload.
 * @param {string} recordText
 * @returns {string | undefined}
 */
function loweredPayloadText(recordText) {
    /** @type {unknown} */
    let record;
    try {
        record = JSON.parse(recordText);
    } catch {
        return undefined;
    }
    if (record === null || typeof record !== 'object' || !('payload' in record)) return undefined;
    return JSON.stringify(record.payload);
}

/**
 * @param {string} text
 * @returns {string}
 */
function sha256OfText(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Why the row does not let its blob be dropped, or `undefined` when it does.
 * @param {RootDatabase} db
 * @param {BlobNamingRow} row
 * @param {DeviceState} published - This device's last confirmed published state.
 * @param {MergeOf} mergeOf
 * @returns {Promise<string | undefined>}
 */
async function rowRefusal(db, row, published, mergeOf) {
    if (row.namespace === 'sync_staging') return 'a row of the synchronization staging namespace names it';
    const replica = row.namespace;
    const version = await db.schemaStorageForReplica(replica).global.get('version');
    if (version !== published.databaseVersion) return `replica ${replica} is not at the published database version`;
    const nodeKey = (await db.loadIdentifierLookupForReplica(replica)).idToKey.get(row.identifier);
    if (nodeKey === undefined) return `replica ${replica} names no node for identifier ${row.identifier}`;
    if (mergeOf(deserializeNodeKey(nodeKey)) !== undefined) return `node ${String(nodeKey)} has a merge rule`;
    const record = await currentValueRecord(db, replica, String(nodeKey));
    if (record === undefined) return `replica ${replica} holds no current value record of ${String(nodeKey)}`;
    const coverage = published.authors[record.author];
    if (coverage === undefined || BigInt(coverage.end) < record.sequence) {
        return `the value record of ${String(nodeKey)} in replica ${replica} is not published yet`;
    }
    const lowered = loweredPayloadText(record.text);
    if (lowered === undefined || sha256OfText(lowered) !== row.stub.sha256) {
        return `the value record of ${String(nodeKey)} in replica ${replica} does not hold the blob's bytes`;
    }
    return undefined;
}

/**
 * Why the blob of hash `sha256` may not be dropped, or `undefined` when every row that
 * names it is synced. A blob no row names is refused too: it is garbage for the local
 * cleanup, not an item to drop.
 * @param {RootDatabase} db
 * @param {Array<BlobNamingRow>} rows - Every row naming the blob.
 * @param {DeviceState | undefined} published
 * @param {MergeOf} mergeOf
 * @returns {Promise<string | undefined>}
 */
async function blobDropRefusal(db, rows, published, mergeOf) {
    if (published === undefined) return 'this device has published nothing yet';
    if (rows.length === 0) return 'no row names it';
    for (const row of rows) {
        const refusal = await rowRefusal(db, row, published, mergeOf);
        if (refusal !== undefined) return refusal;
    }
    return undefined;
}

module.exports = {
    blobDropRefusal,
    currentValueRecord,
    loweredPayloadText,
    sha256OfText,
};
