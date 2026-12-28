/**
 * Reading items of this browser's cache folder inside a maintenance pass
 * (`docs/specs/skrynia-local-storage-limit.md`, "Maintenance passes fetch inside the
 * pass", "When things go wrong").
 *
 * A maintenance pass (a synchronization, a reset, the engine's start with its
 * migrations) runs inside `withMaintenanceFetching`, so a reader of local Journal rows
 * that meets a dropped range fetches it from the cache folder by its hash
 * (`journal_store/journal_item_fetcher.js`). The transport is opened only when the
 * first such range is met, so a pass that meets none costs nothing more. A Node
 * database has no cache folder and installs nothing.
 *
 * When the cache object is missing or damaged, the run is rebuilt from this device's
 * published segments and checked against the stub's hash (`published_records.js`).
 * When that fails too, the item is remembered as lost and `CacheItemLostError` says so.
 * A range that cannot be fetched for want of a connection fails the pass with
 * `NeedsVauPlaceError`, which says that it waits for vau.place.
 */

const skrynia = require('../../../skrynia');
const { withJournalItemFetcher } = require('../journal_store');
const { openJoinedTransport } = require('./transport');
const { rangeFromPublished } = require('./published_records');
const { CacheItemLostError, forgetLostItem, rememberLostItem } = require('./lost_items');
const { makeMissingDataError, makeNeedsVauPlaceError } = require('../../../missing_data');

/** @typedef {import('./transport').TransportCapabilities & { logger: import('../../../logger').Logger }} CacheItemCapabilities */
/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').LocalStore} LocalStore */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */
/** @typedef {import('../journal_store').JournalItemFetcher} JournalItemFetcher */

/**
 * Run a procedure on this installation's transport store.
 * @typedef {<T>(procedure: (store: LocalStore) => Promise<T>) => Promise<T>} WithTransportStore
 */

/**
 * The transport store a holder keeps open.
 * @param {LocalStore} store
 * @returns {WithTransportStore}
 */
function heldStore(store) {
    return async (procedure) => await procedure(store);
}

/**
 * The transport store, opened for each use and closed again: for a fetcher whose
 * caller does not hold the store.
 * @param {CacheItemCapabilities} capabilities
 * @returns {WithTransportStore}
 */
function storeOpenedEachTime(capabilities) {
    return async (procedure) => {
        const { store } = await openJoinedTransport(capabilities);
        try {
            return await procedure(store);
        } finally {
            await store.close();
        }
    };
}

/**
 * A fetcher that reads items of the cache folder `settings` names, and rebuilds a
 * missing or damaged one from this device's published segments.
 * @param {CacheItemCapabilities} capabilities
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {WithTransportStore} withStore
 * @returns {JournalItemFetcher}
 */
function makeCacheItemFetcher(capabilities, client, settings, withStore) {
    return async (sha256, bytes, range) => {
        try {
            return skrynia.fromUtf8(await skrynia.readCacheItem(client, settings.root, settings.device, sha256, bytes));
        } catch (error) {
            if (!skrynia.isCacheObjectMissingError(error) && !skrynia.isCacheObjectDamagedError(error)) throw error;
            capabilities.logger.logWarning(
                { sha256, author: range.author, from: String(range.from), to: String(range.to), error },
                'A cache object is missing or damaged; rebuilding it from the published Journal');
        }
        const record = await withStore((store) => store.readPublished());
        const rebuilt = await rangeFromPublished(client, settings, record, range, sha256);
        if (rebuilt === undefined) {
            await withStore((store) => rememberLostItem(store, sha256, bytes));
            throw new CacheItemLostError(sha256);
        }
        await withStore((store) => forgetLostItem(store, sha256));
        return rebuilt;
    };
}

/**
 * Whether a failed grant call failed for want of vau.place, so the same call may succeed
 * later: it got no answer, or the service said it could not serve it now (busy past the
 * client's retries, or an internal error). A refusal of the token, or of the key, is not
 * this: it says something is wrong that waiting does not mend.
 * @param {unknown} error
 * @returns {boolean}
 */
function isUnreachableError(error) {
    return skrynia.isGrantUnknownOutcomeError(error) || skrynia.isGrantTransportError(error) ||
        skrynia.isTemporaryRefusal(error);
}

