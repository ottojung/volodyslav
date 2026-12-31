/**
 * The retained replay state reset folds its delta into, and the delta projection
 * each of reset's named cuts is read at.
 *
 * `incremental-graph-journal-reset.md` §Pass 1 closure guarantee requires the
 * `P1` state to be computed as a delta over the reset-affected closure using
 * retained projection/index state, observationally equal to `project(J1)`, and
 * forbids replaying or revalidating unrelated retained history. §Pass 2 requires
 * the post-barrier affected state to be obtained the same way, and §Pass 3 names
 * `P2` as the resulting state "needed for the affected reset closure". This module
 * is that mechanism: the activated replica's per-node replay state, and a fold
 * which extends it by the records reset admits or authors.
 *
 * What "retained projection/index state" means here is deliberately concrete. A
 * cut needs, per semantic node:
 *
 * - the greatest `ValueEvent` or `DeleteEvent` under `authorityCompare`, because a
 *   new head candidate is decided against the incumbent and a losing candidate
 *   never returns;
 * - every admitted `ValidateEvent` for the node, because a barrier or an input
 *   occurrence change can promote a certificate which was losing, so the winner
 *   cannot be remembered as one record;
 * - the coordinate maxima of the admitted invalidations, keyed by the scope each
 *   one declares; and
 * - the selected certificate the previous cut resolved, because a node outside the
 *   affected closure cannot change its answer.
 *
 * The first three are exactly the counted proof summary of
 * `incremental-graph-journal-storage.md` §Change-bounded proof summary, which the
 * activated replica already has to maintain, plus the head selection. The
 * unresolved cut is the retained head index, which the same section lists as an
 * optional derived index ("candidate head/certificate/invalidation indexes") and
 * permits to be used to obtain these costs when it is maintained incrementally.
 * `buildRetainedReplayState` is the maintenance traversal which constructs the
 * whole of it; like `buildProofSummary` it belongs to publication, maintenance or
 * migration, and reset never calls it.
 *
 * The fold is O(C) in the admitted delta plus the graph-sized closure and
 * resolution work §Streamability permits. It reads no retained record.
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/records').DeleteEvent} DeleteEvent */
/** @typedef {import('../journal/records').JournalRecord} JournalRecord */
/** @typedef {import('../journal/records').ValidateEvent} ValidateEvent */
/** @typedef {import('../journal/records').ValueEvent} ValueEvent */
/** @typedef {import('../journal/types').JournalAuthor} JournalAuthor */
/** @typedef {import('../journal/types').JournalRecordId} JournalRecordId */
/** @typedef {import('../journal/types').JournalSequence} JournalSequence */
/** @typedef {import('../journal/types').NodeKey} NodeKey */
/** @typedef {import('../journal/oracle/certificates').SelectedCertificate} SelectedCertificate */
/** @typedef {import('../journal/oracle/heads').HeadSelection} HeadSelection */
/** @typedef {import('../journal/oracle/invalidations').InvalidationSummary} InvalidationSummary */
/** @typedef {import('./proof_summary').CurrentInputKeysOfNode} CurrentInputKeysOfNode */
/** @typedef {import('./proof_summary').ProofSummary} ProofSummary */
/** @typedef {import('./head_header').RetainedHead} RetainedHead */

const {
    authorityCompare,
    compareCertificates,
    compareJournalSequence,
    coversValueInvalidations,
    effectiveInputsOf,
    isDeleteEvent,
    isEligibleCertificate,
    isValueEvent,
    isWriterStateRecord,
    journalAuthorToString,
    journalRecordIdToString,
    nodeKeyToCanonicalString,
    SelectedCertificateClass,
} = require("../journal");
const { fullHeadsOf, presenceHeadsOf } = require("./head_view");
const {
    headHeaderOf,
    isValueHeadHeader,
    makeRetainedHead,
} = require("./head_header");
const {
    invalidationViewOf,
    stageAdmittedRecords,
} = require("./proof_summary");

/**
 * @param {RetainedReplayState} state
 * @returns {(name: string) => JournalAuthor | undefined}
 */
function authorOf(state) {
    return (name) => state.writers.get(name);
}

