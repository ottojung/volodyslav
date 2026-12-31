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

const { decodeRecordCoordinate, encodeRecordCoordinate } = require("./record_coordinate_key");

const { makeJournalOccurrenceKeyOfCanonical } = require("./occurrence_index");
const {
    NODE_PREFIX: RETAINED_SHARD_KEY_PREFIX, shardHeadOfText: retainedShardHead, shardKeyText: retainedShardKeyText,
} = require("./retained_shard_codec");

const {
    keepRetainedState,
    peekRetainedState,
    persistedShardIntegrity,
    retainedStateScope,
    takeRetainedState,
} = require("./retained_registry");

const { retainedRecords } = require("./retained_records");
const {
    RANGE_STUB_KEY_PREFIX, headerStubOf, isHeaderStub, isRangeStub, journalStubText, looksLikeStub,
    packJournalRows, packJournalRowsChecked, parseJournalStub, parseRangeStubKey, rangeStubKey, rangeStubOf, unpackJournalRows,
} = require("./journal_stub");
const {
    coveringRange, fetchRangeRows, isDroppedRangeError, overlapsDroppedRange, rangesOfJournal, recordKeyText, recordRowAt,
    resolvedRecordRows, resolvedRecordText, rowsOfPacked, sequenceOfRecordKey, storedRanges,
} = require("./dropped_rows");
const { currentJournalBugReport, currentJournalItemFetcher, withJournalItemFetcher } = require("./journal_item_fetcher");
const { reconcileCommittedFrontier, reconcileRetainedWriterHead } = require("./writer_head");


/** @typedef {import('./journal_item_fetcher').JournalItemFetcher} JournalItemFetcher */
/** @typedef {import('./journal_item_fetcher').JournalBugReport} JournalBugReport */
/** @typedef {import('./journal_item_fetcher').JournalItemRange} JournalItemRange */
/** @typedef {import('./journal_stub').RangeStub} RangeStub */
/** @typedef {import('./journal_stub').HeaderStub} HeaderStub */
/** @typedef {import('./journal_stub').PackedRow} PackedRow */
/** @typedef {import('./dropped_rows').StoredRange} StoredRange */

module.exports = {
    RANGE_STUB_KEY_PREFIX,
    coveringRange,
    currentJournalBugReport,
    currentJournalItemFetcher,
    fetchRangeRows,
    headerStubOf,
    isDroppedRangeError,
    isHeaderStub,
    isRangeStub,
    journalStubText,
    looksLikeStub,
    overlapsDroppedRange,
    packJournalRows,
    packJournalRowsChecked,
    parseJournalStub,
    parseRangeStubKey,
    rangeStubKey,
    rangeStubOf,
    rangesOfJournal,
    recordKeyText,
    recordRowAt,
    resolvedRecordRows,
    resolvedRecordText,
    rowsOfPacked,
    sequenceOfRecordKey,
    storedRanges,
    unpackJournalRows,
    withJournalItemFetcher,
    KEYS_BESIDE_RECORDS,
    RECORD_KEYS,
    JOURNAL_RETAINED_STATE_KEY,
    JOURNAL_STATE_KEY,
    appendJournalPublicationOps,
    appendRetainedStateOp,
    coordinateTextOf,
    decodeRecordCoordinate,
    encodeRecordCoordinate,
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
    readRetainedJournalSource,
    retainedRecords,
    readRetainedLengths,
    readRetainedRecord,
    readRetainedReplayState,
    reconcileCommittedFrontier,
    reconcileRetainedWriterHead,
    recordRangeOf,
    retainedLengthTexts,
    RETAINED_SHARD_KEY_PREFIX,
    retainedShardHead,
    retainedShardKeyText,
    serializeWriterState,
    takeRetainedState,
};
