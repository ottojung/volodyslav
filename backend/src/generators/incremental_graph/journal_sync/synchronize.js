/**
 * `project(Jfinal)` for one pairwise synchronization.
 *
 * `incremental-graph-journal-sync.md` §Purpose states the operation this module
 * performs, in the specification's own order:
 *
 * ```text
 * open one stable compatible JournalSnapshot
 * copy every missing foreign-writer suffix
 * validate newly admitted history/causal closure
 * normalize only required IncrementalGraph semantic transitions
 * project final Journal
 * ```
 *
 * The publication step is the persistence front's half: this module returns the
 * records to retain, the records it authored, the projection to lower and the
 * retained replay state which describes `Jfinal`, and it commits nothing. That
 * separation is what makes the algorithm testable against a supported graph plus
 * Journal pair without a database, and it is what lets the persistence front
 * publish `Jfinal`, `project(Jfinal)` and the derived state both of them imply in
 * one atomic write.
 *
 * Every cut this operation reads is read from the receiver's retained replay state
 * extended by the records synchronization admits or authors. That is not an
 * implementation convenience: `sync.md` §Phase 2 requires the `P1` state to be
 * "derived ... incrementally over the affected dependency closure using retained
 * projection/index state", and
 * `incremental-graph-journal-storage.md` §Change-bounded proof summary names
 * synchronization as one of the operations which must not fall back to scanning
 * unrelated retained history. Synchronization therefore refuses a receiver which
 * does not supply that state, exactly as reset refuses a missing one, and it refuses
 * a state which does not describe the receiver's own retained journal, because that
 * §Change-bounded proof summary reserves a stale summary for explicit
 * rebuild/maintenance rather than for consumption.
 *
 * Two boundaries follow from the state being the receiver's active derived state
 * rather than a local scratch value. The operation stages into a fork of the supplied
 * state and reaches the caller's state only when it succeeds, so a failure at any step
 * leaves the caller's state as it was found, which is what `sync.md` §Atomic
 * publication means by failure before cutover leaving the previous active supported
 * state selected. And a successful outcome carries the caller's own state object, now
 * describing `Jfinal`, so a caller which staged it and cut over with the records it
 * retains holds the state those records project to.
 *
 * Nothing here is a whole-journal materialisation. Import reads one missing
 * suffix at a time and admits a record at a time; the retained state is extended
 * record by record; the closure and stale-marker worklists are graph-sized sets,
 * which `sync.md` §Streamability permits for graph-sized work.
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/emission').CommittedWriterState} CommittedWriterState */
/** @typedef {import('../journal/records').JournalRecord} JournalRecord */
/** @typedef {import('../journal/types').AuthorityTime} AuthorityTime */
/** @typedef {import('../journal/types').JournalAuthor} JournalAuthor */
/** @typedef {import('../journal/oracle/heads').HeadSelection} HeadSelection */
/** @typedef {import('../journal/oracle/projection').Projection} Projection */
/** @typedef {import('../journal/oracle/record_source').JournalSource} JournalSource */
/** @typedef {import('../journal_retained').RetainedReplayState} RetainedReplayState */
/** @typedef {import('./authoring').SyncDeleteRequest} SyncDeleteRequest */
/** @typedef {import('./authoring').SyncInvalidateRequest} SyncInvalidateRequest */
/** @typedef {import('./authoring').SyncPublication} SyncPublication */
/** @typedef {import('./compatibility').SnapshotIdentity} SnapshotIdentity */
/** @typedef {import('./record_growth').RecordGrowth} RecordGrowth */

