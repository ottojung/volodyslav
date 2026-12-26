/**
 * The delta projection each named cut of reset and synchronization is read at.
 *
 * A cut resolves the affected closure from the retained replay state
 * (`retained.js`) and lowers every present node to its occurrence. Only the
 * occurrence's payload needs the node's head record; everything else a cut
 * decides (closure, identifiers, freshness, self-proof readiness) reads the head
 * headers alone (`head_view.js`). So a cut takes the payload from the head record
 * where the state holds it, and otherwise gives the occurrence a payload that is
 * read from the state's held records when it is first read
 * (`deferredOccurrenceOf`). A step that holds every head record gets exactly the
 * occurrences it always got; a step that holds some loads the ones it publishes
 * before it reads them (`journal_sync/synchronize.js`).
 *
 * A merge node is the exception: its occurrence is a fold over its head record's
 * payload, which a cut computes, and a payload the rule refuses fails the cut. So
 * a cut refuses a merge node whose head record is not held instead of deferring
 * it, and a step holds those records before any cut (`mergeHeadNodesOf`).
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/records').DeleteEvent} DeleteEvent */
/** @typedef {import('../journal/records').ValueEvent} ValueEvent */
/** @typedef {import('../journal/types').JournalRecordId} JournalRecordId */
/** @typedef {import('../journal/oracle/projection').NodeFreshness} NodeFreshness */
/** @typedef {import('../journal/oracle/projection').ProjectedOccurrence} ProjectedOccurrence */
/** @typedef {import('../journal/oracle/projection').Projection} Projection */
/** @typedef {import('./head_header').ValueHeadHeader} ValueHeadHeader */
/** @typedef {import('./retained').RetainedReplayState} RetainedReplayState */

const {
    deriveFreshness,
    foldedModifiedAt,
    isValueEvent,
    journalRecordIdToString,
    makeJournalProjectionError,
    occurrenceOf,
    projectedMergeOccurrence,
    ProjectionClass,
    selfProofReady,
    validateDependencyClosure,
    validateNodeIdentifierDistinctness,
} = require("../journal");
const { affectedClosure } = require("./affected_closure");
const { isValueHeadHeader } = require("./head_header");
const { headersOnlyError, presenceHeadsOf } = require("./head_view");
const { selectOccurrences } = require("./proof_summary");
const { resolveCertificate, selectedOccurrencesOf, selectedValueIdOf } = require("./retained");

/**
 * Thrown when an occurrence's payload is read before its head record is held.
 * A step that defers payloads loads every payload it reads, so this marks that
 * step's own invariant broken; it is never a property of the stored data.
 */
class HeadPayloadNotLoadedError extends Error {
    /** @param {string} nodeKeyString */
    constructor(nodeKeyString) {
        super("the payload of " + nodeKeyString + " was read before its head record was loaded");
        this.name = "HeadPayloadNotLoadedError";
        this.nodeKeyString = nodeKeyString;
    }
}

/**
 * @param {unknown} value
 * @returns {value is HeadPayloadNotLoadedError}
 */
function isHeadPayloadNotLoadedError(value) {
    return value instanceof HeadPayloadNotLoadedError;
}

/**
 * The occurrence of a node without a merge rule whose head record the state does
 * not hold. Every field is the one `occurrenceOf` takes from the record, read from
 * the header, whose fields are the record's; the modification time is the fold's
 * as `projectedMergeOccurrence` gives it for such a node. The payload is the
 * record's, read from `records` when it is read.
 *
 * @param {ValueHeadHeader} header
 * @param {string} nodeKeyString
 * @param {NodeFreshness} nodeFreshness
 * @param {string} modifiedAt
 * @param {ReadonlyMap<string, ValueEvent | DeleteEvent>} records - The step's held
 *   head records, which it extends before reading the payload.
 * @returns {ProjectedOccurrence}
 */
function deferredOccurrenceOf(header, nodeKeyString, nodeFreshness, modifiedAt, records) {
    const idText = journalRecordIdToString(header.id);
    /** @type {ProjectedOccurrence} */
    const occurrence = {
        nodeKeyString,
        nodeKey: header.node,
        valueId: header.id,
        nodeIdentifier: header.nodeIdentifier,
        get payload() {
            const record = records.get(idText);
            if (record === undefined || !isValueEvent(record)) {
                throw new HeadPayloadNotLoadedError(nodeKeyString);
            }
            return record.payload;
        },
        createdAt: header.createdAt,
        modifiedAt,
        fresh: nodeFreshness.fresh,
        validInputs: nodeFreshness.validInputs,
    };
    return occurrence;
}

/**
 * The occurrence of one present node, or the projection error of its merge fold.
 *
 * @param {RetainedReplayState} state
 * @param {ReadonlyMap<string, ValueEvent | DeleteEvent>} records
 * @param {string} nodeKeyString
 * @param {ValueHeadHeader} header
 * @param {NodeFreshness} nodeFreshness
 * @returns {ProjectedOccurrence | JournalError}
 */
