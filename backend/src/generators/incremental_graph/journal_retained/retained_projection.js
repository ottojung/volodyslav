/**
 * The delta projection each named cut of reset and synchronization is read at.
 *
 * A cut resolves the affected closure from the retained replay state
 * (`retained.js`) and lowers every present node to its occurrence.
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/types').JournalRecordId} JournalRecordId */
/** @typedef {import('../journal/oracle/projection').ProjectedOccurrence} ProjectedOccurrence */
/** @typedef {import('../journal/oracle/projection').Projection} Projection */
/** @typedef {import('./retained').RetainedReplayState} RetainedReplayState */

const {
    deriveFreshness,
    isValueEvent,
    occurrenceOf,
    projectedMergeOccurrence,
    ProjectionClass,
    selfProofReady,
    validateDependencyClosure,
    validateNodeIdentifierDistinctness,
} = require("../journal");
const { affectedClosure } = require("./affected_closure");
const { fullHeadsOf } = require("./head_header");
const { selectOccurrences } = require("./proof_summary");
const { resolveCertificate, selectedOccurrencesOf, selectedValueIdOf } = require("./retained");

/**
 * Project the admitted state as a delta over the affected closure.
 *
 * The result is the projection of the whole admitted state, so a pass may read any
 * node of it, but only the affected closure is resolved: a node outside the
 * closure has the same occurrence, the same admitted invalidations and the same
 * input occurrences as at the previous cut, so its certificate resolves to the one
 * that cut stored.
 *
 * The projection carries every present node's payload, so the state must hold its
 * head records (`loadRetainedHeadRecords`); without them the projection is refused
 * before anything is resolved.
 *
 * @param {RetainedReplayState} state - The staged state, resolved in place.
 * @returns {Projection | {error: JournalError}}
 */
function projectRetainedReplay(state) {
    const heads = fullHeadsOf(state.heads, state.headRecords);
    if (heads instanceof Error) {
        return { error: heads };
    }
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
        const selection = heads.get(nodeKeyString);
        const nodeFreshness = freshness.freshness.get(nodeKeyString);
        if (selection === undefined || nodeFreshness === undefined) {
            continue;
        }
        const winner = selection.winner;
        if (winner === undefined || !isValueEvent(winner)) {
            continue;
        }
        const merged = projectedMergeOccurrence(
            winner, state.proofs.folds.get(nodeKeyString), state.proofs.mergeOf, nodeKeyString
        );
        if (merged instanceof Error) {
            return { error: merged };
        }
        projected.push(occurrenceOf(winner, nodeKeyString, nodeFreshness, merged));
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
    projectRetainedReplay,
};
