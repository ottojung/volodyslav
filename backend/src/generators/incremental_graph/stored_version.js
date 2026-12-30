/**
 * What a browser's database is at, read without opening the graph
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 *
 * The starter of the browser build asks each build's engine to open, and the engine
 * first reads the version the database is stored at: only that version, and the
 * versions the starter lists as ones to migrate from, may open it. Reading it opens
 * the root database alone, which checks no graph scheme, so any build can read what
 * any other build stored, and opens it to read only (`plainRead`): it loads no byte
 * count and writes nothing, so a browser whose storage is full can still read which
 * build is to open its data. A browser with no database yet has no version, and
 * nothing is created for it here.
 */

const path = require("path");
const { getRootDatabase, LIVE_DATABASE_WORKING_PATH, stringToJournalKey, versionToString } = require("./database");
const { RANGE_STUB_KEY_PREFIX } = require("./journal_store");

/** @typedef {import('./database/types').DatabaseCapabilities} DatabaseCapabilities */

/**
 * @typedef {object} StoredVersion
 * @property {string | undefined} version - The active replica's version; `undefined` when
 *   this browser has no database, or one that was never started.
 * @property {boolean} droppedJournal - Whether the active replica holds a dropped Journal
 *   range, which a migration reads back from vau.place.
 */

/**
 * The working-directory path of the live database, as `getRootDatabase` opens it.
 * @param {DatabaseCapabilities} capabilities
 * @returns {string}
 */
function liveDatabasePath(capabilities) {
    return path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
}

/**
 * Read the version the database is stored at, and whether it holds a dropped Journal
 * range. Opens the root database to read only, and closes it again.
 * @param {DatabaseCapabilities} capabilities
 * @returns {Promise<StoredVersion>}
 */
async function readStoredVersion(capabilities) {
    if ((await capabilities.checker.directoryExists(liveDatabasePath(capabilities))) === null) {
        return { version: undefined, droppedJournal: false };
    }
    const database = await getRootDatabase(capabilities, { plainRead: true });
    try {
        const stored = await database.getGlobalVersion();
        const journal = database.schemaStorageForReplica(database.currentReplicaName()).journal;
        let droppedJournal = false;
        for await (const key of journal.keys({
            gte: stringToJournalKey(RANGE_STUB_KEY_PREFIX),
            lt: stringToJournalKey(RANGE_STUB_KEY_PREFIX.slice(0, -1) + "}"),
            limit: 1,
        })) {
            droppedJournal = key !== undefined;
        }
        return { version: stored === undefined ? undefined : versionToString(stored), droppedJournal };
    } finally {
        await database.close();
    }
}

/**
 * Whether a `values` row of this browser's database names a blob whose bytes are not
 * stored here, so a migration may fetch it from vau.place. Reads every stub row once;
 * a Node database, or none at all, holds no such row. Opens the root database to read
 * only, and closes it again.
 * @param {DatabaseCapabilities} capabilities
 * @returns {Promise<boolean>}
 */
async function holdsDroppedValue(capabilities) {
    if ((await capabilities.checker.directoryExists(liveDatabasePath(capabilities))) === null) return false;
    const database = await getRootDatabase(capabilities, { plainRead: true });
    try {
        const storage = database.browserStorage();
        if (storage === undefined) return false;
        for (const sha256 of (await storage.namedValueBlobs()).keys()) {
            if ((await storage.readLocalBlob(sha256)) === undefined) return true;
        }
        return false;
    } finally {
        await database.close();
    }
}

module.exports = {
    holdsDroppedValue,
    readStoredVersion,
};
