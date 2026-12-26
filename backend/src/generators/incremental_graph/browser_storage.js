/**
 * What the browser runtime asks of a browser database's storage
 * (`docs/specs/skrynia-local-storage-limit.md`): how many bytes it stores, and the
 * cleanup of blobs no stub names, which the runtime runs after a synchronization.
 *
 * Both answer for the live database only once it exists, so neither creates one, and
 * both do nothing for a Node database, which counts nothing and has no blobs.
 */

const path = require('path');
const { getRootDatabase, LIVE_DATABASE_WORKING_PATH } = require('./database');
const { holidayActivity } = require('./lock');

/** @typedef {import('./database/types').DatabaseCapabilities & { sleeper: import('../../sleeper').SleepCapability }} BrowserStorageCapabilities */
/** @typedef {import('./database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('./database/stored_bytes').StoredBytesUsage} StoredBytesUsage */

/**
 * What a browser stores, as one number the limit applies to: its database's count plus
 * the contents of every file its file system keeps (photos and recordings, logs, the
 * release name). A file whose contents are dropped counts nothing, so dropping one
 * brings `storedBytes` down by its size (`docs/specs/skrynia-local-storage-limit.md`,
 * "Counting bytes").
 * @typedef {StoredBytesUsage & { databaseBytes: number, fileBytes: number }} BrowserStoredBytes
 */

/**
 * Run `procedure` on the live browser database under the exclusive ("holiday") lock, or
 * answer `undefined` when this is not a browser installation or its database does not
 * exist yet.
 * @template T
 * @param {BrowserStorageCapabilities} capabilities
 * @param {(database: RootDatabase) => Promise<T>} procedure
 * @returns {Promise<T | undefined>}
 */
async function withLiveBrowserDatabase(capabilities, procedure) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') {
        return undefined;
    }
    return await holidayActivity(capabilities.sleeper, async () => {
        const livePath = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
        if ((await capabilities.checker.directoryExists(livePath)) === null) {
            return undefined;
        }
        const database = await getRootDatabase(capabilities);
        try {
            return await procedure(database);
        } finally {
            await database.close();
        }
    });
}

/**
 * Delete the blobs of the live browser database that no stub names.
 * @param {BrowserStorageCapabilities} capabilities
 * @returns {Promise<{ removedBlobs: number }>}
 */
async function collectUnusedBlobs(capabilities) {
    return await withLiveBrowserDatabase(capabilities, (database) => database.collectUnusedBlobs())
        ?? { removedBlobs: 0 };
}

/**
 * How many bytes this browser stores, or `undefined` when nothing is counted (a Node
 * installation, or a browser with no database yet).
 * @param {BrowserStorageCapabilities & { mediaLibrary: import('../../media_library').MediaLibrary }} capabilities
 * @returns {Promise<BrowserStoredBytes | undefined>}
 */
async function storedBytesUsage(capabilities) {
    const database = await withLiveBrowserDatabase(capabilities, async (db) => db.storedBytesUsage());
    if (database === undefined) return undefined;
    const fileBytes = capabilities.mediaLibrary.storedFileBytes?.() ?? 0;
    return { ...database, storedBytes: database.storedBytes + fileBytes, databaseBytes: database.storedBytes, fileBytes };
}

module.exports = {
    collectUnusedBlobs,
    storedBytesUsage,
    withLiveBrowserDatabase,
};
