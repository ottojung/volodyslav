/**
 * When a value whose current value record is dropped may be dropped too
 * (`docs/specs/skrynia-local-storage-limit.md`, "What may be dropped").
 *
 * A drop pass drops old Journal ranges as well as values, so a value's record is often
 * dropped first: its row is then a header stub inside a dropped range. The value is as
 * recoverable as one whose record is stored: recovery reads the range back, from the
 * cache folder or from this device's published segments, and lowers the record's
 * payload (`recovery.js`). What must be shown before dropping is the same fact the
 * stored case checks, that the record's payload lowers to the blob's bytes. Here it is
 * shown without the range: the header stub keeps the record without its payload and the
 * hash of the record's stored text, so the record is rebuilt from the header and the
 * blob's own bytes, and must hash to the stub's hash, which the drop of the range
 * checked against the stored text. The range's own stub hash names the bytes in the
 * cache folder, so the record recovery finds there is that record.
 *
 * A dropped record with no header stub, or a header stub no range covers, keeps the
 * value local: nothing local shows what the record holds.
 */

const { createHash } = require('crypto');
const { rangesOfJournal, recordRowAt } = require('../journal_store');
const {
    encodeJournalRecord, isJournalError, isValueEvent, journalRecordIdToString, makeValueEvent, tryDecodeJournalRecord,
} = require('../journal');

/** @typedef {import('../database/root_database').JournalDatabase} JournalDatabase */

/**
 * @param {string} text
 * @returns {string}
 */
function sha256OfText(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function parsedOrUndefined(text) {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

/**
 * The record a header stub stands for, with `payload` put back, as stored text, or
 * `undefined` when the header is not a value record's header of that id.
 * @param {string} header - The record without its payload, as the stub keeps it.
 * @param {string} valueId - The record's id, as the occurrence names it.
 * @param {unknown} payload
 * @returns {string | undefined}
 */
function rebuiltRecordText(header, valueId, payload) {
    const record = tryDecodeJournalRecord(header);
    if (isJournalError(record) || !isValueEvent(record) || record.payload !== null) return undefined;
    if (journalRecordIdToString(record.id) !== valueId) return undefined;
    const fields = { id: record.id, context: record.context, authorityTime: record.authorityTime, node: record.node };
    const full = makeValueEvent(fields, record.nodeIdentifier, payload, record.createdAt, record.modifiedAt, record.reason);
    return isJournalError(full) ? undefined : encodeJournalRecord(full);
}

/**
 * Why a value whose current value record is not stored may not be dropped, or
 * `undefined` when its record's header stub and the blob's bytes show that recovery
 * rebuilds exactly this blob.
 * @param {JournalDatabase} journal - The replica's Journal.
 * @param {{ author: string, sequence: bigint, valueId: string }} id - The current value record.
 * @param {string} blobSha256
 * @param {() => Promise<string | undefined>} blobText - The blob's stored text, read only when needed.
 * @param {(recordText: string) => string | undefined} lowered - How a record's payload is written as a row.
 * @returns {Promise<string | undefined>}
 */
async function droppedRecordRefusal(journal, id, blobSha256, blobText, lowered) {
    const row = await recordRowAt(rangesOfJournal(journal), id.author, id.sequence);
    if (row.status === 'absent' || row.status === 'record') return 'it holds no current value record';
    if (row.range === undefined) return 'its value record is dropped, and no range covers it';
    if (row.status === 'dropped') return 'its value record is dropped with no header stub to check it against';
    const text = await blobText();
    if (text === undefined || sha256OfText(text) !== blobSha256) return 'its bytes are not stored locally';
    const payload = parsedOrUndefined(text);
    const record = payload === undefined ? undefined : rebuiltRecordText(row.stub.header, id.valueId, payload);
    if (record === undefined || sha256OfText(record) !== row.stub.sha256) {
        return 'its dropped value record does not hold the blob\'s bytes';
    }
    const rowText = lowered(record);
    if (rowText === undefined || sha256OfText(rowText) !== blobSha256) {
        return 'its dropped value record does not hold the blob\'s bytes';
    }
    return undefined;
}

module.exports = {
    droppedRecordRefusal,
};