/**
 * The properties that this class carries are:
 * - `heads` holds, per semantic node, the header (`head_header.js`) of the greatest
 *   `ValueEvent` or `DeleteEvent` over every admitted record for that node, which
 *   is the specification's `selectedHeads` view of the admitted state without the
 *   payloads;
 * - `headRecords`, when it is not `undefined`, holds, by record id, the head
 *   records of some entries of `heads` (of every entry in a built or empty state),
 *   each the record its header names, so a step which reads payloads can rebuild
 *   the full view (`fullHeadsOf`, an error unless every one is held) or read the
 *   payloads it uses; the ordinary commit path leaves it `undefined`;
 * - `proofs` holds the counted proof summary of the admitted state, so every
 *   admitted validation and the invalidation coordinate maxima are reachable
 *   without a record;
 * - `certificates` holds the resolved certificate of each node of the last
 *   projected cut;
 * - `selected` holds the selected occurrence of each node of the last projected
 *   cut, which is what makes the next fold's closure the nodes whose occurrence
 *   actually changed;
 * - `writers` names every writer the admitted state retains, which is what the
 *   causal-coverage comparisons resolve frontier coordinates against;
 * - `admittedLengths` names, per writer, the greatest coordinate the admitted state
 *   has seen, which is what says how much of that writer's stream the state has
 *   admitted and therefore which journal the state describes;
 * - `lastNodeIndex` is the local writer's allocator watermark over the admitted
 *   state; and
 * - `touched` names the nodes the records staged since the last projection name,
 *   which is the other half of the affected closure.
 *
 * The proof of those properties is guaranteed by:
 * - `buildRetainedReplayState(request)`: it visits every retained record once,
 *   replacing a node's stored head candidate exactly when the arriving candidate
 *   is greater under `authorityCompare` and holding that candidate's record in
 *   `headRecords`, which makes each stored candidate the
 *   maximum of the set `incremental-graph-journal-replay.md` §Semantic value/
 *   absence head defines, and it admits every retained validation and invalidation
 *   into the counted proof summary by the same traversal, recording each record's
 *   own coordinate in `admittedLengths`; and
 * - `projectRetainedReplay(state)`: it resolves every node of the affected closure
 *   from those stored candidates and maxima, then stores the resolution as
 *   `certificates` and `selected`, so the two describe one and the same cut; and
 * - `stageRetainedRecords(state, records)`: each staged record either enters the
 *   head candidates, the proof summary and `touched`, or is an own-writer
 *   `WriterStateRecord` which raises `lastNodeIndex`, and every record's author
 *   enters `writers` and its coordinate raises `admittedLengths` for that author,
 *   so the statements hold over the extended admitted state; a record which becomes
 *   a head also enters `headRecords` when the state holds them; and
 * - `loadRetainedHeadRecords(state, source, nodes)`: it adds to `headRecords` only
 *   records it read and hash-checked against their entries of `heads`; and
 * - `makeEmptyRetainedReplayState(...)`: it has no heads and an empty
 *   `headRecords`, which holds every head record of such a state.
 *
 * `incremental-graph-journal-storage.md` §Change-bounded proof summary requires a
 * missing or stale summary to be rebuilt or maintained rather than consumed, so the
 * state is only usable for a journal whose per-writer retained lengths are the ones
 * `admittedLengths` names. `correspondence.js` decides that comparison, and it is
 * what refuses a state which does not describe the journal it is asked about.
 *
 * @param {Map<string, RetainedHead>} heads
 * @param {ProofSummary} proofs
 * @param {Map<string, SelectedCertificate>} certificates
 * @param {Map<string, JournalRecordId>} selected
 * @param {Set<string>} touched
 * @param {Map<string, JournalAuthor>} writers
 * @param {Map<string, JournalSequence>} admittedLengths
 * @param {number} lastNodeIndex
 * @param {JournalAuthor} localWriter
 * @param {CurrentInputKeysOfNode} currentInputKeysOfNode
 */
class RetainedReplayStateClass {
    /**
     * @param {Map<string, RetainedHead>} heads
     * @param {ProofSummary} proofs
     * @param {Map<string, SelectedCertificate>} certificates
     * @param {Map<string, JournalRecordId>} selected
     * @param {Set<string>} touched
     * @param {Map<string, JournalAuthor>} writers
     * @param {Map<string, JournalSequence>} admittedLengths
     * @param {number} lastNodeIndex
     * @param {JournalAuthor} localWriter
     * @param {CurrentInputKeysOfNode} currentInputKeysOfNode
     */
    constructor(
        heads,
        proofs,
        certificates,
        selected,
        touched,
        writers,
        admittedLengths,
        lastNodeIndex,
        localWriter,
        currentInputKeysOfNode
    ) {
        this.heads = heads;
        this.proofs = proofs;
        this.certificates = certificates;
        this.selected = selected;
        this.touched = touched;
        this.writers = writers;
        this.admittedLengths = admittedLengths;
        this.lastNodeIndex = lastNodeIndex;
        this.localWriter = localWriter;
        this.currentInputKeysOfNode = currentInputKeysOfNode;
        /** @type {Map<string, ValueEvent | DeleteEvent> | undefined} */
        this.headRecords = undefined;
        /** @type {Map<string, string> | undefined} */
        this.shardDigests = undefined;
        /** @type {string | undefined} */
        this.shardAccumulator = undefined;
        /** @type {Set<string> | undefined} */
        this.persistAffected = undefined;
        /** @type {Set<string>} */
        this.lastAffected = new Set();
        /** @type {{indexed: Set<string>, dependents: Map<string, Set<string>>, owners: Map<string, string>, byNode: Map<string, string>} | undefined} */
        this.localIndex = undefined;
    }
}

