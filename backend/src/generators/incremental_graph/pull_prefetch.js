/**
 * The dropped values a pull can be seen to need before it starts
 * (`docs/specs/skrynia-local-storage-limit.md`, "Fetching without holding the graph
 * lock", step 1).
 *
 * Without computing anything and without the graph lock, the walk looks at the node's
 * own row, its inputs' rows and the rows of the nodes its computor reads besides its
 * inputs (`NodeDef.hiddenReads`), and goes on down through every node that is not up to
 * date, because only those may be recomputed. A row counts when it is a stub whose bytes
 * are dropped and the pull would read it: an up-to-date node's row, which is its answer;
 * a hidden read's row, which is read as it is; and the old value of a node whose computor
 * may use it in any way. What the walk misses is met under the lock as `MissingDataError`,
 * so the walk only saves restarts, and a value it reads while another operation changes
 * the graph costs at most one fetch too many.
 */

const {
    deserializeNodeKey,
    makeMissingDataError,
    nodeIdentifierToString,
    serializeNodeKey,
    stringToNodeKeyString,
    stringToNodeName,
} = require("./database");
const { internalGetOrCreateConcreteNode } = require("./instantiation");

/** @typedef {import('./database/value_blobs').MissingDataError} MissingDataError */
/** @typedef {import('./types').NodeKeyString} NodeKeyString */
/** @typedef {import('./types').NodeIdentifier} NodeIdentifier */

/**
 * @typedef {object} IncrementalGraphPrefetchAccess
 * @property {Map<import('./types').NodeName, import('./types').CompiledNode>} headIndex
 * @property {import('./graph_state').GraphStorage} storage
 * @property {import('./database/root_database').RootDatabase} rootDatabase
 * @property {import('./lru_cache').ConcreteNodeCache} concreteInstantiations
 */

/**
 * The `MissingDataError` the row of `identifier` would throw, or `undefined` when its
 * bytes are stored.
 * @param {IncrementalGraphPrefetchAccess} graph
 * @param {NodeIdentifier} identifier
 * @returns {Promise<MissingDataError | undefined>}
 */
async function droppedRow(graph, identifier) {
    const stub = await graph.storage.values.droppedStub(identifier);
    return stub === undefined ? undefined : makeMissingDataError(nodeIdentifierToString(identifier), stub.sha256, "value", stub.bytes);
}

/**
 * The dropped values a pull of `nodeKeyStr` reads, as far as the graph shows them.
 * @param {IncrementalGraphPrefetchAccess} graph
 * @param {NodeKeyString} nodeKeyStr
 * @returns {Promise<Array<MissingDataError>>}
 */
async function droppedValuesOfPull(graph, nodeKeyStr) {
    /** @type {Array<MissingDataError>} */
    const found = [];
    /** @type {Set<string>} */
    const visited = new Set();
    /** @type {Array<{ key: NodeKeyString, asRead: boolean }>} */
    const pending = [{ key: nodeKeyStr, asRead: false }];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        const { key, asRead } = next;
        const seen = (asRead ? "read " : "pull ") + String(key);
        if (visited.has(seen)) continue;
        visited.add(seen);
        const nodeKey = deserializeNodeKey(stringToNodeKeyString(String(key)));
        const compiledNode = graph.headIndex.get(nodeKey.head);
        if (compiledNode === undefined || compiledNode.arity !== nodeKey.args.length) continue;
        const identifier = graph.rootDatabase.nodeKeyToId(key);
        const freshness = identifier === undefined ? undefined : await graph.storage.freshness.get(identifier);
        const upToDate = freshness === "up-to-date";
        if (identifier !== undefined && (asRead || upToDate || compiledNode.source.oldValueUse === undefined)) {
            const missing = await droppedRow(graph, identifier);
            if (missing !== undefined) found.push(missing);
        }
        if (asRead || upToDate) continue;
        const concrete = internalGetOrCreateConcreteNode(graph, key, compiledNode, nodeKey.args);
        for (const input of concrete.inputs) pending.push({ key: input, asRead: false });
        for (const read of compiledNode.source.hiddenReads ?? []) {
            pending.push({ key: serializeNodeKey({ head: stringToNodeName(read), args: [] }), asRead: true });
        }
    }
    return found;
}

module.exports = {
    droppedValuesOfPull,
};
