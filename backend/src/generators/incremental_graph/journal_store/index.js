/**
 * The Journal store subfolder's encapsulation point.
 *
 * This module is the only import point of `journal_store`. It owns the local
 * persistence boundary of the Journal: making finalized records durable as the
 * one canonical current-format text, and reading them back through the
 * persisted-text read path so a caller can hand the result to the replay layer.
 *
 * The store keeps no ambient state of its own: it is constructed from the
 * repository's filesystem capabilities and the directory it owns, so a caller
 * cannot obtain a store which reaches the filesystem by any other route.
 */

const {
    KEYS_BESIDE_RECORDS,
    RECORD_KEYS,
    JOURNAL_STATE_KEY,
    appendJournalPublicationOps,
    appendRetainedStateOp,
    deserializeWriterState,
    makeInitialCommittedWriterState,
    makeJournalOccurrenceKey,
    makeJournalOccurrenceText,
    decodeJournalOccurrenceText,
    makeJournalRecordKey,
    readCommittedWriterState,
    readCurrentOccurrence,
    readRetainedJournal,
    serializeWriterState,
} = require("./journal_database");

const {
    JOURNAL_RETAINED_STATE_KEY,
    journalRetainsRecords,
    maintainedRetainedState,
    readRetainedReplayState,
} = require("./retained_state");

const {
    coordinateTextOf,
    forEachRetainedRecord,
    makeStreamingJournalSource,
    makeSyncJournalSource,
    readJournalSource,
    readRetainedLengths,
    recordRangeOf,
    retainedLengthTexts,
} = require("./sublevel_source");

const { readRetainedJournalSource, readRetainedRecord } = require("./retained_source");

const { decodeRecordCoordinate } = require("./record_coordinate_key");

const { makeJournalOccurrenceKeyOfCanonical } = require("./occurrence_index");
const { shardKeyText: retainedShardKeyText } = require("./retained_shard_codec");

const {
    keepRetainedState,
    peekRetainedState,
    persistedShardIntegrity,
    retainedStateScope,
    takeRetainedState,
} = require("./retained_registry");

const { retainedRecords } = require("./retained_records");
const { reconcileCommittedFrontier, reconcileRetainedWriterHead } = require("./writer_head");


module.exports = {
    KEYS_BESIDE_RECORDS,
    RECORD_KEYS,
    JOURNAL_RETAINED_STATE_KEY,
    JOURNAL_STATE_KEY,
    appendJournalPublicationOps,
    appendRetainedStateOp,
    coordinateTextOf,
    decodeRecordCoordinate,
    deserializeWriterState,
    forEachRetainedRecord,
    journalRetainsRecords,
    keepRetainedState,
    peekRetainedState,
    persistedShardIntegrity,
    retainedStateScope,
    maintainedRetainedState,
    makeInitialCommittedWriterState,
    makeJournalOccurrenceKey,
    makeJournalOccurrenceKeyOfCanonical,
    makeJournalOccurrenceText,
    decodeJournalOccurrenceText,
    makeJournalRecordKey,
    makeStreamingJournalSource,
    makeSyncJournalSource,
    readCommittedWriterState,
    readCurrentOccurrence,
    readJournalSource,
    readRetainedJournal,
    readRetainedJournalSource,
    retainedRecords,
    readRetainedLengths,
    readRetainedRecord,
    readRetainedReplayState,
    reconcileCommittedFrontier,
    reconcileRetainedWriterHead,
    recordRangeOf,
    retainedLengthTexts,
    retainedShardKeyText,
    serializeWriterState,
    takeRetainedState,
};