function occurrenceOfHead(state, records, nodeKeyString, header, nodeFreshness) {
    const fold = state.proofs.folds.get(nodeKeyString);
    const record = records.get(journalRecordIdToString(header.id));
    if (record !== undefined && isValueEvent(record)) {
        const merged = projectedMergeOccurrence(record, fold, state.proofs.mergeOf, nodeKeyString);
        if (merged instanceof Error) {
            return merged;
        }
        return occurrenceOf(record, nodeKeyString, nodeFreshness, merged);
    }
    if (state.proofs.mergeOf(header.node) !== undefined) {
        return makeJournalProjectionError("the head record of a merge node is not loaded", nodeKeyString);
    }
    return deferredOccurrenceOf(header, nodeKeyString, nodeFreshness, foldedModifiedAt(fold, header), records);
}

/**
 * Project the admitted state as a delta over the affected closure.
 *
 * The result is the projection of the whole admitted state, so a pass may read any
 * node of it, but only the affected closure is resolved: a node outside the
 * closure has the same occurrence, the same admitted invalidations and the same
 * input occurrences as at the previous cut, so its certificate resolves to the one
 * that cut stored.
 *
 * The state must hold head records (`loadRetainedHeadRecords`), the merge nodes'
 * at least; without any the projection is refused before anything is resolved. An
 * occurrence whose head record is not held reads its payload from the held records
 * when its payload is read.
 *
 * @param {RetainedReplayState} state - The staged state, resolved in place.
 * @returns {Projection | {error: JournalError}}
 */
function projectRetainedReplay(state) {
    const records = state.headRecords;
    if (records === undefined) {
        return { error: headersOnlyError() };
    }
    const heads = presenceHeadsOf(state.heads, records);
    const inputsOf = state.currentInputKeysOfNode;
    const nodeKeyStrings = [...heads.keys()].sort();
    /** @type {Map<string, JournalRecordId>} */
    const selected = new Map();
    for (const nodeKeyString of nodeKeyStrings) {
        const valueId = selectedValueIdOf(state.heads, nodeKeyString);
        if (valueId !== undefined) {
            selected.set(nodeKeyString, valueId);
        }
    }
    const affected = affectedClosure(state, selected, nodeKeyStrings);
    state.lastAffected = affected;
    for (const nodeKeyString of affected) {
        const certificate = resolveCertificate(state, nodeKeyString, selected);
        if (certificate === undefined) {
            state.certificates.delete(nodeKeyString);
        } else {
            state.certificates.set(nodeKeyString, certificate);
        }
    }
    const closure = validateDependencyClosure(heads, inputsOf);
    if (closure !== undefined) {
        return { error: closure };
    }
    const identifiers = validateNodeIdentifierDistinctness(heads);
    if (identifiers !== undefined) {
        return { error: identifiers };
    }
    const freshness = deriveFreshness({
        selections: heads,
        certificates: state.certificates,
        nodeKeyStrings,
        currentInputKeysOfNode: inputsOf,
    });
    if ("error" in freshness) {
        return { error: freshness.error };
    }
    /** @type {ProjectedOccurrence[]} */
    const projected = [];
    for (const nodeKeyString of nodeKeyStrings) {
        const head = state.heads.get(nodeKeyString);
        const nodeFreshness = freshness.freshness.get(nodeKeyString);
        if (head === undefined || nodeFreshness === undefined || !isValueHeadHeader(head.winner)) {
            continue;
        }
        const occurrence = occurrenceOfHead(state, records, nodeKeyString, head.winner, nodeFreshness);
        if (occurrence instanceof Error) {
            return { error: occurrence };
        }
        projected.push(occurrence);
    }
    const selfProofReadyNodes = new Set();
    const unmarkedPropagatedStaleness = new Set();
    for (const nodeKeyString of nodeKeyStrings) {
        if (!selfProofReady(nodeKeyString, heads, state.certificates, inputsOf)) {
            continue;
        }
        selfProofReadyNodes.add(nodeKeyString);
        const nodeFreshness = freshness.freshness.get(nodeKeyString);
        if (nodeFreshness !== undefined && !nodeFreshness.fresh) {
            unmarkedPropagatedStaleness.add(nodeKeyString);
        }
    }
    state.selected = selected;
    state.touched.clear();
    selectOccurrences({
        summary: state.proofs,
        occurrences: selectedOccurrencesOf(state),
    });
    return new ProjectionClass(
        projected,
        freshness.freshness,
        state.lastNodeIndex,
        state.localWriter,
        selfProofReadyNodes,
        unmarkedPropagatedStaleness
    );
}

module.exports = {
    isHeadPayloadNotLoadedError,
    projectRetainedReplay,
};
