/**
 * Reset-authored Journal records.
 *
 * `incremental-graph-journal-reset.md` §First retain the observed history makes
 * reset-authored records causally later than the complete observed `J0` frontier,
 * and the receiver's own writer identity makes every one of them the receiver's
 * own. `finalizeEmission`
 * in `../journal/emission` allocates that shape for an ordinary graph transition,
 * but an ordinary transition writes `DeleteEvent(reason="operation")` and
 * `InvalidateEvent(reason="propagated")`, and reset's records carry `reason="reset"`.
 * This module therefore allocates the same coordinates by the same rules for the
 * reset record kinds only: the ordinary reasons are not reachable from here, and
 * there is no way to ask for them.
 *
 * The five request kinds are the five records reset authors, in the order the
 * specification gives them: Pass 1 occurrences and target absences, Pass 2 proof
 * barriers and target certificates, Pass 3 freshness markers. The caller decides
 * the order by the order of the requests it passes, because the barrier-before-
 * certificate ordering is a reset rule rather than an allocation rule.
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/emission').CommittedWriterState} CommittedWriterState */
/** @typedef {import('../journal/basis').ValidationBasis} ValidationBasis */
/** @typedef {import('../journal/records').JournalRecord} JournalRecord */
/** @typedef {import('../journal/records').ResolvedEventFields} ResolvedEventFields */
/** @typedef {import('../journal/types').AuthorityTime} AuthorityTime */
/** @typedef {import('../journal/types').JournalFrontier} JournalFrontier */
/** @typedef {import('../journal/types').JournalRecordId} JournalRecordId */
/** @typedef {import('../journal/types').JournalSequence} JournalSequence */
/** @typedef {import('../database/node_key').NodeKey} NodeKey */

const {
    allocateAuthority,
    compareAuthorityTime,
    compareJournalSequence,
    contextOf,
    frontierJoin,
    isJournalError,
    journalSequenceAtFrontier,
    makeDeleteEvent,
    makeInvalidateEvent,
    makeJournalFrontier,
    makeJournalPublicationError,
    makeJournalRecordId,
    makeMergeEvent,
    makeProofScope,
    makeValidateEvent,
    makeValueEvent,
    makeValueScope,
    predecessorJournalSequence,
    requireSuccessorJournalSequence,
} = require("../journal");

/**
 * A reset target occurrence: `PS` does not already have the requested immutable
 * occurrence state selected, so reset authors it.
 *
 * @typedef {object} ResetValueRequest
 * @property {'value'} kind
 * @property {NodeKey} node
 * @property {import('../database/types').NodeIdentifier} nodeIdentifier
 * @property {import('../database/types').ComputedValue} payload
 * @property {string} createdAt
 * @property {string} modifiedAt
 */

/**
 * A reset target absence: the union selects a `ValueEvent` for a node the target
 * does not contain.
 *
 * @typedef {object} ResetDeleteRequest
 * @property {'delete'} kind
 * @property {NodeKey} node
 */

/**
 * A reset proof-edge barrier: one incoming edge of one preserved occurrence which
 * the target must not expose.
 *
 * @typedef {object} ResetProofBarrierRequest
 * @property {'proof-barrier'} kind
 * @property {NodeKey} node
 * @property {JournalRecordId} value
 * @property {NodeKey} input
 */

/**
 * A reset target certificate for one preserved occurrence.
 *
 * @typedef {object} ResetValidationRequest
 * @property {'validate'} kind
 * @property {NodeKey} node
 * @property {JournalRecordId} value
 * @property {ValidationBasis} basis
 */

/**
 * A reset target-persistent-stale marker.
 *
 * @typedef {object} ResetValueMarkerRequest
 * @property {'value-marker'} kind
 * @property {NodeKey} node
 * @property {JournalRecordId} value
 */

/** @typedef {import('./pass1_merge').ResetMergeRequest} ResetMergeRequest */
/** @typedef {ResetValueRequest | ResetMergeRequest | ResetDeleteRequest | ResetProofBarrierRequest | ResetValidationRequest | ResetValueMarkerRequest} ResetRequest */

