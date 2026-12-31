/**
 * What the browser runtime asks of a browser database's storage
 * (`docs/specs/skrynia-local-storage-limit.md`): how many bytes it stores, and the
 * cleanup of blobs no stub names, which the runtime runs after a synchronization.
 *
 * Both answer for the live database only once it exists, so neither creates one, and
 * both do nothing for a Node database, which counts nothing and has no blobs.
 */

const path = require('path');
const { getRootDatabase, LIVE_DATABASE_WORKING_PATH, storedWriteCount } = require('./database');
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
 * installation, or a browser with no database yet). The count read is kept
 * (`knownStoredBytesUsage`).
 * @param {BrowserStorageCapabilities & { mediaLibrary: import('../../media_library').MediaLibrary }} capabilities
 * @param {ExclusiveDatabase} [access] - How the database is reached; by default the live one is opened.
 * @returns {Promise<BrowserStoredBytes | undefined>}
 */
async function storedBytesUsage(capabilities, access = liveDatabaseAccess(capabilities)) {
    const read = await access(async (db) => ({ usage: db.storedBytesUsage(), writes: storedWriteCount() }));
    const database = read?.usage;
    if (read === undefined || database === undefined) return undefined;
    remember(capabilities, read.writes, database, false);
    const fileBytes = capabilities.mediaLibrary.storedFileBytes?.() ?? 0;
    return { ...database, storedBytes: database.storedBytes + fileBytes, databaseBytes: database.storedBytes, fileBytes };
}

/**
 * The drift bound past which a count is redone before the storage report reads it, as a
 * share of the limit: the count may exceed what is stored by its drift bound, and the
 * floor Settings shows counts all of it.
 */
const RECOUNT_SHARE_OF_LIMIT = 0.02;

/**
 * What a count read for a decision is compared with, and whether a floor is shown from it.
 * @typedef {object} CountingPurpose
 * @property {ReadonlyArray<number>} thresholds - The totals a decision compares the count with: the limit, a pass's target.
 * @property {boolean} floorShown - Whether the storage report shows a floor from the count.
 */

/**
 * Whether a recount could change a decision: the count is past some threshold, and what
 * is stored may not be (`storedBytes - driftBytes` is the least it can be).
 * @param {StoredBytesUsage} usage - The database's count.
 * @param {number} fileBytes
 * @param {ReadonlyArray<number>} thresholds
 * @returns {boolean}
 */
function recountCouldDecide(usage, fileBytes, thresholds) {
    const counted = usage.storedBytes + fileBytes;
    return thresholds.some((threshold) => counted > threshold && counted - usage.driftBytes <= threshold);
}

/**
 * The live database's count as it was last read, in the working directory it belongs
 * to, with this process's write count (`storedWriteCount`) at that moment and whether
 * its garbage had been collected then. While that count stands still the database is
 * unchanged, so its count is known without opening it.
 * @type {{ workingDirectory: string, writes: number, usage: StoredBytesUsage, tidied: boolean } | undefined}
 */
let lastKnown = undefined;

/**
 * Whether `lastKnown` still describes the live database of `capabilities`.
 * @param {BrowserStorageCapabilities} capabilities
 * @returns {boolean}
 */
function knownStill(capabilities) {
    return lastKnown !== undefined && lastKnown.writes === storedWriteCount() &&
        lastKnown.workingDirectory === capabilities.environment.workingDirectory();
}

/**
 * Keep a count read at write count `writes`; a database tidied at that same count stays tidied.
 * @param {BrowserStorageCapabilities} capabilities
 * @param {number} writes
 * @param {StoredBytesUsage} usage
 * @param {boolean} tidied
 */
function remember(capabilities, writes, usage, tidied) {
    const workingDirectory = capabilities.environment.workingDirectory();
    const stillTidied = lastKnown !== undefined && lastKnown.tidied && lastKnown.writes === writes &&
        lastKnown.workingDirectory === workingDirectory;
    lastKnown = { workingDirectory, writes, usage, tidied: tidied || stillTidied };
}

