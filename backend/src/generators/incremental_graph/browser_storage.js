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
 * Run a procedure on a browser database under the exclusive ("holiday") lock, or answer
 * `undefined` when there is no such database.
 * @typedef {<T>(procedure: (database: RootDatabase) => Promise<T>) => Promise<T | undefined>} ExclusiveDatabase
 */

/**
 * Each step opens the live browser database, and closes it again.
 * @param {BrowserStorageCapabilities} capabilities
 * @returns {ExclusiveDatabase}
 */
function liveDatabaseAccess(capabilities) {
    return (procedure) => withLiveBrowserDatabase(capabilities, procedure);
}

/**
 * Each step uses `database`, a browser database that is already open, such as the one a
 * graph runs on; a Node database answers `undefined`.
 * @param {BrowserStorageCapabilities} capabilities
 * @param {RootDatabase} database
 * @returns {ExclusiveDatabase}
 */
function openDatabaseAccess(capabilities, database) {
    return async (procedure) => database.browserStorage() === undefined
        ? undefined
        : await holidayActivity(capabilities.sleeper, () => procedure(database));
}

/**
 * One live browser database kept open for the steps of one drop pass, each under the
 * exclusive lock. It is opened at the first step, and opened again at a step that finds
 * another instance's synchronization or reset has moved what it read when it opened
 * (`matchesStoredActiveReplica`). The holder closes it when the pass ends.
 * @param {BrowserStorageCapabilities} capabilities
 * @returns {{ access: ExclusiveDatabase, close: () => Promise<void> }}
 */
function passDatabaseAccess(capabilities) {
    /** @type {RootDatabase | undefined} */
    let open = undefined;
    const livePath = () => path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
    /** @returns {Promise<RootDatabase | undefined>} */
    const current = async () => {
        if (open !== undefined && await open.matchesStoredActiveReplica()) return open;
        if (open !== undefined) await open.close();
        open = undefined;
        if ((await capabilities.checker.directoryExists(livePath())) === null) return undefined;
        open = await getRootDatabase(capabilities);
        return open;
    };
    return {
        async access(procedure) {
            if (capabilities.levelDatabase.databaseKind !== 'browser') return undefined;
            return await holidayActivity(capabilities.sleeper, async () => {
                const database = await current();
                return database === undefined ? undefined : await procedure(database);
            });
        },
        async close() {
            const database = open;
            open = undefined;
            if (database !== undefined) await database.close();
        },
    };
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
 * @param {ExclusiveDatabase} [access] - How the database is reached; by default the live one is opened.
 * @returns {Promise<BrowserStoredBytes | undefined>}
 */
async function storedBytesUsage(capabilities, access = liveDatabaseAccess(capabilities)) {
    const database = await access(async (db) => db.storedBytesUsage());
    if (database === undefined) return undefined;
    const fileBytes = capabilities.mediaLibrary.storedFileBytes?.() ?? 0;
    return { ...database, storedBytes: database.storedBytes + fileBytes, databaseBytes: database.storedBytes, fileBytes };
}

module.exports = {
    collectUnusedBlobs,
    liveDatabaseAccess,
    openDatabaseAccess,
    passDatabaseAccess,
    storedBytesUsage,
    withLiveBrowserDatabase,
};
