/**
 * The merge fold pass: the value of every node with a merge operator.
 *
 * `../merge_fold.js` defines a merge node's value as the per-key
 * greatest-authority fold of its merge records. The fold is order-independent and
 * duplicate-tolerant, so one streaming pass in any record order builds it, and
 * its working set is the size of the merge nodes' values rather than of their
 * history.
 */

const { isMergeEvent } = require("../merge_record");
const { isDeleteEvent } = require("../records");
const { mergeOperatorOf } = require("../merge_operator");
const { admitMergeDelete, admitMergeRecord, makeMergeFold } = require("../merge_fold");
const { nodeKeyToCanonicalString } = require("../basis");
const { streamEveryRecord } = require("./scan");

/** @typedef {import("../errors").AnyJournalError} JournalError */
/** @typedef {import("../merge_fold").MergeFold} MergeFold */
/** @typedef {import("./record_source").JournalSource} JournalSource */

/**
 * The fold of one node, created empty when the node has none yet.
 * @param {Map<string, MergeFold>} folds
 * @param {import("../types").NodeKey} node
 * @returns {MergeFold}
 */
function foldOf(folds, node) {
    const nodeKeyString = nodeKeyToCanonicalString(node);
    let fold = folds.get(nodeKeyString);
    if (fold === undefined) {
        fold = makeMergeFold();
        folds.set(nodeKeyString, fold);
    }
    return fold;
}

/**
 * Fold one record into the folds keyed by canonical node identity: a merge
 * record changes its node's fold, and a `DeleteEvent` of a node with a merge
 * operator raises that fold's floor (`../merge_fold.js`). Every other record
 * leaves the folds as they are.
 * @param {Map<string, MergeFold>} folds
 * @param {import("../records").JournalRecord} record
 * @returns {boolean} whether the record was a merge record
 */
function admitIntoFolds(folds, record) {
    if (isDeleteEvent(record)) {
        if (mergeOperatorOf(record.node) !== undefined) {
            admitMergeDelete(foldOf(folds, record.node), { id: record.id, authorityTime: record.authorityTime });
        }
        return false;
    }
    if (!isMergeEvent(record)) {
        return false;
    }
    const operator = mergeOperatorOf(record.node);
    if (operator === undefined) {
        throw new Error("a well-formed merge record names a node without a merge operator");
    }
    admitMergeRecord(foldOf(folds, record.node), operator, record);
    return true;
}

/**
 * The fold of every merge node the retained journal mentions.
 * @param {JournalSource} source
 * @returns {Promise<{folds: Map<string, MergeFold>} | {error: JournalError}>}
 */
async function foldMergeRecords(source) {
    /** @type {Map<string, MergeFold>} */
    const folds = new Map();
    const failure = await streamEveryRecord(source, (record) => {
        admitIntoFolds(folds, record);
    });
    if (failure !== undefined) {
        return { error: failure };
    }
    return { folds };
}

module.exports = {
    admitIntoFolds,
    foldMergeRecords,
};
