
// This file contains the current migration callback.

const { serializeNodeKey, stringToNodeName } = require("./database");
const { isInMergeOrder, mergeOperatorOf } = require("./journal");

/**
 * @typedef {import('../interface/types').GeneratorsCapabilities} GeneratorsCapabilities
 */

/**
 * @typedef {import('./migration_storage').MigrationStorage} MigrationStorage
 */

/**
 * @typedef {import('./database/types').NodeIdentifier} NodeIdentifier
 */

/**
 * A migration callback that keeps all nodes of a certain type.
 *
 * @param {string} nodeName - The name of the node type to keep (e.g., "meta_events")
 * @param {MigrationStorage} storage - The migration storage instance
 * @returns {Promise<number>} How many nodes of that type were kept.
 */
async function keepNodeType(nodeName, storage) {
    const nodeNameTyped = stringToNodeName(nodeName);
    const nodeKeys = storage.listMaterializedNodes();
    let kept = 0;
    for await (const nodeKey of nodeKeys) {
        const resolved = await storage.resolveNodeKey(nodeKey);
        if (resolved !== undefined && resolved.head === nodeNameTyped) {
            await storage.keep(nodeKey);
            kept += 1;
        }
    }
    return kept;
}

/**
 * Keep every node of a type which has a merge operator (`all_events`,
 * `deleted_entries`), and tell whether any of them stores its elements in an order
 * other than its operator's.
 *
 * The migration of a kept merge node authors the merge record which makes its
 * value the fold of merge records, and that fold holds the elements in the
 * operator's order: entries by date then id, ids ascending. A database written
 * before merge operators existed stores them in the order they were added, so a
 * reader whose value depends on that order has to be recomputed.
 *
 * @param {string} nodeName - The node type to keep.
 * @param {MigrationStorage} storage - The migration storage instance
 * @returns {Promise<{kept: number, reordered: boolean}>}
 */
async function keepMergeNodeType(nodeName, storage) {
    const nodeNameTyped = stringToNodeName(nodeName);
    let kept = 0;
    let reordered = false;
    for await (const nodeKey of storage.listMaterializedNodes()) {
        const resolved = await storage.resolveNodeKey(nodeKey);
        if (resolved === undefined || resolved.head !== nodeNameTyped) {
            continue;
        }
        await storage.keep(nodeKey);
        kept += 1;
        const operator = mergeOperatorOf(resolved);
        if (operator === undefined) {
            continue;
        }
        const value = await storage.get(nodeKey);
        if (!isComputedValueOf(value, nodeName) || !isInMergeOrder(operator, value)) {
            reordered = true;
        }
    }
    return { kept, reordered };
}

/**
 * Is a stored previous-version value a value of the named node type?
 * @param {unknown} value
 * @param {string} nodeName
 * @returns {value is import('./database/types').ComputedValue}
 */
function isComputedValueOf(value, nodeName) {
    return typeof value === "object" && value !== null && "type" in value && value.type === nodeName;
}

/**
 * Keep `deleted_entries`, or create it with no deleted entries when the source
 * database has none yet.
 *
 * Every node that shows entries takes `deleted_entries` as an input, so a kept
 * dependent requires it to be present in the target.
 *
 * @param {MigrationStorage} storage - The migration storage instance
 * @returns {Promise<{created: boolean, reordered: boolean}>} Whether the node
 *   was created by this migration, and whether its kept value changes order.
 */
async function keepOrCreateDeletedEntries(storage) {
    const kept = await keepMergeNodeType("deleted_entries", storage);
    if (kept.kept > 0) {
        return { created: false, reordered: kept.reordered };
    }
    await storage.create(
        serializeNodeKey({ head: stringToNodeName("deleted_entries"), args: [] }),
        async () => ({ type: "deleted_entries", ids: [] }),
        "up-to-date"
    );
    return { created: true, reordered: false };
}

/**
 * A migration callback that invalidates all nodes of a certain type: each keeps
 * its value but must be recomputed or revalidated on its next pull.
 *
 * @param {string} nodeName - The name of the node type to invalidate
 * @param {MigrationStorage} storage - The migration storage instance
 * @returns {Promise<void>}
 */