/** @typedef {RetainedReplayStateClass} RetainedReplayState */

/**
 * @param {unknown} value
 * @returns {value is RetainedReplayState}
 */
function isRetainedReplayState(value) {
    return value instanceof RetainedReplayStateClass;
}

/**
 * The writer lookup the causal-coverage comparisons resolve frontier coordinates
 * against.
 *
 * @param {RetainedReplayState} state
 * @returns {(name: string) => JournalAuthor | undefined}
 */
function authorLookupOf(state) {
    return authorOf(state);
}

/**
 * The `selectedHeads` view of the admitted state, with each head's record.
 *
 * It needs the head records (`loadRetainedHeadRecords`), and is an error without
 * them rather than a view with missing payloads.
 *
 * @param {RetainedReplayState} state
 * @returns {Map<string, HeadSelection> | JournalError}
 */
function selectedHeadsOf(state) {
    return fullHeadsOf(state.heads, state.headRecords);
}

/**
 * The `selectedHeads` view of the admitted state for a step that reads no payload:
 * presence, ids, node identifiers, timestamps and authority. A head whose record the
 * state does not hold is its header's stand-in, whose payload is `null`
 * (`head_view.js`), so a step that reads a payload takes `selectedHeadsOf`.
 *
 * @param {RetainedReplayState} state
 * @returns {Map<string, HeadSelection>}
 */
function selectedPresenceOf(state) {
    return presenceHeadsOf(state.heads, state.headRecords ?? new Map());
}

/**
 * The selected occurrences of the admitted state, as the passes compare against.
 *
 * @param {RetainedReplayState} state
 * @returns {Map<string, {node: NodeKey, valueId: JournalRecordId}>}
 */
function selectedOccurrencesOf(state) {
    /** @type {Map<string, {node: NodeKey, valueId: JournalRecordId}>} */
    const selected = new Map();
    for (const [nodeKeyString, selection] of state.heads) {
        const winner = selection.winner;
        if (!isValueHeadHeader(winner)) {
            continue;
        }
        selected.set(nodeKeyString, { node: selection.nodeKey, valueId: winner.id });
    }
    return selected;
}

/**
 * The invalidation view replay's own predicates read, for one node and the
 * occurrence that is current in the admitted state.
 *
 * @param {RetainedReplayState} state
 * @param {string} nodeKeyString
 * @param {JournalRecordId | undefined} valueId
 * @returns {InvalidationSummary}
 */
function invalidationSummaryOf(state, nodeKeyString, valueId) {
    if (valueId === undefined) {
        return invalidationViewOf(state.proofs, nodeKeyString, "");
    }
    return invalidationViewOf(state.proofs, nodeKeyString, journalRecordIdToString(valueId));
}

/**
 * @param {ReadonlyMap<string, RetainedHead>} heads
 * @param {string} nodeKeyString
 * @returns {JournalRecordId | undefined}
 */
function selectedValueIdOf(heads, nodeKeyString) {
    const selection = heads.get(nodeKeyString);
    if (selection === undefined) {
        return undefined;
    }
    const winner = selection.winner;
    return isValueHeadHeader(winner) ? winner.id : undefined;
}

/**
 * Offer one record to the retained head candidates.
 *
 * A losing candidate stays history and is never consulted again, because the stored
 * candidate is a running maximum under `authorityCompare`. Only the winner's header
 * is kept in `heads`; its record is kept in `headRecords` when the caller holds
 * them, and the record it replaced is dropped from there.
 *
 * @param {Map<string, RetainedHead>} heads
 * @param {Map<string, ValueEvent | DeleteEvent> | undefined} headRecords
 * @param {JournalRecord} record
 */
