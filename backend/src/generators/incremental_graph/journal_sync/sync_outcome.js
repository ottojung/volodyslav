/**
 * The outcome of one pairwise synchronization (`synchronize.js`): what the
 * persistence front publishes at cutover.
 */

/** @typedef {import('../journal/oracle/projection').Projection} Projection */
/** @typedef {import('../journal_retained').RetainedReplayState} RetainedReplayState */
/** @typedef {import('./authoring').SyncPublication} SyncPublication */
/** @typedef {import('./record_growth').RecordGrowth} RecordGrowth */

/**
 * The properties that this class carries are:
 * - `recordGrowth` is the receiver's retained journal growth of this operation as a
 *   streaming source: every imported record unchanged, re-read from the held
 *   source on demand, followed by the authored normalization records;
 * - `projection` is exactly `project(Jfinal)`, so its occurrences, freshness and
 *   validity edges are the graph state the receiver must commit; a synchronization
 *   asked for the changed nodes' payloads only (`SynchronizeRequest.payloads`) can
 *   read the payload of a present node of `changedNodes` and no other;
 * - `stateAdvancing` is true exactly when this operation imported a record the
 *   receiver did not already retain, or authored a normalization record; and
 * - `retainedState` is the retained replay state of `Jfinal`, which the
 *   persistence front stages with the records and cuts over with them, because
 *   `incremental-graph-journal-storage.md` §Change-bounded proof summary requires
 *   imported and sync-authored records to update a staged summary before cutover
 *   and §Derived indexes requires the same of a maintained candidate index.
 *
 * The proof of those properties is guaranteed by:
 * - `synchronizeRetainedJournal(...)`: it folds each imported record into the
 *   staged state as it reads it, stages only what `finalizeSyncRecords` allocated,
 *   takes `projection` from the retained state extended by exactly those records,
 *   builds `recordGrowth` from the import plan's re-readable suffixes and the
 *   authored records, and takes `stateAdvancing` from the imported count and the
 *   authored count directly, which is the predicate of `sync.md` §Host-count
 *   bounded settling schedule. `retainedState` is the caller's own state, into
 *   which the operation's fork has been committed, so it describes exactly
 *   `Jfinal`.
 *
 * @param {RecordGrowth} recordGrowth
 * @param {SyncPublication} publication
 * @param {Projection} projection
 * @param {boolean} stateAdvancing
 * @param {RetainedReplayState} retainedState
 */
class SyncOutcomeClass {
    /**
     * @param {RecordGrowth} recordGrowth
     * @param {SyncPublication} publication
     * @param {Projection} projection
     * @param {boolean} stateAdvancing
     * @param {RetainedReplayState} retainedState
     * @param {ReadonlySet<string>} [changedNodes] - Every node whose projection this
     *   synchronization may have changed: the union of the affected closures each
     *   projection cut resolved. A node outside it keeps its occurrence, freshness and
     *   certificate, so a publication may leave its rows as they are.
     */
    constructor(recordGrowth, publication, projection, stateAdvancing, retainedState, changedNodes = new Set()) {
        this.recordGrowth = recordGrowth;
        this.publication = publication;
        this.projection = projection;
        this.stateAdvancing = stateAdvancing;
        this.retainedState = retainedState;
        this.changedNodes = changedNodes;
    }
}

/** @typedef {SyncOutcomeClass} SyncOutcome */

/**
 * @param {unknown} value
 * @returns {value is SyncOutcome}
 */
function isSyncOutcome(value) {
    return value instanceof SyncOutcomeClass;
}

module.exports = {
    SyncOutcomeClass,
    isSyncOutcome,
};