const {
    makeJournalProjectionError,
    makeJournalPublicationError,
} = require("../journal");
const { reconcileRetainedWriterHead } = require("../journal_store");
const {
    commitRetainedReplayState,
    forkRetainedReplayState,
    isRetainedReplayState,
    projectRetainedReplay,
    refuseStaleRetainedState,
    selectedHeadsOf,
    stageRetainedRecords,
} = require("../journal_retained");
const { assertCompatibleIdentity } = require("./compatibility");
const { finalizeSyncRecords, SyncPublicationClass } = require("./authoring");
const { planForeignSuffixImport } = require("./import_plan");
const { planDependencyClosureRemoval, planStalePropagation } = require("./normalize");
const { makeRecordGrowth } = require("./record_growth");

/**
 * The properties that this class carries are:
 * - `recordGrowth` is the receiver's retained journal growth of this operation as a
 *   streaming source: every imported record unchanged, re-read from the held
 *   source on demand, followed by the authored normalization records;
 * - `projection` is exactly `project(Jfinal)`, so its occurrences, freshness and
 *   validity edges are the graph state the receiver must commit;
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

/**
 * @typedef {object} SynchronizeRequest
 * @property {JournalSource} receiver - The receiver's retained journal.
 * @property {JournalSource} source - The one held compatible source snapshot's journal.
 * @property {JournalAuthor} localWriter - The receiver's own writer.
 * @property {CommittedWriterState} committed - The receiver's committed writer state.
 * @property {AuthorityTime} observedHighWater - The greatest authority time the receiver has observed.
 * @property {number} publicationInstant - Epoch milliseconds of this synchronization.
 * @property {(nodeKeyString: string) => ReadonlyArray<string>} currentInputKeysOfNode -
 *   The current schema's direct inputs per node.
 * @property {SnapshotIdentity} receiverIdentity - The receiver's active version and graph scheme.
 * @property {SnapshotIdentity} sourceIdentity - The held source snapshot's version and graph scheme.
 * @property {RetainedReplayState} retainedState - The activated replica's retained
 *   per-node replay state, which carries its counted proof summary and the
 *   resolution of its last projected cut. Synchronization refuses a missing state
 *   instead of deriving its cuts by scanning retained history, because
 *   `incremental-graph-journal-sync.md` §Phase 2 requires the `P1` state to be
 *   derived over the affected dependency closure from retained projection/index
 *   state and
 *   `incremental-graph-journal-storage.md` §Change-bounded proof summary forbids
 *   synchronization from falling back to scanning unrelated retained history. It
 *   also refuses a state which does not describe this `receiver`, which is the
 *   stale-summary case the same section reserves for explicit rebuild/maintenance.
 *   The state is read, not extended: a failed synchronization leaves it as it was
 *   found, and a successful one leaves it describing `Jfinal`.
 * @property {number} [changedNodeBound] - When given, the most nodes whose projection
 *   this synchronization may change. A synchronization which reaches more stops at the
 *   cut that crossed the bound and throws `ChangedNodeBoundExceededError`. The union of
 *   changed nodes then holds at most the bound plus that one cut's affected closure,
 *   which the cut materializes whether or not a bound is given.
 */

/**
 * The synchronization reached more changed nodes than its `changedNodeBound`. It
 * stopped without changing anything, and the caller is expected to fall back to a
 * publication which does not need the changed-node set.
 */
class ChangedNodeBoundExceededError extends Error {
    /** @param {number} bound */
    constructor(bound) {
        super('the synchronization changes more than ' + String(bound) + ' nodes');
        this.name = 'ChangedNodeBoundExceededError';
        this.bound = bound;
    }
}

/**
 * @param {unknown} object
 * @returns {object is ChangedNodeBoundExceededError}
 */
function isChangedNodeBoundExceededError(object) {
    return object instanceof ChangedNodeBoundExceededError;
}

/**
 * Perform one pairwise synchronization of a retained journal.
 *
 * @param {SynchronizeRequest} request
 * @returns {Promise<{outcome: SyncOutcome} | {error: JournalError}>}
 */