/**
 * Before the total is read for a decision or a report: delete the blobs no value names
 * any more when a value was written since that last ran, and recount, under the
 * exclusive lock, only when the result could change what is decided
 * (`recountCouldDecide`) or, for the report, when the drift bound is past
 * `RECOUNT_SHARE_OF_LIMIT` of `limitBytes`. Any other drift waits for the bound a
 * database open recounts at. The count then read is kept (`knownStoredBytesUsage`).
 * @param {BrowserStorageCapabilities & { mediaLibrary: import('../../media_library').MediaLibrary }} capabilities
 * @param {ExclusiveDatabase} access
 * @param {number} limitBytes
 * @param {CountingPurpose} purpose
 * @returns {Promise<void>}
 */
async function tidyBeforeCounting(capabilities, access, limitBytes, purpose) {
    const tidied = await access(async (db) => {
        const storage = db.browserStorage();
        if (storage === undefined) return undefined;
        const collected = await storage.collectUnusedBlobsIfWritten();
        if (collected.damagedRows.length > 0) {
            capabilities.logger.logError(
                { rows: collected.damagedRows, deletesStopped: collected.deletesStopped },
                'Values rows look like stubs but are none; the blobs they may name are kept until they are mended in Settings (a bug)'
            );
        }
        if (collected.removedBlobs > 0 || collected.indexChanged > 0) {
            // The write hook deletes a blob with its last name; what is left here was missed
            // by it (or left by a version without the index).
            capabilities.logger.logInfo(collected, 'Deleted blobs no value names any more');
        }
        const usage = storage.usage();
        const fileBytes = capabilities.mediaLibrary.storedFileBytes?.() ?? 0;
        if (recountCouldDecide(usage, fileBytes, purpose.thresholds)
            || (purpose.floorShown && usage.driftBytes > limitBytes * RECOUNT_SHARE_OF_LIMIT)) {
            await storage.recount();
        }
        return { writes: storedWriteCount(), usage: storage.usage() };
    });
    if (tidied !== undefined) remember(capabilities, tidied.writes, tidied.usage, true);
}

/**
 * What this browser stores, without opening the database: known when nothing was
 * written in this process since its count was last read, else `undefined`. File
 * contents are counted afresh, from memory.
 * @param {BrowserStorageCapabilities & { mediaLibrary: import('../../media_library').MediaLibrary }} capabilities
 * @returns {BrowserStoredBytes | undefined}
 */
function knownStoredBytesUsage(capabilities) {
    const known = lastKnown;
    if (known === undefined || !knownStill(capabilities)) return undefined;
    const fileBytes = capabilities.mediaLibrary.storedFileBytes?.() ?? 0;
    return { ...known.usage, storedBytes: known.usage.storedBytes + fileBytes, databaseBytes: known.usage.storedBytes, fileBytes };
}

/**
 * Tidy the live database as `tidyBeforeCounting` does, unless nothing was written in this
 * process since it was last tidied: then it is not opened at all.
 * @param {BrowserStorageCapabilities & { mediaLibrary: import('../../media_library').MediaLibrary }} capabilities
 * @param {ExclusiveDatabase} access
 * @param {number} limitBytes
 * @returns {Promise<void>}
 */
async function tidyIfWritten(capabilities, access, limitBytes) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return;
    if (knownStill(capabilities) && lastKnown?.tidied === true) return;
    await tidyBeforeCounting(capabilities, access, limitBytes, { thresholds: [limitBytes], floorShown: false });
}

module.exports = {
    RECOUNT_SHARE_OF_LIMIT,
    collectUnusedBlobs,
    recountCouldDecide,
    liveDatabaseAccess,
    openDatabaseAccess,
    passDatabaseAccess,
    knownStoredBytesUsage,
    storedBytesUsage,
    tidyBeforeCounting,
    tidyIfWritten,
    withLiveBrowserDatabase,
};
