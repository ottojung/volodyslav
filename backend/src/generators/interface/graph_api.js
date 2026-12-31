/**
 * Graph-facing API methods for the generators interface.
 */

const { serialize } = require("../../event");
const { withGraph } = require("./graph_access");
const { pullNode } = require("./domain_queries");
const { isStorageFullError } = require("../../storage_full");

/** @typedef {import('./types').GeneratorsCapabilities} GeneratorsCapabilities */
/** @typedef {import('../incremental_graph').IncrementalGraph} IncrementalGraph */

// Every operation obtains the graph through withGraph(), so it waits for a
// synchronization rather than running against the graph it closes. Within one
// graph, invalidation and the follow-up pull run under their own phase locks.

/**
 * @typedef {object} InterfaceGraphAccess
 * @property {() => GeneratorsCapabilities} _getCapabilities - Returns the capabilities object.
 * @property {() => Promise<IncrementalGraph>} ensureInitialized
 * @property {() => IncrementalGraph} _requireInitializedGraph
 * @property {import('../individual/config/wrapper').ConfigBox | null} _configBox
 * @property {import('../individual/diary_most_important_info_summary/wrapper').DiarySummaryBox | null} _diarySummaryBox
 * @property {import('../individual/ontology/wrapper').OntologyBox | null} _ontologyBox
 */

/**
 * Give a node the value the user set, through its box: the box is filled first, so
 * whichever pull recomputes the node after the invalidation writes that value.
 *
 * A save whose failure `isStorageFullError` recognises, a full storage's refusal, sets
 * the box back to `neverSet` when it still holds this save's value, so the next pull
 * computes the node from what is stored, the last value that committed, and never from
 * a value that was never saved. A box another save filled meanwhile is left as that save
 * made it. Any other failure leaves the value in the box, so a later pull may still write
 * it; on Node, where no write is refused for want of space, that is every failure.
 * @template T
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {string} name
 * @param {() => { value: T } | null} boxOf - The node's box, which the graph's initialization makes.
 * @param {T} value
 * @param {T} neverSet - What the box holds before any save, for which the node's computor keeps the stored value.
 * @returns {Promise<void>}
 */
async function writeBoxedNode(interfaceInstance, name, boxOf, value, neverSet) {
    await withGraph(interfaceInstance, async (graph) => {
        const box = boxOf();
        if (box === null) {
            throw new Error(`Impossible: expected the box of ${name} to be initialized`);
        }
        box.value = value;
        try {
            await graph.invalidate(name);
            await graph.pullUserValue(name);
        } catch (error) {
            if (isStorageFullError(error) && box.value === value) box.value = neverSet;
            throw error;
        }
    });
}

/**
 * Merge entries into `all_events`: each is added, or replaces the entry with its
 * id. One graph merge, so it is one change on the Journal, never the whole list.
 * No entries is no change, and returns without touching the graph.
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {Array<import('../../event').Event>} entries
 * @returns {Promise<void>}
 */
async function internalMergeEntries(interfaceInstance, entries) {
    if (entries.length === 0) {
        // Nothing to merge: no graph access, so no initialization either.
        return;
    }
    const capabilities = interfaceInstance._getCapabilities();
    const put = entries.map((entry) => serialize(capabilities, entry));
    await withGraph(interfaceInstance, (graph) => graph.merge("all_events", { put, remove: [] }));
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {import('../../config/structure').Config | null} config
 * @returns {Promise<void>}
 */
async function internalSetConfig(interfaceInstance, config) {
    await writeBoxedNode(interfaceInstance, "config", () => interfaceInstance._configBox, config, null);
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {import('../../generators/incremental_graph/database/types').DiaryMostImportantInfoSummaryEntry} value
 * @returns {Promise<void>}
 */
async function internalSetDiarySummary(interfaceInstance, value) {
    await writeBoxedNode(interfaceInstance, "diary_most_important_info_summary", () => interfaceInstance._diarySummaryBox, value, "never-set");
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {import('../../ontology/structure').Ontology | null} ontology
 * @returns {Promise<void>}
 */
async function internalSetOntology(interfaceInstance, ontology) {
    await writeBoxedNode(interfaceInstance, "ontology", () => interfaceInstance._ontologyBox, ontology, null);
}

/**
 * Change the set of deleted entry ids: one graph merge putting `deletedIds` and
 * removing `restoredIds`. No ids is no change, and returns without touching the
 * graph.
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {Array<string>} deletedIds
 * @param {Array<string>} restoredIds
 * @returns {Promise<void>}
 */
async function internalChangeDeletedEntryIds(interfaceInstance, deletedIds, restoredIds) {
    if (deletedIds.length === 0 && restoredIds.length === 0) {
        // Nothing to change: no graph access, so no initialization either.
        return;
    }
    await withGraph(interfaceInstance, (graph) =>
        graph.merge("deleted_entries", { put: deletedIds, remove: restoredIds })
    );
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @returns {Array<import('../incremental_graph/types').CompiledNode>}
 */
function internalGetSchemas(interfaceInstance) {
    return interfaceInstance._requireInitializedGraph().getSchemas();
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {string} head
 * @returns {import('../incremental_graph/types').CompiledNode | null}
 */
function internalGetSchemaByHead(interfaceInstance, head) {
    return interfaceInstance._requireInitializedGraph().getSchemaByHead(head);
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @returns {Promise<Array<[string, Array<import('../incremental_graph/types').ConstValue>]>>}
 */
async function internalListMaterializedNodes(interfaceInstance) {
    return await withGraph(interfaceInstance, (graph) => graph.listMaterializedNodes());
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {string} head
 * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
 * @returns {Promise<import('../incremental_graph/types').FreshnessStatus>}
 */
async function internalGetFreshness(interfaceInstance, head, args = []) {
    return await withGraph(interfaceInstance, (graph) => graph.getFreshness(head, args));
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {string} head
 * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
 * @returns {Promise<import('../incremental_graph/types').ComputedValue | undefined>}
 */
async function internalGetValue(interfaceInstance, head, args = []) {
    return await withGraph(interfaceInstance, (graph) => graph.getValue(head, args));
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {string} head
 * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
 * @returns {Promise<import('../incremental_graph/types').ComputedValue>}
 */
async function internalPullGraphNode(interfaceInstance, head, args = []) {
    return await pullNode(interfaceInstance, head, args);
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {string} head
 * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
 * @returns {Promise<void>}
 */
async function internalInvalidateGraphNode(interfaceInstance, head, args = []) {
    return await withGraph(interfaceInstance, (graph) => graph.invalidate(head, args));
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {string} head
 * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
 * @returns {Promise<import('../../datetime').DateTime>}
 */
async function internalGetCreationTime(interfaceInstance, head, args = []) {
    return await withGraph(interfaceInstance, (graph) => graph.getCreationTime(head, args));
}

/**
 * @param {InterfaceGraphAccess} interfaceInstance
 * @param {string} head
 * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
 * @returns {Promise<import('../../datetime').DateTime>}
 */
async function internalGetModificationTime(interfaceInstance, head, args = []) {
    return await withGraph(interfaceInstance, (graph) => graph.getModificationTime(head, args));
}

module.exports = {
    internalGetFreshness,
    internalGetSchemaByHead,
    internalGetSchemas,
    internalGetValue,
    internalListMaterializedNodes,
    internalGetCreationTime,
    internalGetModificationTime,
    internalInvalidateGraphNode,
    internalPullGraphNode,
    internalSetConfig,
    internalSetDiarySummary,
    internalSetOntology,
    internalChangeDeletedEntryIds,
    internalMergeEntries,
};