async function synchronizeRetainedJournal(request) {
    const {
        receiver,
        source,
        localWriter,
        committed,
        observedHighWater,
        publicationInstant,
        currentInputKeysOfNode,
        receiverIdentity,
        sourceIdentity,
        retainedState,
        changedNodeBound,
    } = request;

    if (!isRetainedReplayState(retainedState)) {
        return {
            error: makeJournalProjectionError(
                "synchronization requires the receiver's retained replay state and does not " +
                    "fall back to replaying retained history",
                ""
            ),
        };
    }

    // A state which does not describe the receiver's own retained journal is stale
    // derived state. `incremental-graph-journal-storage.md` §Change-bounded proof
    // summary requires a stale summary to be rebuilt or maintained rather than
    // consumed, so it is refused here: projecting it would report success over a
    // projection of a journal the receiver does not retain. The receiver's own local
    // writer is part of that correspondence and not only the per-writer lengths,
    // because `incremental-graph-journal-replay.md` §Host-local allocation watermark
    // derives the allocator watermark from the local writer's own writer-state
    // records alone, so a state built for another local writer admits exactly the same
    // lengths and still carries no watermark of this receiver's. The comparison costs
    // `W + 1` `writers()` calls and `W` `retainedLengthOf` calls for `W` writers, so
    // detecting it costs nothing §Phase 2 forbids.
    const stale = refuseStaleRetainedState(retainedState, receiver, localWriter);
    if (stale !== undefined) {
        return stale;
    }

    // A receiver whose committed writer head is ahead of what it retains has lost a
    // surviving suffix of its own writer history. `incremental-graph-journal-testing.md`
    // §Corruption tests requires that evidence to be rejected, and
    // `incremental-graph-journal-sync.md` §Receiver-local writer ahead in the source is
    // unsupported state gives the receiver no supported same-writer recovery, so this
    // fails closed before any suffix is imported or any record authored. The check is
    // one `retainedLengthOf` read and visits no record.
    const lost = reconcileRetainedWriterHead(receiver, committed);
    if (lost !== undefined) {
        return { error: lost };
    }

    // Every record this operation admits is staged into a fork, and the fork's
    // contents reach the caller's state only once the operation has succeeded, so a
    // failure at any later step leaves the caller's state exactly as it was found
    // (`incremental-graph-journal-sync.md` §Atomic publication).
    const staged = forkRetainedReplayState(retainedState);

    const incompatible = assertCompatibleIdentity(receiverIdentity, sourceIdentity);
    if (incompatible !== undefined) {
        return { error: incompatible };
    }

    const plan = await planForeignSuffixImport({
        receiver,
        source,
        localWriter,
        currentInputKeysOfNode,
    });
    if ("error" in plan) {
        return plan;
    }

    // The plan validated each suffix and holds no copy of it, so each imported
    // record is folded into the staged state as it is read and is never collected
    // into an array: the imported suffix is streamed, not materialised. The growth
    // the outcome publishes re-reads the same suffixes on demand.
    let importedCount = 0;
    for (const suffix of plan.suffixes) {
        const reader = suffix.reader();
        for (;;) {
            const record = await reader.nextRecord();
            if (record === undefined) {
                break;
            }
            stageRetainedRecords(staged, [record]);
            importedCount += 1;
        }
        const failure = reader.failure();
        if (failure !== undefined) {
            return { error: failure };
        }
    }

    // The raw maintenance view of `J0`. `project(J0)` is deliberately not taken: a
    // union of two valid replicas can have cross-authority winners which are not
    // dependency-closed, and Phase 1 is what repairs that. The head view is the
    // retained one with the imported records folded in, so no retained Value/Delete
    // record is visited again.
    /** @type {Map<string, HeadSelection>} */
    const rawHeads = selectedHeadsOf(staged);
    const closure = planDependencyClosureRemoval({
        selections: rawHeads,
        currentInputKeysOfNode,
    });

    /** @type {JournalRecord[]} */
    const authored = [];

    /**
     * Allocate one normalization range, stage it into the retained state and fold
     * it into the accumulated authored records, or report the failure.
     *
     * @param {CommittedWriterState} from
     * @param {ReadonlyArray<SyncDeleteRequest>} deletes
     * @param {ReadonlyArray<SyncInvalidateRequest>} invalidations
     * @returns {{writerState: CommittedWriterState} | {error: JournalError}}
     */
    const allocateInto = (from, deletes, invalidations) => {
        const allocated = finalizeSyncRecords({
            committed: from,
            observedFrontier: plan.frontier,
            observedHighWater,
            publicationInstant,
            deletes,
            invalidations,
        });
        if ("error" in allocated) {
            return allocated;
        }
        stageRetainedRecords(staged, allocated.records);
        authored.push(...allocated.records);
        return { writerState: allocated.writerState };
    };

    /**
     * The cut synchronization has reached, read as a delta over the affected
     * closure.
     * @returns {Projection | {error: JournalError}}
     */
    /** @type {Set<string>} */
    const changedNodes = new Set();
    const cut = () => {
        const projected = projectRetainedReplay(staged);
        for (const node of staged.lastAffected) changedNodes.add(node);
        if (changedNodeBound !== undefined && changedNodes.size > changedNodeBound) {
            throw new ChangedNodeBoundExceededError(changedNodeBound);
        }
        return projected;
    };

    // Phase 1 is allocated first, because its records are what makes the union
    // projectable: a raw union whose selected heads are not dependency-closed has
    // no projection at all.
    const phaseOne = allocateInto(committed, closure.requests, []);
    if ("error" in phaseOne) {
        return phaseOne;
    }
    /** @type {CommittedWriterState} */
    let state = phaseOne.writerState;
    const projectedOnce = cut();
    if ("error" in projectedOnce) {
        return projectedOnce;
    }
    /** @type {Projection} */
    let afterPhaseOne = projectedOnce;

    // Phase 2 marks the occurrences which are self-proof-ready and yet stale
    // because a direct input is stale. Such a marker is what makes that staleness
    // durable, so marking one also makes every dependent of the marked node stale,
    // and `sync.md` §Phase 2 requires the rule through the affected dependency
    // closure. The current schema is acyclic, so each round marks at least the
    // deepest remaining occurrence and the walk ends within one round per present
    // occurrence. Each round allocates its own contiguous own-writer range, and the
    // ranges together are one contiguous run from the committed head.
    const presentNodes = afterPhaseOne.occurrences.length;
    for (let round = 0; round < presentNodes + 1; round += 1) {
        const due = planStalePropagation(afterPhaseOne);
        if (due.requests.length === 0) {
            break;
        }
        const marked = allocateInto(state, [], due.requests);
        if ("error" in marked) {
            return marked;
        }
        state = marked.writerState;
        const next = cut();
        if ("error" in next) {
            return next;
        }
        afterPhaseOne = next;
    }
    if (planStalePropagation(afterPhaseOne).requests.length > 0) {
        return {
            error: makeJournalPublicationError(
                "stale propagation over the affected dependency closure did not reach a fixed point"
            ),
        };
    }

    if (afterPhaseOne.unmarkedPropagatedStaleness.size > 0) {
        return {
            error: makeJournalPublicationError(
                "the final projection leaves " +
                    afterPhaseOne.unmarkedPropagatedStaleness.size +
                    " self-proof-ready occurrence(s) stale without a persistent marker"
            ),
        };
    }

    const recordGrowth = makeRecordGrowth(plan.suffixes, authored);
    commitRetainedReplayState(retainedState, staged);
    return {
        outcome: new SyncOutcomeClass(
            recordGrowth,
            new SyncPublicationClass(authored, state),
            afterPhaseOne,
            importedCount > 0 || authored.length > 0,
            retainedState,
            changedNodes
        ),
    };
}

module.exports = {
    ChangedNodeBoundExceededError,
    SyncOutcomeClass,
    isChangedNodeBoundExceededError,
    isSyncOutcome,
    synchronizeRetainedJournal,
};