/**
 * The properties that this class carries are:
 * - `records` is one contiguous own-writer range starting at the committed
 *   `writerHead` successor, in the order of the requests it was given, where every
 *   record's context is the complete observed frontier with the exact own-writer
 *   coordinate and whose authority is strictly increasing above both the observed
 *   high-water and the committed high-water it started from; and
 * - `writerState` is the unique committed state after that range, and it is a
 *   readable committed state: its committed frontier names `writerHead` as the
 *   local writer's coordinate, and its high-water is at least every authority it
 *   started from or allocated. Both hold for an empty range too.
 *
 * The proof of those properties is guaranteed by:
 * - `finalizeResetRecords(...)`: it starts from the join of the committed state it
 *   was given with the observed frontier and high-water, refuses a start whose own
 *   coordinate is not the committed `writerHead`, allocates each coordinate as the
 *   canonical successor of the previous one, builds each context from that joined
 *   frontier through `contextOf`, and advances the high-water by
 *   `allocateAuthority` before the next record. An empty range returns that joined
 *   start unchanged, so it neither consumes a coordinate nor moves anything back.
 *
 * @param {ReadonlyArray<JournalRecord>} records
 * @param {CommittedWriterState} writerState
 */
class ResetPublicationClass {
    /**
     * @param {ReadonlyArray<JournalRecord>} records
     * @param {CommittedWriterState} writerState
     */
    constructor(records, writerState) {
        this.records = records;
        this.writerState = writerState;
    }
}

/** @typedef {ResetPublicationClass} ResetPublication */

/**
 * @param {unknown} value
 * @returns {value is ResetPublication}
 */
function isResetPublication(value) {
    return value instanceof ResetPublicationClass;
}

/**
 * @typedef {object} ResetPublicationRequest
 * @property {CommittedWriterState} committed - The receiver's committed writer state, or
 *   the state the previous pass of the same reset returned.
 * @property {JournalFrontier} observedFrontier - The complete observed `J0` frontier.
 * @property {AuthorityTime} observedHighWater - The greatest authority time observed.
 * @property {number} publicationInstant - Epoch milliseconds, the authority seed.
 * @property {ReadonlyArray<ResetRequest>} requests
 */

/**
 * Allocate the one contiguous own-writer range of receiver-authored reset records.
 *
 * `resetToSource` calls this once per pass and threads each pass's `writerState`
 * into the next, so `committed` may already carry records an earlier pass of the
 * same reset allocated. The start is therefore the committed state joined with
 * the observed `J0` frontier and high-water, never the observed state alone:
 * otherwise a later pass would pair the advanced `writerHead` with a frontier that
 * omits it, and would allocate authority again from below what the earlier pass
 * allocated (`incremental-graph-journal-types.md` §Ordinary authority allocation).
 *
 * An empty request list publishes no record and returns that start, so a reset
 * pass which authors nothing does not consume a coordinate.
 *
 * @param {ResetPublicationRequest} request
 * @returns {ResetPublication | {error: JournalError}}
 */
