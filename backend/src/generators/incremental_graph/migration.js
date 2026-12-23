
// This file contains the current migration callback.

const { serializeNodeKey, stringToNodeName } = require("./database");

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
 * Keep `deleted_entries`, or create it with no deleted entries when the source
 * database has none yet.
 *
 * Every node that shows entries takes `deleted_entries` as an input, so a kept
 * dependent requires it to be present in the target.
 *
 * @param {MigrationStorage} storage - The migration storage instance
 * @returns {Promise<boolean>} True when the node was created by this migration.
 */
async function keepOrCreateDeletedEntries(storage) {
    if (await keepNodeType("deleted_entries", storage) > 0) {
        return false;
    }
    await storage.create(
        serializeNodeKey({ head: stringToNodeName("deleted_entries"), args: [] }),
        async () => ({ type: "deleted_entries", ids: [] }),
        "up-to-date"
    );
    return true;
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
        await keepNodeType("all_events", storage);
        const createdDeletedEntries = await keepOrCreateDeletedEntries(storage);
        // These read `deleted_entries`. When it is new, their stored values were
        // computed without it, so they are recomputed on their next pull. A plain
        // keep is not enough here: it validates the node against the inputs it
        // still has, and a canonical bootstrap then refuses that partial basis.
        const keepOrInvalidateReader = createdDeletedEntries ? invalidateNodeType : keepNodeType;
        await keepOrInvalidateReader("sorted_events_descending", storage);
        await keepNodeType("sorted_events_ascending", storage);
        await keepNodeType("last_entries", storage);
        await keepNodeType("first_entries", storage);
        await keepOrInvalidateReader("events_count", storage);
        await keepNodeType("config", storage);
        await keepOrInvalidateReader("meta_events", storage);
        await keepOrInvalidateReader("event_context", storage);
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
