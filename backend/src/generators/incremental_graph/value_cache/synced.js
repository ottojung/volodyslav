/**
 * When a large value counts as synced, so that losing its cache object loses nothing
 * (`docs/specs/skrynia-local-storage-limit.md`, "What may be dropped").
 *
 * A blob may be dropped only when every row that names it qualifies:
 * - the row is in a replica, not in the synchronization staging namespace;
 * - its node has no merge rule, because a merge node's value is not the payload of any
 *   one record, and it is not a value an entry save declares it reads, because saving
 *   an entry must work offline (`keptLocalOf`);
 * - the replica's database version is the version of this device's last confirmed
 *   published state;
 * - the node's current value record in that replica (its occurrence) is at or before
 *   the end that state publishes for the record's author;
 * - and the record's payload, lowered into a row as the device writes its own value,
 *   hashes to the blob's hash. When the record's own row is dropped, inside a range,
 *   its header stub and the blob's bytes show the same (`dropped_record.js`).
 *
 * The last condition is stricter than the spec's test: it checks, before dropping, the
 * fact recovery from the published Journal rests on, instead of trusting the test that
 * keeps it true. So every dropped value can be rebuilt from a record the confirmed
 * state names.
 */

const { createHash } = require('crypto');
const { deserializeNodeKey, journalTextToString, serializeNodeKey, stringToNodeName } = require('../database');
const { decodeJournalOccurrenceText, looksLikeStub, makeJournalOccurrenceKeyOfCanonical, makeJournalRecordKey } = require('../journal_store');
const { isJournalError, journalAuthorToString, journalSequenceToString, parseJournalRecordId } = require('../journal');
const { droppedRecordRefusal } = require('./dropped_record');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/root_database').JournalDatabase} JournalDatabase */
/** @typedef {import('../database/value_blob_rows').BlobNamingRow} BlobNamingRow */
/** @typedef {import('../../../skrynia').DeviceState} DeviceState */
/** @typedef {import('../journal').MergeOf} MergeOf */
/** @typedef {import('../database/node_key').NodeKey} NodeKey */
/** @typedef {import('../types').ConstValue} ConstValue */

/**
 * Why the value of a node stays on this device whatever the limit, or `undefined` when
 * it may be dropped once synced.
 * @typedef {(nodeKey: NodeKey) => string | undefined} KeptLocal
 */

/**
 * A node a save reads, named by its head and arguments.
 * @typedef {{ head: string, args: Array<ConstValue> }} DeclaredRead
 */

/**
 * The values that stay on this device: those of nodes with a merge rule, and those an
 * entry save declares it reads (`entry.js`, `ENTRY_SAVE_READS`). Neither is named here,
 * so a new merge node or a new read of the save is kept by its own declaration.
 * @param {MergeOf} mergeOf
 * @param {ReadonlyArray<DeclaredRead>} entrySaveReads
 * @returns {KeptLocal}
 */
function keptLocalOf(mergeOf, entrySaveReads) {
    const read = new Set(entrySaveReads.map((key) => String(serializeNodeKey({ head: stringToNodeName(key.head), args: key.args }))));
    return (nodeKey) => {
        if (mergeOf(nodeKey) !== undefined) return 'it has a merge rule';
        if (read.has(String(serializeNodeKey(nodeKey)))) return 'an entry save reads it';
        return undefined;
    };
}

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
 * The coordinates and id of the record a replica's Journal names as the current value
 * of the node `nodeKey`, whether its row is stored or dropped, or `undefined` when it
 * names none.
 * @param {JournalDatabase} journal
 * @param {string} nodeKey - The node's canonical key text.
 * @returns {Promise<{ author: string, sequence: bigint, valueId: string } | undefined>}
 */
async function currentValueRecordId(journal, nodeKey) {
    const occurrenceText = await journal.get(makeJournalOccurrenceKeyOfCanonical(nodeKey));
    if (occurrenceText === undefined) return undefined;
    const occurrence = decodeJournalOccurrenceText(occurrenceText);
    if (isJournalError(occurrence) || occurrence.node !== nodeKey) return undefined;
    const id = parseJournalRecordId(occurrence.valueId);
    if (isJournalError(id)) return undefined;
    return {
        author: journalAuthorToString(id.author),
        sequence: BigInt(journalSequenceToString(id.sequence)),
        valueId: occurrence.valueId,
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
 * A replica's identifier map, from identifier to node key.
 * @typedef {(replica: 'x' | 'y') => Promise<Map<string, import('../database/types').NodeKeyString>>} IdentifierMaps
 */

/**
 * Why the row does not let its blob be dropped, or `undefined` when it does. A value
 * whose current value record is dropped, inside a range, is checked against that
 * record's header stub (`dropped_record.js`).
 * @param {RootDatabase} db
 * @param {BlobNamingRow} row
 * @param {DeviceState} published - This device's last confirmed published state.
 * @param {KeptLocal} keptLocal
 * @param {IdentifierMaps} identifierMaps
 * @param {() => Promise<string | undefined>} blobText - The blob's stored text.
 * @returns {Promise<string | undefined>}
 */
async function rowRefusal(db, row, published, keptLocal, identifierMaps, blobText) {
    if (row.namespace === 'sync_staging') return 'a row of the synchronization staging namespace names it';
    const replica = row.namespace;
    const version = await db.schemaStorageForReplica(replica).global.get('version');
    if (version !== published.databaseVersion) return `replica ${replica} is not at the published database version`;
    const nodeKey = (await identifierMaps(replica)).get(row.identifier);
    if (nodeKey === undefined) return `replica ${replica} names no node for identifier ${row.identifier}`;
    const kept = keptLocal(deserializeNodeKey(nodeKey));
    if (kept !== undefined) return `node ${String(nodeKey)} stays on this device: ${kept}`;
    const journal = db.schemaStorageForReplica(replica).journal;
    const id = await currentValueRecordId(journal, String(nodeKey));
    if (id === undefined) return `replica ${replica} holds no current value record of ${String(nodeKey)}`;
    const coverage = published.authors[id.author];
    if (coverage === undefined || BigInt(coverage.end) < id.sequence) {
        return `the value record of ${String(nodeKey)} in replica ${replica} is not published yet`;
    }
    const record = await currentValueRecord(db, replica, String(nodeKey));
    if (record === undefined) {
        const refusal = await droppedRecordRefusal(journal, id, row.stub.sha256, blobText, loweredPayloadText);
        return refusal === undefined ? undefined : `the value of ${String(nodeKey)} in replica ${replica}: ${refusal}`;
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
 * @param {KeptLocal} keptLocal
 * @param {IdentifierMaps} [identifierMaps] - By default each is loaded from the database.
 * @param {() => Promise<string | undefined>} [blobText] - The blob's stored text, read
 *   only for a value whose record is dropped; by default none, which keeps such a value.
 * @returns {Promise<string | undefined>}
 */
async function blobDropRefusal(
    db, rows, published, keptLocal,
    identifierMaps = async (replica) => (await db.loadIdentifierLookupForReplica(replica)).idToKey,
    blobText = async () => undefined
) {
    if (published === undefined) return 'this device has published nothing yet';
    if (rows.length === 0) return 'no row names it';
    for (const row of rows) {
        const refusal = await rowRefusal(db, row, published, keptLocal, identifierMaps, blobText);
        if (refusal !== undefined) return refusal;
    }
    return undefined;
}

module.exports = {
    blobDropRefusal,
    keptLocalOf,
    currentValueRecord,
    currentValueRecordId,
    loweredPayloadText,
    sha256OfText,
};