function admitRetainedHead(heads, headRecords, record) {
    if (!isValueEvent(record) && !isDeleteEvent(record)) {
        return;
    }
    const nodeKeyString = nodeKeyToCanonicalString(record.node);
    const existing = heads.get(nodeKeyString);
    if (existing !== undefined && authorityCompare(record, existing.winner) <= 0) {
        return;
    }
    const nodeKey = existing === undefined ? record.node : existing.nodeKey;
    heads.set(nodeKeyString, makeRetainedHead(nodeKey, headHeaderOf(record)));
    if (headRecords !== undefined) {
        if (existing !== undefined) {
            headRecords.delete(journalRecordIdToString(existing.winner.id));
        }
        headRecords.set(journalRecordIdToString(record.id), record);
    }
}

/**
 * Record that the admitted state has seen a record of one writer at one coordinate.
 *
 * The admitted length of a writer is the greatest coordinate the state admits, which
 * is the same value the receiver's own retained length of that writer names once the
 * records are published. `correspondence.js` compares the two.
 *
 * @param {Map<string, JournalSequence>} admittedLengths - The state field to raise.
 * @param {string} name
 * @param {JournalSequence} sequence
 */
function raiseAdmittedLength(admittedLengths, name, sequence) {
    const existing = admittedLengths.get(name);
    if (existing === undefined || compareJournalSequence(sequence, existing) > 0) {
        admittedLengths.set(name, sequence);
    }
}

/**
 * Admit records into the retained replay state, as import or reset authorship does.
 *
 * @param {RetainedReplayState} state - The staged state to extend in place.
 * @param {ReadonlyArray<JournalRecord>} records
 */
function stageRetainedRecords(state, records) {
    const localName = journalAuthorToString(state.localWriter);
    for (const record of records) {
        const name = journalAuthorToString(record.id.author);
        state.writers.set(name, record.id.author);
        raiseAdmittedLength(state.admittedLengths, name, record.id.sequence);
        if (isWriterStateRecord(record)) {
            if (journalAuthorToString(record.id.author) === localName) {
                state.lastNodeIndex = record.lastNodeIndex;
            }
            continue;
        }
        state.touched.add(nodeKeyToCanonicalString(record.node));
        admitRetainedHead(state.heads, state.headRecords, record);
    }
    stageAdmittedRecords({ summary: state.proofs, records });
}

/**
 * The certificate the admitted candidates and maxima resolve to for one node.
 *
 * The predicates are replay's own, so eligibility, effectiveness and the ordering
 * are decided by one implementation of those clauses rather than by a second one.
 *
 * @param {RetainedReplayState} state
 * @param {string} nodeKeyString
 * @param {Map<string, JournalRecordId>} selected
 * @returns {SelectedCertificate | undefined}
 */
function resolveCertificate(state, nodeKeyString, selected) {
    const valueId = selected.get(nodeKeyString);
    if (valueId === undefined) {
        return undefined;
    }
    const candidates = state.proofs.certificates.get(nodeKeyString);
    if (candidates === undefined) {
        return undefined;
    }
    const summaries = new Map([
        [nodeKeyString, invalidationViewOf(state.proofs, nodeKeyString, journalRecordIdToString(valueId))],
    ]);
    const occurrences = {
        valueIdOf: (/** @type {string} */ key) => selected.get(key),
        authorOf: authorOf(state),
        mergeCoverageOf: (/** @type {string} */ key) => state.proofs.folds.get(key)?.coverage,
    };
    /** @type {SelectedCertificate | undefined} */
    let winner;
    for (const candidate of candidates.values()) {
        if (!isEligibleCertificate(candidate, summaries, occurrences, state.currentInputKeysOfNode)) {
            continue;
        }
        const challenger = new SelectedCertificateClass(
            candidate,
            effectiveInputsOf(candidate, summaries, occurrences, state.currentInputKeysOfNode),
            coversValueInvalidations(candidate, summaries, occurrences)
        );
        if (winner === undefined || compareCertificates(winner, challenger)) {
            winner = challenger;
        }
    }
    return winner;
}

module.exports = {
    RetainedReplayStateClass,
    admitRetainedHead,
    raiseAdmittedLength,
    authorLookupOf,
    invalidationSummaryOf,
    isRetainedReplayState,
    resolveCertificate,
    selectedValueIdOf,
    selectedHeadsOf,
    selectedOccurrencesOf,
    selectedPresenceOf,
    stageRetainedRecords,
};