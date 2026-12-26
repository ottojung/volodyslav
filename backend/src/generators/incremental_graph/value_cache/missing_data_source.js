/**
 * Where the graph of a browser database brings dropped values back from: this browser's
 * cache folder on vau.place (`docs/specs/skrynia-local-storage-limit.md`, "Fetching
 * without holding the graph lock").
 *
 * The graph calls `fetchValue` with no graph lock held (`missing_data.js`), and the blob
 * row is written back under the exclusive lock, so it never meets a drop or a cleanup.
 * The network counts as down when the grant transport says so (in a browser,
 * `navigator.onLine`), and a fetch whose grant call got no answer failed for want of a
 * connection. A Node database drops nothing and has no source.
 *
 * A media file whose contents are dropped comes back from its asset objects on
 * vau.place (`skryniaSync.fetchDroppedMedia`), through the same queue of fetches.
 */

const skrynia = require('../../../skrynia');
const { makeUniqueFunctor } = require('../../../unique_functor');
const { fetchDroppedMedia } = require('../skrynia_sync');
const { fetchBlobInto } = require('./drop_fetch');
const { pinCacheItem } = require('./pins');

/** @typedef {import('./media').MediaCacheCapabilities} MediaCacheCapabilities */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../missing_data').MissingDataSource} MissingDataSource */

/**
 * Fetches of one browser run one at a time: each opens the transport store, which has
 * one holder at a time.
 */
const FETCH_KEY = makeUniqueFunctor('value-cache-graph-fetch').instantiate([]);

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isUnreachable(error) {
    return skrynia.isGrantUnknownOutcomeError(error) || skrynia.isGrantTransportError(error);
}

/**
 * The source of a graph that runs on `database`, or `undefined` for a Node database.
 * @param {MediaCacheCapabilities} capabilities
 * @param {RootDatabase} database
 * @returns {MissingDataSource | undefined}
 */
function makeMissingDataSource(capabilities, database) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return undefined;
    return {
        reachable: () => capabilities.grantTransport.reachable?.() !== false,
        fetchValue: async (sha256) => {
            await capabilities.sleeper.withMutex(FETCH_KEY, () => fetchBlobInto(capabilities, database, sha256));
        },
        fetchMedia: async (filePath) => {
            await capabilities.sleeper.withMutex(FETCH_KEY, () => fetchDroppedMedia(capabilities, filePath));
        },
        isUnreachable,
        pin: pinCacheItem,
    };
}

module.exports = {
    makeMissingDataSource,
};
