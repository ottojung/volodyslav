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
    authorityCompare,
    changeToward,
    isDeleteEvent,
    isMergeEvent,
    isValueEvent,
    makeJournalPublicationError,
    mergeStampAbove,
    mergeStampOf,
    mergeStateOf,
    nodeKeyToCanonicalString,
} = require("./journal");
const { deserializeNodeKey, ReplicaStateInvariantError } = require("./database");
const { forEachRetainedRecord } = require("./journal_store");

/** @typedef {import('./journal/migration_emission').MigrationIntent} MigrationIntent */
/** @typedef {import('./journal/oracle/record_source').JournalSource} JournalSource */
/** @typedef {import('./journal/records').ValueEvent | import('./journal/records').DeleteEvent} HeadRecord */
/** @typedef {import('./journal').MergeFold} MergeFold */
/** @typedef {import('./journal').MergeStamp} MergeStamp */
/** @typedef {import('./journal').JsonValue} JsonValue */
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
 * @property {(nodeKeyString: string) => Promise<JsonValue | undefined>} preserved - The
 *   value the cutover wrote for a target-present node whose occurrence the migration
 *   keeps (`keep` or `invalidate`), so that no M1 `ValueEvent` restates it; undefined
 *   for every other node.
 */

/**
 * The selected head (the greatest-authority `ValueEvent` or `DeleteEvent`) of each
 * of some nodes in the converted history.
 * @param {JournalSource} carried
 * @param {Set<string>} keys
 * @returns {Promise<Map<string, HeadRecord>>}
 */
async function headsOf(carried, keys) {
    /** @type {Map<string, HeadRecord>} */
    const heads = new Map();
    if (keys.size === 0) {
        return heads;
    }
    const unread = await forEachRetainedRecord(carried, (record) => {
        if (!isValueEvent(record) && !isDeleteEvent(record)) {
            return undefined;
        }
        const nodeKeyString = nodeKeyToCanonicalString(record.node);
        const head = heads.get(nodeKeyString);
        if (keys.has(nodeKeyString) && (head === undefined || authorityCompare(record, head) > 0)) {
            heads.set(nodeKeyString, record);
        }
        return undefined;
    });
    if (unread !== undefined) {
        throw unread;
    }
    return heads;
}

/**
 * Refuse a migration which keeps the occurrence of a node that the target schema
 * gives no merge rule, but that has merge records, unless the node's selected
 * `ValueEvent` carries exactly the value the cutover kept (as JSON). Without a rule
 * the node replays as that `ValueEvent`'s payload (`journal/merge_fold.js`), while
 * under its old rule every merge record above its last delete counted, whatever the
 * head's authority: a head outranking every merge record (one a reset wrote to fix
 * the node's identity, say) still need not hold the node's value. Such a migration
 * has to replace the node's value (an M1 `ValueEvent` outranks every carried
 * record) or delete it. A node the migration replaces, creates or deletes, or one
 * of a removed family, is not asked about: its head is M1's or its history is
 * carried as it is.
 * @param {ReadonlyArray<[string, JsonValue]>} asked - The kept nodes with merge
 *   records and no target rule, with the value the cutover kept.
 * @param {Map<string, HeadRecord>} heads
 */
function refuseUnruledPreservedMerges(asked, heads) {
    for (const [nodeKeyString, kept] of asked) {
        const head = heads.get(nodeKeyString);
        if (head === undefined || !isValueEvent(head) || JSON.stringify(head.payload) !== JSON.stringify(kept)) {
            throw makeJournalPublicationError(
                "a migration keeps " + nodeKeyString + ", whose merge records decide its value, but the target " +
                    "schema gives it no merge rule: the migration has to replace its value or delete it"
            );
        }
    }
}

/**
 * The payload and stamp of the head a target merge node has once M1 is published:
 * the M1 `ValueEvent` a `create` or `replace` authors, stamped as M1 stamps it,
 * above every converted record; otherwise the converted history's selected
 * `ValueEvent`.
 * @param {JsonValue | undefined} produced - The M1 `ValueEvent`'s payload, if any.
 * @param {HeadRecord | undefined} carriedHead
 * @param {ReadonlyArray<MergeStamp>} stamps - The stamps of the node's live merges.
 * @returns {{payload: JsonValue, stamp: MergeStamp} | undefined}
 */
function targetHeadOf(produced, carriedHead, stamps) {
    if (produced !== undefined) {
        return { payload: produced, stamp: mergeStampAbove(stamps, "bootstrap") };
    }
    if (carriedHead !== undefined && isValueEvent(carriedHead)) {
        return { payload: carriedHead.payload, stamp: mergeStampOf(carriedHead, "bootstrap") };
    }
    return undefined;
}

