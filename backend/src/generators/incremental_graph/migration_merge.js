/**
 * The merge records of a Journal-aware migration
 * (`incremental-graph-journal-migrations.md` §15a).
 *
 * A node with a merge rule (`journal/merge_contract.js`) has as its value what its
 * rule makes of its merge records, over its selected `ValueEvent`'s payload. A
 * database written before the node had merge records holds its value only in that
 * payload, so two devices which each wrote a whole value keep only the one with the
 * greater authority once they meet. M1 therefore authors, for every target-present
 * merge node whose merge records do not already make its target value, the changes
 * which make it, as up to two `MergeEvent`s, asking the rule for each:
 *
 * - `L = toward(S, target)` for the state `S` of the merge records alone, restated
 *   as `MergeEvent(reason="bootstrap")`. On a database written before merge records
 *   `S` holds nothing and `L` restates the whole value, so the first
 *   synchronization after two devices have upgraded keeps what both held; and the
 *   restatement is stamped below every ordinary change, so a device that upgrades
 *   late does not undo what an earlier-upgraded device changed since;
 * - `O = toward(S + L, target)` for the state holding `S` and that restatement, as
 *   `MergeEvent(reason="migration")`, an ordinary change. It is left only where an
 *   ordinary record decides the value and the restatement could not change it,
 *   which only a migration that rewrites what the node holds (a later entry-format
 *   migration, say) authors; with the greatest authority it wins there, so the
 *   migrated graph equals its Journal.
 */

const {
    admitIntoFolds,
    makeJournalPublicationError,
    mergeStampAbove,
    mergeStampOf,
    mergeStateOf,
    nodeKeyToCanonicalString,
} = require("./journal");
const { deserializeNodeKey, ReplicaStateInvariantError } = require("./database");

/** @typedef {import('./journal/migration_emission').MigrationIntent} MigrationIntent */
/** @typedef {import('./journal').MergeOf} MergeOf */
/** @typedef {import('./database/types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('./migration_storage').Decision} Decision */

/**
 * One target-present node with a merge rule, with the value and modification time
 * the cutover wrote into the target graph state.
 * @typedef {object} MigrationMergeTarget
 * @property {import('./database/node_key').NodeKey} node
 * @property {import('./database/types').ComputedValue} value
 * @property {string} modifiedAt
 */

/**
 * The target-present merge nodes of one migration, with the target schema's merge
 * rules.
 * @typedef {object} MigrationMerges
 * @property {MergeOf} mergeOf
 * @property {ReadonlyArray<MigrationMergeTarget>} targets
 */

/**
 * The `migrate-merge` intents of one migration: for every target-present merge
 * node whose merge records over the converted history do not make its target
 * value, the changes which make it (`incremental-graph-journal-migrations.md`
 * §15a). The fold is built from every carried record, so it counts exactly the
 * merge records the converted history retains above the node's last delete.
 * @param {{values(): Iterable<ReadonlyArray<import('./journal/records').JournalRecord>>}} carried
 * @param {MigrationMerges} merges
 * @returns {Array<MigrationIntent>}
 */
function mergeIntentsOf(carried, merges) {
    if (merges.targets.length === 0) {
        return [];
    }
    /** @type {Map<string, import('./journal').MergeFold>} */
    const folds = new Map();
    for (const records of carried.values()) {
        for (const record of records) {
            admitIntoFolds(folds, record, merges.mergeOf);
        }
    }
    /** @type {Array<MigrationIntent>} */
    const intents = [];
    for (const target of merges.targets) {
        const nodeKeyString = nodeKeyToCanonicalString(target.node);
        const merge = merges.mergeOf(target.node);
        if (merge === undefined) {
            throw makeJournalPublicationError(
                "a migration merge target names a node without a merge rule: " + nodeKeyString
            );
        }
        // The changes are taken against the merge records alone, not the head's payload:
        // every device that upgrades restates the whole value it holds, so two devices'
        // pre-upgrade values both survive the synchronization that meets them.
        const fold = folds.get(nodeKeyString);
        const state = mergeStateOf(fold, merge, nodeKeyString);
        const stamps = fold === undefined
            ? []
            : [...fold.merges.values()].map((admitted) => mergeStampOf(admitted.winner, admitted.reason));
        const restatement = merge.toward(state, target.value);
        const restated = restatement === undefined
            ? state
            : merge.admit(state, [{ stamp: mergeStampAbove(stamps, "bootstrap"), change: restatement }]);
        const ordinary = merge.toward(restated, target.value);
        if (restatement !== undefined) {
            intents.push({
                kind: "migrate-merge", node: target.node, change: restatement, modifiedAt: target.modifiedAt, reason: "bootstrap",
            });
        }
        if (ordinary !== undefined) {
            intents.push({
                kind: "migrate-merge", node: target.node, change: ordinary, modifiedAt: target.modifiedAt, reason: "migration",
            });
        }
    }
    return intents;
}

/**
 * The target-present nodes with a merge rule, with the value and modification
 * time the cutover just wrote into the target graph state, which M1's merge
 * records make their merge records make.
 * @param {import('./database/root_database').SchemaStorage} toStorage
 * @param {Map<NodeIdentifier, Decision>} decisions
 * @param {import('./database/identifier_lookup').IdentifierLookup} targetLookup
 * @param {MergeOf} mergeOf - The target schema's merge rule per node.
 * @returns {Promise<MigrationMerges>}
 */
async function readMergeTargets(toStorage, decisions, targetLookup, mergeOf) {
    /** @type {Array<MigrationMergeTarget>} */
    const targets = [];
    for (const [identifier, decision] of decisions) {
        const keyString = targetLookup.idToKey.get(String(identifier));
        if (decision.kind === "delete" || keyString === undefined) {
            continue;
        }
        const node = deserializeNodeKey(keyString);
        if (mergeOf(node) === undefined) {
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
    return { mergeOf, targets };
}

module.exports = {
    mergeIntentsOf,
    readMergeTargets,
};