/**
 * A fetcher that says, for a range it could not fetch for want of a connection, that
 * the pass needs vau.place (`NeedsVauPlaceError`), so the page can say so. It asks
 * nothing when the network is known to be down.
 * @param {CacheItemCapabilities} capabilities
 * @param {JournalItemFetcher} fetcher
 * @returns {JournalItemFetcher}
 */
function needingVauPlace(capabilities, fetcher) {
    return async (sha256, bytes, range) => {
        const missing = () => makeMissingDataError(`dropped|${range.author}|${String(range.from)}|${String(range.to)}`, sha256, 'journal');
        if (capabilities.grantTransport.reachable?.() === false) throw makeNeedsVauPlaceError(missing());
        try {
            return await fetcher(sha256, bytes, range);
        } catch (error) {
            throw isUnreachableError(error) ? makeNeedsVauPlaceError(missing(), error) : error;
        }
    };
}

/**
 * A fetcher that opens this installation's transport the first time it is asked.
 * @param {CacheItemCapabilities} capabilities
 * @returns {JournalItemFetcher}
 */
function lazyCacheItemFetcher(capabilities) {
    /** @type {Promise<JournalItemFetcher> | undefined} */
    let opened = undefined;
    const open = async () => {
        const { store, settings, client } = await openJoinedTransport(capabilities);
        await store.close();
        return makeCacheItemFetcher(capabilities, client, settings, storeOpenedEachTime(capabilities));
    };
    return async (sha256, bytes, range) => {
        if (opened === undefined) {
            opened = open();
            opened.catch(() => { opened = undefined; });
        }
        return await (await opened)(sha256, bytes, range);
    };
}

/**
 * Run a maintenance pass with the cache folder's fetcher installed, in a browser
 * database. The caller holds the exclusive lock.
 * @template T
 * @param {CacheItemCapabilities} capabilities
 * @param {() => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function withMaintenanceFetching(capabilities, procedure) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return await procedure();
    return await withJournalItemFetcher(needingVauPlace(capabilities, lazyCacheItemFetcher(capabilities)), procedure, bugReport(capabilities));
}

/**
 * Where a reader inside a maintenance pass logs a bug it met: as an error.
 * @param {CacheItemCapabilities} capabilities
 * @returns {import('../journal_store').JournalBugReport}
 */
function bugReport(capabilities) {
    return (message, details) => { capabilities.logger.logError(details, message); };
}

/**
 * Run a maintenance pass that has opened the transport itself with that transport's
 * cache folder fetcher installed, in a browser database. The fetcher uses the pass's
 * store rather than opening it again for every range.
 * @template T
 * @param {CacheItemCapabilities} capabilities
 * @param {{ store: LocalStore, client: GrantClient, settings: TransportSettings }} transport
 * @param {() => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function withCacheFetching(capabilities, transport, procedure) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return await procedure();
    const fetcher = makeCacheItemFetcher(capabilities, transport.client, transport.settings, heldStore(transport.store));
    return await withJournalItemFetcher(fetcher, procedure, bugReport(capabilities));
}

/**
 * `withCacheFetching` for a reset. A reset cannot finish without a range it reads, so a
 * range it could not fetch for want of a connection fails it with `NeedsVauPlaceError`,
 * which says that it waits for vau.place, as in every other maintenance pass
 * (`withMaintenanceFetching`). A synchronization keeps the plain transport error, which
 * its own steps tell apart (a publish it leaves to the next synchronization).
 * @template T
 * @param {CacheItemCapabilities} capabilities
 * @param {{ store: LocalStore, client: GrantClient, settings: TransportSettings }} transport
 * @param {() => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function withResetCacheFetching(capabilities, transport, procedure) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return await procedure();
    const fetcher = makeCacheItemFetcher(capabilities, transport.client, transport.settings, heldStore(transport.store));
    return await withJournalItemFetcher(needingVauPlace(capabilities, fetcher), procedure, bugReport(capabilities));
}

module.exports = {
    heldStore,
    isUnreachableError,
    makeCacheItemFetcher,
    withCacheFetching,
    withMaintenanceFetching,
    withResetCacheFetching,
};
