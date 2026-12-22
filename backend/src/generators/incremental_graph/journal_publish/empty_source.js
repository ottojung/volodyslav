/**
 * A synchronization source that retains no Journal record.
 *
 * Such a source is one of three things. A fresh installation that has authored nothing
 * yet holds no graph row and a committed writer state naming no record: its projection
 * is the empty graph, so synchronizing from it changes nothing. A source whose committed
 * writer state names records it does not hold is a damaged Journal snapshot. A source
 * holding graph rows without records is a pre-Journal checkpoint.
 */

const {
    ZERO_JOURNAL_SEQUENCE,
    compareJournalSequence,
    isJournalError,
    makeJournalSourceReadError,
} = require('../journal');
const { readCommittedWriterState } = require('../journal_store');

/** @typedef {import('../database/root_database').SchemaStorage} SchemaStorage */

/**
 * @param {SchemaStorage} storage
 * @returns {Promise<boolean>}
 */
async function holdsGraphRows(storage) {
    for (const sublevel of [storage.values, storage.freshness, storage.timestamps, storage.valid]) {
        for await (const _key of sublevel.keys()) {
            return true;
        }
    }
    return false;
}

/**
 * For a source that retains no Journal record: true when it is a fresh installation,
 * false when it holds graph rows (a pre-Journal checkpoint, for the caller to report).
 * Throws when its committed writer state names records it does not hold.
 *
 * @param {SchemaStorage} sourceStorage
 * @param {string} sourceFingerprint
 * @returns {Promise<boolean>}
 */
async function isFreshEmptySource(sourceStorage, sourceFingerprint) {
    if (await holdsGraphRows(sourceStorage)) {
        return false;
    }
    const state = await readCommittedWriterState(sourceStorage.journal, sourceFingerprint);
    if (isJournalError(state)) {
        throw state;
    }
    const namesRecords = [...state.committedFrontier].some(
        ([, sequence]) => compareJournalSequence(sequence, ZERO_JOURNAL_SEQUENCE) > 0
    );
    if (namesRecords) {
        throw makeJournalSourceReadError('the source snapshot names committed Journal records it does not hold');
    }
    return true;
}

module.exports = {
    isFreshEmptySource,
};