function finalizeResetRecords(request) {
    const { committed, observedFrontier, observedHighWater, publicationInstant } = request;
    if (!Number.isSafeInteger(publicationInstant) || publicationInstant < 0) {
        return {
            error: makeJournalPublicationError(
                "the reset publication instant must be a non-negative whole millisecond"
            ),
        };
    }
    const localWriter = committed.localWriter;

    // The state this range starts from: the committed state joined with the
    // complete observed `J0` frontier and high-water. The committed frontier is a
    // prefix of the receiver's retained journal plus any range an earlier pass of
    // this reset allocated, and the observed frontier covers the retained journal,
    // so the two agree and their join is causally closed over every coordinate it
    // claims, which is what makes a context built from it transitively closed.
    const startFrontier = frontierJoin(observedFrontier, committed.committedFrontier);
    if (compareJournalSequence(
        journalSequenceAtFrontier(startFrontier, localWriter), committed.writerHead
    ) !== 0) {
        return {
            error: makeJournalPublicationError(
                "the reset publication's observed own-writer coordinate disagrees with the committed writer head"
            ),
        };
    }
    const startHighWater =
        compareAuthorityTime(committed.authorityHighWater, observedHighWater) > 0
            ? committed.authorityHighWater
            : observedHighWater;
    /** @type {CommittedWriterState} */
    const start = {
        localWriter,
        writerHead: committed.writerHead,
        committedFrontier: startFrontier,
        authorityHighWater: startHighWater,
        allocatorWatermark: committed.allocatorWatermark,
    };

    /** @type {JournalRecord[]} */
    const records = [];
    const firstSequence = requireSuccessorJournalSequence(committed.writerHead);
    if (isJournalError(firstSequence)) {
        return { error: firstSequence };
    }
    /** @type {JournalSequence} */
    let nextSequence = firstSequence;
    let highWater = startHighWater;

    /**
     * Allocate the next coordinate, context and authority for one request, and
     * build the record from them.
     * @param {ResetRequest} entry
     * @returns {JournalError | undefined}
     */
    function allocate(entry) {
        const id = makeJournalRecordId(localWriter, nextSequence);
        if (isJournalError(id)) {
            return id;
        }
        const ownPrefix = predecessorJournalSequence(nextSequence);
        if (isJournalError(ownPrefix)) {
            return ownPrefix;
        }
        const context = contextOf(start, localWriter, ownPrefix);
        if (isJournalError(context)) {
            return context;
        }
        const authority = allocateAuthority(highWater, publicationInstant);
        if ("error" in authority) {
            return authority.error;
        }
        /** @type {ResolvedEventFields} */
        const base = { id, context, authorityTime: authority.authorityTime, node: entry.node };
        /** @type {JournalRecord | JournalError} */
        let record;
        if (entry.kind === "value") {
            record = makeValueEvent(
                base,
                entry.nodeIdentifier,
                entry.payload,
                entry.createdAt,
                entry.modifiedAt,
                "reset"
            );
        } else if (entry.kind === "merge") {
            record = makeMergeEvent(base, entry.change, entry.modifiedAt, "reset");
        } else if (entry.kind === "delete") {
            record = makeDeleteEvent(base, "reset");
        } else if (entry.kind === "proof-barrier") {
            record = makeInvalidateEvent(base, makeProofScope(entry.value, entry.input), "reset");
        } else if (entry.kind === "validate") {
            record = makeValidateEvent(base, entry.value, entry.basis, "reset");
        } else {
            record = makeInvalidateEvent(base, makeValueScope(entry.value), "reset");
        }
        if (isJournalError(record)) {
            return record;
        }
        records.push(record);
        highWater = authority.highWater;
        const following = requireSuccessorJournalSequence(nextSequence);
        if (isJournalError(following)) {
            return following;
        }
        nextSequence = following;
        return undefined;
    }

    for (const entry of request.requests) {
        const failure = allocate(entry);
        if (failure !== undefined) {
            return { error: failure };
        }
    }

    if (records.length === 0) {
        return new ResetPublicationClass([], start);
    }

    const last = records[records.length - 1];
    if (last === undefined) {
        return { error: makeJournalPublicationError("a reset publication authored no record") };
    }
    const advanced = makeJournalFrontier([[localWriter, last.id.sequence]]);
    if (isJournalError(advanced)) {
        return { error: advanced };
    }
    return new ResetPublicationClass(records, {
        localWriter,
        writerHead: last.id.sequence,
        committedFrontier: frontierJoin(startFrontier, advanced),
        authorityHighWater: highWater,
        allocatorWatermark: committed.allocatorWatermark,
    });
}

module.exports = {
    ResetPublicationClass,
    finalizeResetRecords,
    isResetPublication,
};