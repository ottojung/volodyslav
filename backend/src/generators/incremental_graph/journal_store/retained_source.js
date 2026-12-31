/**
 * Reading a replica's whole retained Journal without holding it.
 *
 * Whole-history maintenance (migration and projection rebuild) reads every record a
 * replica retains, several times over. This module gives it a source which streams the
 * records from the replica's journal sublevel, and the read of one record by its
 * coordinate, so that it never needs the history as one collection.
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/emission').CommittedWriterState} CommittedWriterState */
/** @typedef {import('../journal/records').JournalRecord} JournalRecord */
/** @typedef {import('../journal/types').JournalAuthor} JournalAuthor */
/** @typedef {import('../journal/types').JournalSequence} JournalSequence */
/** @typedef {import('../journal/oracle/record_source').JournalSource} JournalSource */
/** @typedef {import('../database/root_database').JournalDatabase} JournalDatabase */
/** @typedef {import('./sublevel_source').JournalRanges} JournalRanges */

const { journalAuthorToString, journalSequenceToString, tryDecodeJournalRecord } = require('../journal');
const { rangesOfJournal, resolvedRecordText } = require('./dropped_rows');
const { currentJournalItemFetcher } = require('./journal_item_fetcher');
const { makeStreamingJournalSource, readRetainedLengths } = require('./sublevel_source');
const { reconcileCommittedFrontier, reconcileRetainedWriterHead } = require('./writer_head');

/**
 * The range reads of a replica's journal, for a caller which holds the replica's
 * `SchemaStorage` rather than its raw sublevel.
 *
 * @param {JournalDatabase} journalDatabase
 * @returns {JournalRanges}
 */
function journalRangesOf(journalDatabase) {
    return { iterator: (options) => journalDatabase.entries(options) };
}

/**
 * A streaming `JournalSource` over *every* record a replica's journal physically
 * holds, as whole-history maintenance (migration and projection rebuild) reads it.
 *
 * It differs from `readJournalSource` in what the committed-pair metadata decides.
 * There the committed frontier cuts the source, because an inactive snapshot may hold
 * records of an aborted staging. A maintained replica has no such records: what it
 * holds is what the cutover selects, so every physical record is delivered and checked,
 * and the metadata is only reconciled with the retained lengths.
 *
 * @param {JournalDatabase} journalDatabase
 * @param {CommittedWriterState} committed
 * @returns {Promise<JournalSource | JournalError>}
 */
async function readRetainedJournalSource(journalDatabase, committed) {
    const ranges = journalRangesOf(journalDatabase);
    const lengths = await readRetainedLengths(ranges);
    if (lengths instanceof Error) {
        return lengths;
    }
    const source = makeStreamingJournalSource(lengths, ranges);
    return reconcileRetainedWriterHead(source, committed) ??
        reconcileCommittedFrontier(source, committed) ??
        source;
}

/**
 * The one retained record at a coordinate, or `undefined` when none is retained there.
 * A dropped record is read from its range by the running maintenance pass
 * (`dropped_rows.js`).
 *
 * @param {JournalDatabase} journalDatabase
 * @param {JournalAuthor} author
 * @param {JournalSequence} sequence
 * @returns {Promise<JournalRecord | JournalError | undefined>}
 */
async function readRetainedRecord(journalDatabase, author, sequence) {
    const text = await resolvedRecordText(
        rangesOfJournal(journalDatabase), journalAuthorToString(author),
        BigInt(journalSequenceToString(sequence)), currentJournalItemFetcher()
    );
    return text === undefined ? undefined : tryDecodeJournalRecord(text);
}

module.exports = {
    readRetainedJournalSource,
    readRetainedRecord,
};
