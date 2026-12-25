/**
 * Reading the retained records one at a time.
 */

const { makeJournalSourceReadError, tryDecodeJournalRecord } = require("../journal");
const { journalKeyToString, journalTextToString } = require("../database");

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/records').JournalRecord} JournalRecord */
/** @typedef {import('../database/root_database').JournalDatabase} JournalDatabase */

const RECORD_KEY_PREFIX = "record|";

/**
 * The retained records in key order, read as they are asked for, so that a reader can
 * stop early. A record which cannot be read is yielded as its error.
 *
 * @param {JournalDatabase} journalDatabase
 * @returns {AsyncGenerator<JournalRecord | JournalError>}
 */
async function* retainedRecords(journalDatabase) {
    for await (const journalKey of journalDatabase.keys()) {
        const key = journalKeyToString(journalKey);
        if (!key.startsWith(RECORD_KEY_PREFIX)) {
            continue;
        }
        const text = await journalDatabase.get(journalKey);
        yield text === undefined
            ? makeJournalSourceReadError("the journal sublevel key " + key + " has no stored record")
            : tryDecodeJournalRecord(journalTextToString(text));
    }
}

module.exports = {
    retainedRecords,
};
