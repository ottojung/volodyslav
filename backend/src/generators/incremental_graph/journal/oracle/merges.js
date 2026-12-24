/**
 * The merge fold pass: the folds of every node with a merge rule.
 *
 * `../merge_fold.js` defines what a merge node's value is made of. Admission is
 * order-independent and duplicate-tolerant, so one streaming pass in any record
 * order builds every fold, and the rule's state is built in one batch per node
 * when it is first read.
 */

const { isMergeEvent } = require("../merge_record");
const { isDeleteEvent } = require("../records");
const { admitMergeDelete, admitMergeRecord, makeMergeFold } = require("../merge_fold");
const { nodeKeyToCanonicalString } = require("../basis");
const { isJournalProjectionError, makeJournalProjectionError } = require("../errors");
const { streamEveryRecord } = require("./scan");

/** @typedef {import("../errors").AnyJournalError} JournalError */
/** @typedef {import("../merge_fold").MergeFold} MergeFold */
/** @typedef {import("../merge_contract").MergeOf} MergeOf */
/** @typedef {import("./record_source").JournalSource} JournalSource */

/**
 * The fold of one node, created empty when the node has none yet.
 * @param {Map<string, MergeFold>} folds
 * @param {string} nodeKeyString
 * @returns {MergeFold}
 */
function foldOf(folds, nodeKeyString) {
    let fold = folds.get(nodeKeyString);
    if (fold === undefined) {
        fold = makeMergeFold();
        folds.set(nodeKeyString, fold);
    }
    return fold;
}

/**
 * Fold one record into the folds keyed by canonical node identity: a merge
 * record joins its node's fold, and a `DeleteEvent` of a node with a merge rule
 * raises that fold's floor (`../merge_fold.js`). Every other record leaves the
 * folds as they are. Throws a `JournalProjectionError` for a merge record whose
 * node has no merge rule.
 * @param {Map<string, MergeFold>} folds
 * @param {import("../records").JournalRecord} record
 * @param {MergeOf} mergeOf
 * @returns {boolean} whether the record was a merge record
 */
function admitIntoFolds(folds, record, mergeOf) {
    if (isDeleteEvent(record)) {
        if (mergeOf(record.node) !== undefined) {
            const nodeKeyString = nodeKeyToCanonicalString(record.node);
            admitMergeDelete(foldOf(folds, nodeKeyString), { id: record.id, authorityTime: record.authorityTime });
        }
        return false;
    }
    if (!isMergeEvent(record)) {
        return false;
    }
    const nodeKeyString = nodeKeyToCanonicalString(record.node);
    if (mergeOf(record.node) === undefined) {
        throw makeJournalProjectionError("a merge record names a node without a merge rule", nodeKeyString);
    }
    admitMergeRecord(foldOf(folds, nodeKeyString), record);
    return true;
}

/**
 * The fold of every merge node the retained journal mentions.
 * @param {JournalSource} source
 * @param {MergeOf} mergeOf
 * @returns {Promise<{folds: Map<string, MergeFold>} | {error: JournalError}>}
 */
async function foldMergeRecords(source, mergeOf) {
    /** @type {Map<string, MergeFold>} */
    const folds = new Map();
    /** @type {JournalError | undefined} */
    let refused;
    const failure = await streamEveryRecord(source, (record) => {
        if (refused !== undefined) {
            return;
        }
        try {
            admitIntoFolds(folds, record, mergeOf);
        } catch (error) {
            if (!isJournalProjectionError(error)) {
                throw error;
            }
            refused = error;
        }
    });
    if (failure !== undefined) {
        return { error: failure };
    }
    if (refused !== undefined) {
        return { error: refused };
    }
    return { folds };
}

module.exports = {
    admitIntoFolds,
    foldMergeRecords,
};