async function invalidateNodeType(nodeName, storage) {
    const nodeNameTyped = stringToNodeName(nodeName);
    const nodeKeys = storage.listMaterializedNodes();
    for await (const nodeKey of nodeKeys) {
        const resolved = await storage.resolveNodeKey(nodeKey);
        if (resolved !== undefined && resolved.head === nodeNameTyped) {
            await storage.invalidate(nodeKey);
        }
    }
}

/**
 * A migration callback that deletes all nodes of a certain type.
 *
 * @param {string} nodeName - The name of the node type to delete (e.g., "meta_events")
 * @param {MigrationStorage} storage - The migration storage instance
 * @returns {Promise<void>}
 */
async function deleteNodeType(nodeName, storage) {
    const nodeNameTyped = stringToNodeName(nodeName);
    const nodeKeys = storage.listMaterializedNodes();
    for await (const nodeKey of nodeKeys) {
        const resolved = await storage.resolveNodeKey(nodeKey);
        if (resolved !== undefined && resolved.head === nodeNameTyped) {
            await storage.delete(nodeKey);
        }
    }
}

/**
 * @param {GeneratorsCapabilities} capabilities
 * @returns {function(MigrationStorage): Promise<void>}
 */
function migrationCallback(capabilities) {
    return async (storage) => {
        capabilities.logger.logInfo({}, "Migration tries to keep everything.");
        const allEvents = await keepMergeNodeType("all_events", storage);
        const deletedEntries = await keepOrCreateDeletedEntries(storage);
        // These read `deleted_entries`. When it is new, their stored values were
        // computed without it, so they are recomputed on their next pull. A plain
        // keep is not enough here: it validates the node against the inputs it
        // still has, and a canonical bootstrap then refuses that partial basis.
        // They also read `all_events`: when a kept merge node's elements change
        // order, a value computed from the old order may differ (a stable sort
        // keeps equal dates in input order, a context lists entries in it), so
        // they are recomputed too. Their dependents are kept, so a reader that
        // recomputes to the value it had (an Unchanged result) leaves them valid.
        // `event` finds its entry by id, so the order cannot change its value.
        const reordered = allEvents.reordered || deletedEntries.reordered;
        const changedInputs = deletedEntries.created || reordered;
        const keepOrInvalidateReader = changedInputs ? invalidateNodeType : keepNodeType;
        await keepOrInvalidateReader("sorted_events_descending", storage);
        await keepNodeType("sorted_events_ascending", storage);
        await keepNodeType("last_entries", storage);
        await keepNodeType("first_entries", storage);
        await keepOrInvalidateReader("events_count", storage);
        await keepNodeType("config", storage);
        await keepOrInvalidateReader("meta_events", storage);
        // `event_context` reads only `meta_events`, so it is recomputed only when
        // `deleted_entries` is new, as before; a reordering reaches it through
        // `meta_events`, whose recomputation is Unchanged when only order moved.
        await (deletedEntries.created ? invalidateNodeType : keepNodeType)("event_context", storage);
        await keepNodeType("event", storage);
        await keepOrInvalidateReader("basic_context", storage);
        await keepNodeType("calories", storage);
        await keepNodeType("event_transcription", storage);
        await keepNodeType("transcription", storage);
        await keepNodeType("event_audios_list", storage);
        await keepNodeType("diary_most_important_info_summary", storage);
        await keepNodeType("entry_description", storage);
        await keepNodeType("ontology", storage);
    };
}

/**
 * Deletes all node values.
 * @param {GeneratorsCapabilities} capabilities
 * @param {MigrationStorage} storage
 * @returns {Promise<void>}
 */
async function deleteAllCallback(capabilities, storage) {
    // A conservative approach.
    // The effect is that all computed values will be invalidated.
    capabilities.logger.logInfo({}, "Migration: deleting all node values");
    for await (const nodeKey of storage.listMaterializedNodes()) {
        await storage.delete(nodeKey);
    }
}

module.exports = {
    deleteAllCallback,
    migrationCallback,
    keepNodeType,
    invalidateNodeType,
    deleteNodeType,
};
