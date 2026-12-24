/**
 * The merge records of a Journal-aware migration
 * (`incremental-graph-journal-migrations.md` §15a).
 *
 * A node with a merge operator (`journal/merge_operator.js`) has the fold of its
 * merge records as its value, over its selected `ValueEvent`'s payload. A database
 * written before merge operators existed holds such a node's value only in that
 * payload, so two devices which each wrote a whole list keep only the list with the
 * greater authority once they meet. M1 therefore authors, for every target-present
 * merge node whose merge records do not already hold its target value, one
 * `MergeEvent(reason="migration")` putting what they lack and removing what the
 * target lacks. Each device that upgrades puts every element it holds, so the first
 * synchronization after both have upgraded keeps both devices' elements. A
 * migration record ranks below every ordinary merge record, so a device that
 * upgrades late does not undo what an earlier-upgraded device changed since.
 */

const {
    admitIntoFolds,
    currentMergeEntries,
    makeJournalPublicationError,
    mergeChangeToward,
    mergeOperatorOf,
    nodeKeyToCanonicalString,
} = require("./journal");
const { deserializeNodeKey, ReplicaStateInvariantError } = require("./database");

/** @typedef {import('./journal/migration_emission').MigrationIntent} MigrationIntent */
/** @typedef {import('./database/types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('./migration_storage').Decision} Decision */

/**
 * One target-present node with a merge operator, with the value and modification
 * time the cutover wrote into the target graph state.
 * @typedef {object} MigrationMergeTarget
 * @property {import('./database/node_key').NodeKey} node
 * @property {import('./database/types').ComputedValue} value
 * @property {string} modifiedAt
 */

/**
 * The `migrate-merge` intents of one migration: for every target-present merge
 * node whose fold over the converted history does not hold its target value, the
 * change which makes it hold that value (`incremental-graph-journal-migrations.md`
 * §15a). The fold is built from every carried record, so it counts exactly the
 * merge records the converted history retains above the node's last delete.
 * @param {{values(): Iterable<ReadonlyArray<import('./journal/records').JournalRecord>>}} carried
 * @param {ReadonlyArray<MigrationMergeTarget>} mergeTargets
 * @returns {Array<MigrationIntent>}
 */
function mergeIntentsOf(carried, mergeTargets) {
    if (mergeTargets.length === 0) {
        return [];
    }
    /** @type {Map<string, import('./journal/merge_fold').MergeFold>} */
    const folds = new Map();
    for (const records of carried.values()) {
        for (const record of records) {
            admitIntoFolds(folds, record);
        }
    }
    /** @type {Array<MigrationIntent>} */
    const intents = [];
    for (const target of mergeTargets) {
        const operator = mergeOperatorOf(target.node);
        if (operator === undefined) {
            throw makeJournalPublicationError(
                "a migration merge target names a node without a merge operator: " +
                    nodeKeyToCanonicalString(target.node)
            );
        }
        // The change is taken against the merge records alone, not the head's payload:
        // every device that upgrades puts every element it holds, so two devices'
        // pre-upgrade entries both survive the synchronization that meets them.
        // The record is of the legacy rank (`journal/merge_fold.js`), below every
        // ordinary merge record, so it restates this device's old data without
        // undoing an edit, delete or restore another device made after upgrading
        // earlier. The keys it names have no ordinary winner here: the target value
        // is the node's current value, which already agrees with every key an
        // ordinary record decides.
        const fold = folds.get(nodeKeyToCanonicalString(target.node));
        const change = mergeChangeToward(currentMergeEntries(fold, operator, undefined), operator, target.value);
        if (change !== undefined) {
            intents.push({ kind: "migrate-merge", node: target.node, change, modifiedAt: target.modifiedAt });
        }
    }
    return intents;
}

/**
 * The target-present nodes with a merge operator, with the value and modification
 * time the cutover just wrote into the target graph state, which M1's merge
 * records make their folds hold.
 * @param {import('./database/root_database').SchemaStorage} toStorage
 * @param {Map<NodeIdentifier, Decision>} decisions
 * @param {import('./database/identifier_lookup').IdentifierLookup} targetLookup
 * @returns {Promise<Array<MigrationMergeTarget>>}
 */
async function readMergeTargets(toStorage, decisions, targetLookup) {
    /** @type {Array<MigrationMergeTarget>} */
    const targets = [];
    for (const [identifier, decision] of decisions) {
        const keyString = targetLookup.idToKey.get(String(identifier));
        if (decision.kind === "delete" || keyString === undefined) {
            continue;
        }
        const node = deserializeNodeKey(keyString);
        if (mergeOperatorOf(node) === undefined) {
            continue;
        }
        const value = await toStorage.values.get(identifier);
        const timestamps = await toStorage.timestamps.get(identifier);
        if (value === undefined || timestamps === undefined) {
            throw new ReplicaStateInvariantError(
                "migration merge target", "has no value or timestamps in the target replica", String(keyString)
            );
        }
        targets.push({ node, value, modifiedAt: timestamps.modifiedAt });
    }
    return targets;
}

module.exports = {
    mergeIntentsOf,
    readMergeTargets,
};
