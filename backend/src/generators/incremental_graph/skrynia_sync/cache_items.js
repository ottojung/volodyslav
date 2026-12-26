/**
 * Reading items of this browser's cache folder inside a maintenance pass
 * (`docs/specs/skrynia-local-storage-limit.md`, "Maintenance passes fetch inside the
 * pass").
 *
 * A maintenance pass (a synchronization, a reset, the engine's start with its
 * migrations) runs inside `withMaintenanceFetching`, so a reader of local Journal rows
 * that meets a dropped range fetches it from the cache folder by its hash
 * (`journal_store/journal_item_fetcher.js`). The transport is opened only when the
 * first such range is met, so a pass that meets none costs nothing more. A Node
 * database has no cache folder and installs nothing.
 */

const skrynia = require('../../../skrynia');
const { withJournalItemFetcher } = require('../journal_store');
const { openJoinedTransport } = require('./transport');

/** @typedef {import('./transport').TransportCapabilities} TransportCapabilities */
/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */
/** @typedef {import('../journal_store').JournalItemFetcher} JournalItemFetcher */

/**
 * A fetcher that reads items of the cache folder `settings` names.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @returns {JournalItemFetcher}
 */
function makeCacheItemFetcher(client, settings) {
    return async (sha256, bytes) =>
        skrynia.fromUtf8(await skrynia.readCacheItem(client, settings.root, settings.device, sha256, bytes));
}

/**
 * A fetcher that opens this installation's transport the first time it is asked.
 * @param {TransportCapabilities} capabilities
 * @returns {JournalItemFetcher}
 */
function lazyCacheItemFetcher(capabilities) {
    /** @type {Promise<JournalItemFetcher> | undefined} */
    let opened = undefined;
    const open = async () => {
        const { store, settings, client } = await openJoinedTransport(capabilities);
        await store.close();
        return makeCacheItemFetcher(client, settings);
    };
    return async (sha256, bytes) => {
        if (opened === undefined) {
            opened = open();
            opened.catch(() => { opened = undefined; });
        }
        return await (await opened)(sha256, bytes);
    };
}

/**
 * Run a maintenance pass with the cache folder's fetcher installed, in a browser
 * database. The caller holds the exclusive lock.
 * @template T
 * @param {TransportCapabilities} capabilities
 * @param {() => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function withMaintenanceFetching(capabilities, procedure) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return await procedure();
    return await withJournalItemFetcher(lazyCacheItemFetcher(capabilities), procedure);
}

/**
 * Run a maintenance pass that has opened the transport itself with that transport's
 * cache folder fetcher installed, in a browser database. A transport store is opened
 * by one holder at a time, so a pass that holds it must not leave the fetcher to open
 * it again.
 * @template T
 * @param {TransportCapabilities} capabilities
 * @param {{ client: GrantClient, settings: TransportSettings }} transport
 * @param {() => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function withCacheFetching(capabilities, transport, procedure) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return await procedure();
    return await withJournalItemFetcher(makeCacheItemFetcher(transport.client, transport.settings), procedure);
}

module.exports = {
    makeCacheItemFetcher,
    withCacheFetching,
    withMaintenanceFetching,
};
