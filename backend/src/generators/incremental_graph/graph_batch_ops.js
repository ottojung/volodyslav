/**
 * The read-your-writes batch of one typed sublevel, as a graph transaction sees it
 * (`graph_state.js`): writes are queued as LevelDB batch operations, and reads check the
 * pending overlay first.
 */

const { nodeIdentifierToString } = require('./database');

/** @typedef {import('./database/types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('./database/root_database').ValuesDatabase} ValuesDatabase */
/** @typedef {import('./graph_state').ValuesBatchOps} ValuesBatchOps */
/**
 * @template TValue
 * @typedef {import('./graph_state').BatchDatabaseOps<TValue>} BatchDatabaseOps
 */

/**
 * Create a read-your-writes batch wrapper for a single typed sublevel.
 * Writes are queued as LevelDB batch operations (opaque objects); reads check the pending overlay
 * first and fall through to the underlying database on a miss.
 *
 * @template TValue
 * @param {{ get: (key: NodeIdentifier) => Promise<TValue | undefined>, putOp: (key: NodeIdentifier, value: TValue) => object, delOp: (key: NodeIdentifier) => object }} db
 * @param {Array<object>} operations - Shared operations array all sublevels append to.
 * @returns {BatchDatabaseOps<TValue>}
 */
function makeSublevelBatch(db, operations) {
    /** @type {Map<string, TValue>} */
    const puts = new Map();
    /** @type {Set<string>} */
    const dels = new Set();
    return {
        put(key, value) {
            const k = nodeIdentifierToString(key);
            puts.set(k, value);
            dels.delete(k);
            operations.push(db.putOp(key, value));
        },
        del(key) {
            const k = nodeIdentifierToString(key);
            dels.add(k);
            puts.delete(k);
            operations.push(db.delOp(key));
        },
        isPending(key) {
            const k = nodeIdentifierToString(key);
            return dels.has(k) || puts.has(k);
        },
        async get(key) {
            const k = nodeIdentifierToString(key);
            if (dels.has(k)) {
                return undefined;
            }
            const pending = puts.get(k);
            if (pending !== undefined) {
                // Note: the whole database has this invariant that `undefined` is not permitted as a value,
                // so seeing `pending === undefined` guarantees `puts.has(k) === false`.
                return pending;
            }
            return await db.get(key);
        },
    };
}

/**
 * The read-your-writes batch of the `values` sublevel, which also tells a dropped
 * committed row apart without reading its bytes.
 * @param {ValuesDatabase} db
 * @param {Array<object>} operations
 * @returns {ValuesBatchOps}
 */
function makeValuesBatch(db, operations) {
    const ops = makeSublevelBatch(db, operations);
    return {
        ...ops,
        droppedStub: async (key) => ops.isPending(key) ? undefined : await db.droppedStub(key),
    };
}

module.exports = {
    makeSublevelBatch,
    makeValuesBatch,
};