/**
 * The `migrate-merge` intents of one migration: for every target-present merge
 * node whose merge records over the converted history do not make its target
 * value, the changes which make it (`incremental-graph-journal-migrations.md`
 * §15a). The fold is built from every carried record, so it counts exactly the
 * merge records the converted history retains above the node's last delete.
 *
 * The restatement `L` is taken against the merge records alone, and the ordinary
 * change `O` against the state replay holds once M1 is published: those records,
 * the head's payload restated and `L`. `L` and the M1 head are stamped here with
 * stamps that order against every stamp of that state as their records will
 * (`mergeStampAbove`), which by the merge rule laws (1, 2 and 4) is what makes the
 * node hold its target value.
 * @param {JournalSource} carried
 * @param {MigrationMerges} merges
 * @param {ReadonlyArray<MigrationIntent>} [produced] - M1's value/absence intents,
 *   whose `migrate-value` intents give a created or replaced node its head.
 * @returns {Promise<Array<MigrationIntent>>}
 */
async function mergeIntentsOf(carried, merges, produced = []) {
    /** @type {Map<string, MergeFold>} */
    const folds = new Map();
    /** @type {Set<string>} */
    const unruled = new Set();
    const unread = await forEachRetainedRecord(carried, (record) => {
        admitIntoFolds(folds, record, merges.mergeOf);
        if (isMergeEvent(record) && merges.mergeOf(record.node) === undefined) {
            unruled.add(nodeKeyToCanonicalString(record.node));
        }
        return undefined;
    });
    if (unread !== undefined) {
        throw unread;
    }
    /** @type {Array<[string, JsonValue]>} */
    const asked = [];
    for (const nodeKeyString of unruled) {
        const kept = await merges.preserved(nodeKeyString);
        if (kept !== undefined) {
            asked.push([nodeKeyString, kept]);
        }
    }
    const heads = await headsOf(carried, new Set([
        ...asked.map(([nodeKeyString]) => nodeKeyString),
        ...merges.targets.map((target) => nodeKeyToCanonicalString(target.node)),
    ]));
    refuseUnruledPreservedMerges(asked, heads);
    /** @type {Map<string, JsonValue>} */
    const producedPayloads = new Map();
    for (const intent of produced) {
        if (intent.kind === "migrate-value") {
            producedPayloads.set(nodeKeyToCanonicalString(intent.node), intent.payload);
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
        // The restatement is taken against the merge records alone, not the head's
        // payload: every device that upgrades restates the whole value it holds, so two
        // devices' pre-upgrade values both survive the synchronization that meets them.
        const fold = folds.get(nodeKeyString);
        const state = mergeStateOf(fold, merge, nodeKeyString);
        const stamps = fold === undefined
            ? []
            : [...fold.merges.values()].map((admitted) => mergeStampOf(admitted.winner, admitted.reason));
        const restatement = changeToward(merge, state, target.value, nodeKeyString);
        // The ordinary change is taken against what replay will hold: the merge records,
        // the head's payload restated under them, and the restatement above both.
        let replayed = state;
        const below = [...stamps];
        const head = targetHeadOf(producedPayloads.get(nodeKeyString), heads.get(nodeKeyString), stamps);
        if (head !== undefined) {
            const base = changeToward(merge, undefined, head.payload, nodeKeyString);
            if (base !== undefined) {
                replayed = merge.admit(replayed, [{ stamp: head.stamp, change: base }]);
            }
            below.push(head.stamp);
        }
        if (restatement !== undefined) {
            replayed = merge.admit(replayed, [{ stamp: mergeStampAbove(below, "bootstrap"), change: restatement }]);
        }
        const ordinary = changeToward(merge, replayed, target.value, nodeKeyString);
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
    /** @param {string} nodeKeyString */
    const preserved = async (nodeKeyString) => {
        const identifier = targetLookup.keyToId.get(nodeKeyString);
        const decision = identifier === undefined ? undefined : decisions.get(identifier);
        if (identifier === undefined || decision === undefined ||
            (decision.kind !== "keep" && decision.kind !== "invalidate")) {
            return undefined;
        }
        const value = await toStorage.values.get(identifier);
        if (value === undefined) {
            throw new ReplicaStateInvariantError(
                "kept migration node", "has no value in the target replica", nodeKeyString
            );
        }
        return value;
    };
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
    return { mergeOf, targets, preserved };
}

module.exports = {
    mergeIntentsOf,
    readMergeTargets,
};
