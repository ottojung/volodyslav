/**
 * Typed database abstraction layer.
 * Provides a GenericDatabase interface that wraps LevelDB sublevels with strong typing.
 */

/** @typedef {import('./types').SchemaSublevelType} SchemaSublevelType */

/**
 * @template T
 * @template [K=import('./types').DatabaseKey]
 * @typedef {import('./types').SimpleSublevel<T, K>} SimpleSublevel
 */

/**
 * @template T
 * @template [K=import('./types').DatabaseKey]
 * @typedef {{ type: 'put', sublevel: SimpleSublevel<T, K>, key: K, value: T }} DatabasePutOperation
 */

/**
 * @template T
 * @template [K=import('./types').DatabaseKey]
 * @typedef {{ type: 'del', sublevel: SimpleSublevel<T, K>, key: K }} DatabaseDelOperation
 */

/**
 * @typedef {import('./types').DatabaseKey} DatabaseKey
 */

/**
 * Generic typed database interface.
 * All databases (values, freshness, valid) implement this interface.
 * @template TValue - The value type
 * @template TKey - The key type
 * @typedef {object} GenericDatabase
 * @property {(key: TKey) => Promise<TValue | undefined>} get - Retrieve a value
 * @property {(key: TKey, value: TValue) => Promise<void>} put - Store a value
 * @property {(key: TKey, value: TValue) => Promise<void>} noFlushPut - Store a value with sync:false (for bulk unification; caller must _rawSync() after)
 * @property {(key: TKey) => Promise<void>} del - Delete a value
 * @property {(key: TKey) => Promise<void>} noFlushDel - Delete a value with sync:false (mirrors noFlushPut)
 * @property {(key: TKey, value: TValue) => DatabasePutOperation<TValue, TKey>} putOp - Store a value operation
 * @property {(key: TKey) => DatabaseDelOperation<TValue, TKey>} delOp - Delete a value operation
 * @property {(options?: {gte?: TKey, lt?: TKey, limit?: number}) => AsyncIterable<TKey>} keys - Iterate keys, optionally within a bounded range
 * @property {(options?: {gte?: TKey, lte?: TKey, limit?: number, reverse?: boolean}) => AsyncIterable<[TKey, TValue]>} entries - Bounded key/value range iterator
 * @property {(options?: {gte?: TKey, lte?: TKey, reverse?: boolean}) => Promise<void>} clear - Remove the entries of a range, or all of them, in key order or in reverse
 */

/**
 * Wrapper class that adapts a LevelDB sublevel to the GenericDatabase interface.
 * @template TValue
 * @template TKey
 */
class TypedDatabaseClass {
    /**
     * The underlying LevelDB sublevel instance.
     * @private
     * @type {SimpleSublevel<TValue, TKey>}
     */
    sublevel;

    /**
     * @constructor
     * @param {SimpleSublevel<TValue, TKey>} sublevel - The LevelDB sublevel instance
     */
    constructor(sublevel) {
        this.sublevel = sublevel;
    }

    /**
     * Retrieve a value from the database.
     *
     * Note: Level v10+ returns `undefined` for missing keys rather than throwing an error.
     * This is the expected behavior and we pass it through directly.
     *
     * @param {TKey} key - The key to retrieve
     * @returns {Promise<TValue | undefined>}
     */
    async get(key) {
        return this.sublevel.get(key);
    }

    /**
     * Store a value in the database.
     * @param {TKey} key - The key to store
     * @param {TValue} value - The value to store
     * @returns {Promise<void>}
     */
    async put(key, value) {
        await this.sublevel.put(key, value);
    }

    /**
     * Store a value with sync:false for bulk unification.
     * Callers must invoke rootDatabase._rawSync() once after all unification
     * writes are complete to ensure durability.
     * @param {TKey} key - The key to store
     * @param {TValue} value - The value to store
     * @returns {Promise<void>}
     */
    async noFlushPut(key, value) {
        const opts = { sync: false, keyEncoding: undefined };
        await this.sublevel.put(key, value, opts);
    }

    /**
     * Delete a value with sync:false for bulk unification.
     * @param {TKey} key - The key to delete
     * @returns {Promise<void>}
     */
    async noFlushDel(key) {
        const opts = { sync: false, keyEncoding: undefined };
        await this.sublevel.del(key, opts);
    }

    /**
     * Delete a value from the database.
     * @param {TKey} key - The key to delete
     * @returns {Promise<void>}
     */
    async del(key) {
        await this.sublevel.del(key);
    }

    /**
     * Create a put operation for batch processing.
     * @param {TKey} key - The key to store
     * @param {TValue} value - The value to store
     * @returns {DatabasePutOperation<TValue, TKey>}
     */
    putOp(key, value) {
        return { sublevel: this.sublevel, type: "put", key, value };
    }

    /**
     * Create a delete operation for batch processing.
     * @param {TKey} key - The key to delete
     * @returns {DatabaseDelOperation<TValue, TKey>}
     */
    delOp(key) {
        /** @type {SimpleSublevel<TValue, TKey>} */
        const thisSublevel = this.sublevel;
        /** @type {SimpleSublevel<TValue, TKey>} */
        const sublevel = thisSublevel;
        return { sublevel: sublevel, type: "del", key };
    }

    /**
     * Iterate over the database's keys, optionally within a bounded range.
     * @param {{gte?: TKey, lt?: TKey, limit?: number}} [options]
     * @returns {AsyncIterable<TKey>}
     */
    async *keys(options) {
        for await (const key of this.sublevel.keys(options ?? {})) {
            yield key;
        }
    }

    /**
     * Iterate a bounded range without a record point-get or a history scan.
     * @param {{gte?: TKey, lte?: TKey, limit?: number, reverse?: boolean}} [options]
     * @returns {AsyncIterable<[TKey, TValue]>}
     */
    async *entries(options) {
        for await (const [key, value] of this.sublevel.iterator(options ?? {})) {
            yield [key, value];
        }
    }

    /**
     * Remove the entries of a range, or all of them. The removal is not one atomic write:
     * a crash during it leaves the entries it had not reached, and it goes in key order,
     * or in reverse key order when `reverse` is set.
     * @param {{gte?: TKey, lte?: TKey, reverse?: boolean}} [options]
     * @returns {Promise<void>}
     */
    async clear(options) {
        await this.sublevel.clear(options ?? {});
    }
}

/**
 * Factory function to create a TypedDatabase instance.
 * @template TValue
 * @template TKey
 * @param {SimpleSublevel<TValue, TKey>} sublevel - The LevelDB sublevel instance
 * @returns {GenericDatabase<TValue, TKey>}
 */
function makeTypedDatabase(sublevel) {
    return new TypedDatabaseClass(sublevel);
}

/**
 * Type guard for TypedDatabase.
 * @param {unknown} object
 * @returns {boolean}
 */
function isTypedDatabase(object) {
    return object instanceof TypedDatabaseClass;
}

module.exports = {
    makeTypedDatabase,
    isTypedDatabase,
};
