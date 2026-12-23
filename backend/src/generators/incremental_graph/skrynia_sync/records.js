/**
 * Reading every record a pinned state names, for restore and reset.
 *
 * Both read a held snapshot whole, as the Git transport's checkout does, and project it.
 */

const { makeJournalAuthor, makeJournalSequence, isJournalError, tryDecodeJournalRecord } = require('../journal');
const { isJournalText, journalKeyToString, journalTextToString } = require('../database');
const { makeJournalRecordKey } = require('../journal_store');
const { StoreIntegrityError } = require('./errors');

/** @typedef {import('../../../skrynia').DeviceState} DeviceState */
/** @typedef {ReturnType<import('./peer_reader').makePeerReader>} PeerReader */

/**
 * The journal key text of record `author:sequence`.
 * @param {import('../journal').JournalAuthor} author
 * @param {bigint} sequence
 * @returns {string}
 */
function keyOf(author, sequence) {
    const s = makeJournalSequence(sequence.toString());
    if (isJournalError(s)) throw s;
    const key = makeJournalRecordKey(author, s);
    if (isJournalError(key)) throw key;
    return journalKeyToString(key);
}

/**
 * Every record a pinned state names, per writer, in order.
 * @param {PeerReader} reader
 * @param {DeviceState} state
 */
async function readAllRecords(reader, state) {
    /** @type {Array<[import('../journal').JournalAuthor, Array<import('../journal').JournalRecord>]>} */
    const streams = [];
    for (const author of Object.keys(state.authors).sort()) {
        const coverage = state.authors[author];
        if (coverage === undefined) continue;
        const writer = makeJournalAuthor(author);
        if (isJournalError(writer)) throw writer;
        /** @type {Array<import('../journal').JournalRecord>} */
        const records = [];
        for (let sequence = BigInt(1); sequence <= BigInt(coverage.end); sequence += BigInt(1)) {
            const [value] = await reader.held.readValues([{ sublevel: 'journal', key: keyOf(writer, sequence) }]);
            if (!isJournalText(value)) throw new StoreIntegrityError('restore source lacks record ' + author + ':' + sequence.toString());
            const record = tryDecodeJournalRecord(journalTextToString(value));
            if (record instanceof Error) throw record;
            records.push(record);
        }
        streams.push([writer, records]);
    }
    return streams;
}

module.exports = {
    readAllRecords,
};
