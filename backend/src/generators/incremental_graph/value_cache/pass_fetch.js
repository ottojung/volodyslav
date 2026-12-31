/**
 * Reading dropped values inside a version migration
 * (`docs/specs/skrynia-local-storage-limit.md`, "Maintenance passes fetch inside the
 * pass", "Migrations, rebuild and reset").
 *
 * A migration runs under the exclusive lock, with the graph closed, so it cannot wait
 * for a pull's loop to bring a value back. It runs inside
 * `withMaintenanceValueFetching`, and a value it needs whole (one a codec rewrites, or
 * one its callback reads) whose blob is dropped is read from the cache folder by its
 * hash, checked, used and let go of: nothing is written back, and nothing is pinned.
 * A value the migration carries unchanged stays a stub and is never read.
 *
 * When the cache object is missing or damaged, the value is rebuilt from its record, as
 * a fetch outside a pass rebuilds it (`recovery.js`). With no connection the read fails
 * with `NeedsVauPlaceError` before anything is fetched, and the migration fails before
 * its cutover, so the old replica stays in use. A Node database drops nothing and
 * installs nothing.
 */

const skrynia = require('../../../skrynia');
const { makeMissingDataError, makeNeedsVauPlaceError } = require('../../../missing_data');
const { heldStore, isUnreachableError, makeCacheItemFetcher, openJoinedTransport } = require('../skrynia_sync');
const { withValueItemFetcher } = require('../database');
const { CacheItemLostError, forgetLostItem, isCacheItemLostError, rebuildBlobFromSources, recordSourcesOf, rememberLostItem } = require('./recovery');

/** @typedef {import('./drop_fetch').ValueCacheCapabilities} ValueCacheCapabilities */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/value_item_fetcher').ValueItemFetcher} ValueItemFetcher */

/**
 * The stored text of the dropped blob `sha256` of `database`, read from the cache
 * folder or rebuilt from its record. The caller holds the exclusive lock.
 * @param {ValueCacheCapabilities} capabilities
 * @param {RootDatabase} database
 * @param {string} sha256
 * @param {number} bytes
 * @returns {Promise<string>}
 */
async function blobTextInPass(capabilities, database, sha256, bytes) {
    const { store, settings, client } = await openJoinedTransport(capabilities);
    try {
        try {
            return skrynia.fromUtf8(await skrynia.readCacheItem(client, settings.root, settings.device, sha256, bytes));
        } catch (error) {
            if (!skrynia.isCacheObjectMissingError(error) && !skrynia.isCacheObjectDamagedError(error)) throw error;
            capabilities.logger.logWarning({ sha256, error }, 'A cache object is missing or damaged; rebuilding it from its record');
        }
        const storage = database.browserStorage();
        const sources = storage === undefined ? [] : await recordSourcesOf(database, await storage.valueRowsNamingBlob(sha256));
        const fetcher = makeCacheItemFetcher(capabilities, client, settings, heldStore(store));
        const rebuilt = await rebuildBlobFromSources(sources, fetcher).catch((lost) => {
            if (isCacheItemLostError(lost)) return undefined;
            throw lost;
        });
        if (rebuilt === undefined) {
            await rememberLostItem(store, sha256, bytes);
            throw new CacheItemLostError(sha256);
        }
        await forgetLostItem(store, sha256);
        return rebuilt;
    } finally {
        await store.close();
    }
}

/**
 * The fetcher a migration of `database` reads dropped values with.
 * @param {ValueCacheCapabilities} capabilities
 * @param {RootDatabase} database
 * @returns {ValueItemFetcher}
 */
function passValueFetcher(capabilities, database) {
    return async (sha256, bytes, key) => {
        const missing = makeMissingDataError(key, sha256, 'value');
        if (capabilities.grantTransport.reachable?.() === false) throw makeNeedsVauPlaceError(missing);
        try {
            return await blobTextInPass(capabilities, database, sha256, bytes);
        } catch (error) {
            throw isUnreachableError(error) ? makeNeedsVauPlaceError(missing, error) : error;
        }
    };
}

/**
 * Run a maintenance pass over `database`, such as a version migration, so that a value
 * it reads whose blob is dropped is fetched inside the pass. The caller holds the
 * exclusive lock.
 * @template T
 * @param {ValueCacheCapabilities} capabilities
 * @param {RootDatabase} database
 * @param {() => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function withMaintenanceValueFetching(capabilities, database, procedure) {
    if (database.browserStorage() === undefined) return await procedure();
    return await withValueItemFetcher(passValueFetcher(capabilities, database), procedure);
}

module.exports = {
    withMaintenanceValueFetching,
};
