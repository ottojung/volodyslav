/**
 * Old Journal rows of a browser database moved to its cache folder on vau.place and
 * brought back (`docs/specs/skrynia-local-storage-limit.md`): dropping a run of one
 * writer's rows that this device's published sealed segments cover, and fetching it
 * back. Readers of local Journal rows read a dropped run through `journal_store`'s
 * dropped-row reader instead. Nothing here runs by itself: the drop pass that decides
 * what to drop and when is its caller.
 */

const { dropJournalRange } = require('./drop');
const { journalDropCandidates } = require('./candidates');
const { fetchJournalRange, isJournalRestoreError } = require('./restore');
const { unsentJournalBytes } = require('./unsent');

/** @typedef {import('./drop').JournalDropOutcome} JournalDropOutcome */
/** @typedef {import('./drop').JournalCacheCapabilities} JournalCacheCapabilities */
/** @typedef {import('./candidates').JournalDropCandidate} JournalDropCandidate */

module.exports = {
    dropJournalRange,
    fetchJournalRange,
    isJournalRestoreError,
    journalDropCandidates,
    unsentJournalBytes,
};
