/**
 * The merge records of a Journal-aware migration
 * (`incremental-graph-journal-migrations.md` §15a).
 *
 * A node with a merge operator (`journal/merge_operator.js`) has the fold of its
 * merge records as its value, over its selected `ValueEvent`'s payload. A database
 * written before merge operators existed holds such a node's value only in that
 * payload, so two devices which each wrote a whole list keep only the list with the
 * greater authority once they meet. M1 therefore authors, for every target-present
 * merge node whose merge records do not already hold its target value, the change
 * putting what they lack and removing what the target lacks, as up to two
 * `MergeEvent`s:
 *
 * - the keys no ordinary merge record decides, restated as
 *   `MergeEvent(reason="bootstrap")`. On a database written before merge records
 *   this is every key: each device that upgrades puts every element it holds, so
 *   the first synchronization after both have upgraded keeps both devices'
 *   elements, and the record ranks below every ordinary merge record, so a device
 *   that upgrades late does not undo what an earlier-upgraded device changed since;
 * - the keys an ordinary merge record decides and the migration changes, as
 *   `MergeEvent(reason="migration")`, of the ordinary rank. Only a migration which
 *   rewrites what the node holds (a later entry-format migration, say) authors
 *   it, and with the greatest authority it wins those keys, so the migrated graph
 *   equals its Journal.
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
 * Split a canonical change into the part naming keys an ordinary merge record
 * decides (`migration`, the ordinary rank) and the rest (`bootstrap`, the legacy
 * rank), leaving out a part which names no key. Each part is canonical.
 * @param {import('./journal/merge_operator').MergeOperator} operator
 * @param {import('./journal/merge_operator').MergeChange} change
 * @param {(key: string) => boolean} decidedByOrdinary
 * @returns {Array<["migration" | "bootstrap", import('./journal/merge_operator').MergeChange]>}
 */
function splitMergeChange(operator, change, decidedByOrdinary) {
    /** @type {{put: import('./journal/merge_operator').MergeElement[], remove: string[]}} */
    const ordinary = { put: [], remove: [] };
    /** @type {{put: import('./journal/merge_operator').MergeElement[], remove: string[]}} */
    const legacy = { put: [], remove: [] };
    for (const element of change.put) {
        const key = operator.keyOf(element);
        if (key === undefined) {
            throw makeJournalPublicationError("a migration merge change puts an element its node does not hold");
        }
        (decidedByOrdinary(key) ? ordinary : legacy).put.push(element);
    }
    for (const key of change.remove) {
        (decidedByOrdinary(key) ? ordinary : legacy).remove.push(key);
    }
    /** @type {Array<["migration" | "bootstrap", import('./journal/merge_operator').MergeChange]>} */
    const parts = [];
    if (legacy.put.length > 0 || legacy.remove.length > 0) {
        parts.push(["bootstrap", legacy]);
    }
    if (ordinary.put.length > 0 || ordinary.remove.length > 0) {
        parts.push(["migration", ordinary]);
    }
    return parts;
}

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
        const fold = folds.get(nodeKeyToCanonicalString(target.node));
        const change = mergeChangeToward(currentMergeEntries(fold, operator, undefined), operator, target.value);
        if (change === undefined) {
            continue;
        }
        // Each key's change keeps the rank of what it replaces. A key no ordinary
        // merge record decides is restated at the legacy rank (`bootstrap`), below
        // every ordinary record, so a device which upgrades late restates its old
        // data without undoing an edit, delete or restore another device made after
        // upgrading earlier. A key an ordinary record decides is changed only by a
        // migration that rewrites it (a later entry-format migration, say), and
        // that change is the migration's own, so it is authored at the ordinary
        // rank (`migration`) and, with the greatest authority, wins the key.
        const ordinary = fold === undefined ? new Map() : fold.entries;
        const parts = splitMergeChange(operator, change, (key) => ordinary.has(key));
        for (const [reason, part] of parts) {
            intents.push({ kind: "migrate-merge", node: target.node, change: part, modifiedAt: target.modifiedAt, reason });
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
