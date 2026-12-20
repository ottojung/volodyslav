/**
 * The ordinary publication's retained replay summary is cached per replica
 * and committed writer cut, in the process-wide registry a synchronization shares
 * (`journal_store/retained_registry.js`). Failed publications abandon the cache before
 * mutating any state; only successful atomic batches may install a new cut.
 */
const {
    appendJournalPublicationOps,
    keepRetainedState,
    maintainedRetainedState,
    serializeWriterState,
    takeRetainedState,
} = require("./journal_store");

/** @typedef {import('./journal_retained').RetainedReplayState} RetainedReplayState */
/** @typedef {import('./journal_retained').CurrentInputKeysOfNode} CurrentInputKeysOfNode */
/** @typedef {import('./journal').CommittedWriterState} CommittedWriterState */
/** @typedef {import('./journal').FinalizedPublication} FinalizedPublication */
/** @typedef {import('./database/root_database').JournalDatabase} JournalDatabase */

/** @param {string} fingerprint @param {CurrentInputKeysOfNode} currentInputKeysOfNode */
function makeRetainedPublicationCache(fingerprint, currentInputKeysOfNode) {
    return {
        /**
         * @param {JournalDatabase} journal
         * @param {Array<*>} operations
         * @param {FinalizedPublication} publication
         * @param {CommittedWriterState} previous
         * @param {string} activeReplica
         */
        async stage(journal, operations, publication, previous, activeReplica) {
            const oldStamp = JSON.stringify(serializeWriterState(previous));
            // Taking the copy removes it, so a publication which fails after this point
            // leaves no copy that has run ahead of the disk (`retained_registry.js`).
            const cached = takeRetainedState(fingerprint, activeReplica, oldStamp);
            if (cached !== undefined) {
                cached.currentInputKeysOfNode = currentInputKeysOfNode;
            }
            const next = await maintainedRetainedState(
                journal, fingerprint, currentInputKeysOfNode, publication.records, cached
            );
            const failure = await appendJournalPublicationOps(
                journal, operations, publication, next
            );
            if (failure !== undefined) throw failure;
            return {
                retained: next,
                committedText: JSON.stringify(serializeWriterState(publication.writerState)),
            };
        },
        /**
         * @param {{retained: RetainedReplayState, committedText: string} | undefined} result
         * @param {string} activeReplica
         */
        published(result, activeReplica) {
            if (result === undefined) return;
            keepRetainedState(fingerprint, activeReplica, result.committedText, result.retained);
        },
    };
}

module.exports = { makeRetainedPublicationCache };
