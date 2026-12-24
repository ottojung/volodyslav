/**
 * Bounded Pass 1 request authoring for reset.
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('./pass1').ResetValueId} ResetValueId */

const { isJournalProjectionError, isValueEvent, nodeKeyToCanonicalString } = require("../journal");
const { deleteRequestOf, valueRequestOf } = require("./pass1");
const { mergeRequestOf } = require("./pass1_merge");

const PASS_ONE_CHUNK_SIZE = 64;

/**
 * Allocate Pass 1's presence then absence requests in bounded chunks.
 *
 * @param {object} request
 * @param {() => Generator<import('./pass1').ResetDomainEntry>} request.domain
 * @param {Map<string, ResetValueId>} request.valueIds
 * @param {(nodeKeyString: string) => import('../journal/merge_fold').MergeFold | undefined} request.foldOf
 * @param {import('../journal').MergeOf} request.mergeOf
 * @param {(requests: ReadonlyArray<import('./authoring').ResetRequest>) => {publication: import('./authoring').ResetPublication} | {error: JournalError}} request.allocateInto
 * @returns {{done: true} | {error: JournalError}}
 */
function authorPassOne({ domain, valueIds, foldOf, mergeOf, allocateInto }) {
    /** @type {import('./authoring').ResetRequest[]} */
    let requests = [];
    const flush = () => {
        if (requests.length === 0) {
            return undefined;
        }
        const allocated = allocateInto(requests);
        if ("error" in allocated) {
            return allocated.error;
        }
        for (const record of allocated.publication.records) {
            if (isValueEvent(record)) {
                valueIds.set(nodeKeyToCanonicalString(record.node), record.id);
            }
        }
        requests = [];
        return undefined;
    };

    for (const entry of domain()) {
        const merge = entry.target === undefined ? undefined : mergeOf(entry.target.nodeKey);
        const valueRequest = valueRequestOf(entry, merge, merge === undefined ? foldOf(entry.nodeKeyString) : undefined);
        /** @type {import('./pass1_merge').ResetMergeRequest | undefined} */
        let mergeRequest;
        try {
            mergeRequest = mergeRequestOf(entry, foldOf(entry.nodeKeyString), merge, valueRequest !== undefined);
        } catch (error) {
            if (isJournalProjectionError(error)) {
                return { error };
            }
            throw error;
        }
        if (mergeRequest !== undefined) {
            if (valueRequest !== undefined) requests.push(valueRequest);
            requests.push(mergeRequest);
            if (requests.length >= PASS_ONE_CHUNK_SIZE) {
                const failure = flush();
                if (failure !== undefined) {
                    return { error: failure };
                }
            }
            if (valueRequest !== undefined) continue;
        }
        if (valueRequest !== undefined) {
            requests.push(valueRequest);
            if (requests.length === PASS_ONE_CHUNK_SIZE) {
                const failure = flush();
                if (failure !== undefined) {
                    return { error: failure };
                }
            }
            continue;
        }
        const winner = entry.selection === undefined ? undefined : entry.selection.winner;
        if (winner !== undefined && isValueEvent(winner)) {
            valueIds.set(entry.nodeKeyString, winner.id);
        }
    }
    const presenceFailure = flush();
    if (presenceFailure !== undefined) {
        return { error: presenceFailure };
    }

    for (const entry of domain()) {
        const request = deleteRequestOf(entry);
        if (request === undefined) {
            continue;
        }
        requests.push(request);
        if (requests.length === PASS_ONE_CHUNK_SIZE) {
            const failure = flush();
            if (failure !== undefined) {
                return { error: failure };
            }
        }
    }
    const absenceFailure = flush();
    return absenceFailure === undefined ? { done: true } : { error: absenceFailure };
}

module.exports = { authorPassOne };
