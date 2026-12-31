/**
 * A browser build runs only on data at its own version
 * (`docs/specs/skrynia-browser-runtime.md`, "An update is one switch"). Its engine
 * migrates only where the starter asked it to, through the open decision
 * (`backend/src/browser/engine_open.js`): data at another version that reaches it
 * after it opened, as a restore link's data does, is left as it is, and the starter
 * then opens the data's own build or runs the update. A Node installation migrates at
 * start, as before.
 *
 * Data a restore link brings at another version is not even restored by this build:
 * restoring computes the database with the build's own merge rules and storage code, so
 * only the build of that version restores it, and this build then updates it if it may.
 */

const { skryniaSync, versionToString } = require("../incremental_graph");
const { getVersion } = require("../../version");

/** @typedef {import('./types').GeneratorsCapabilities} GeneratorsCapabilities */
/** @typedef {import('../incremental_graph/database/root_database').RootDatabase} RootDatabase */

class OtherVersionError extends Error {
    /**
     * @param {string} storedVersion
     * @param {string} ownVersion
     */
    constructor(storedVersion, ownVersion) {
        super(`The data is at Volodyslav ${storedVersion}, and this build is ${ownVersion}: it opens only its own version`);
        this.name = "OtherVersionError";
        this.storedVersion = storedVersion;
        this.ownVersion = ownVersion;
    }
}

/**
 * @param {unknown} object
 * @returns {object is OtherVersionError}
 */
function isOtherVersionError(object) {
    return object instanceof OtherVersionError;
}

/**
 * Refuse, in a browser, to open `database` when it is at another version than this
 * build's, unless `migrateFrom` names that version. A Node installation reads nothing
 * here.
 * @param {GeneratorsCapabilities} capabilities
 * @param {RootDatabase} database
 * @param {ReadonlyArray<string> | undefined} migrateFrom
 */
async function refuseUnaskedBrowserMigration(capabilities, database, migrateFrom) {
    // A Node installation, or a test's host that names no database kind, migrates as before.
    if (capabilities.levelDatabase?.databaseKind !== "browser") return;
    const storedVersion = await database.getGlobalVersion();
    if (storedVersion === undefined) return;
    const stored = versionToString(storedVersion);
    const own = versionToString(database.getVersion());
    if (stored === own || (migrateFrom ?? []).includes(stored)) return;
    throw new OtherVersionError(stored, own);
}

/**
 * Refuse, in a browser, to restore a restore link's data at another version than this
 * build's, before anything is written: the starter then opens the build of that version
 * (`backend/src/browser/engine_open.js`), or, where that build can't be had, opens
 * nothing and says so. No build restores such data to migrate it: only a published
 * browser release is proven to come before a newer one (the release step publishes only
 * descendants), and the data of a Node device, a dev build or an unpublished version
 * may hold changes that this build's code does not know. A Node installation reads
 * nothing here.
 * @param {GeneratorsCapabilities} capabilities
 */
async function refuseBrowserRestoreAtOtherVersion(capabilities) {
    if (capabilities.levelDatabase?.databaseKind !== "browser") return;
    const stored = await skryniaSync.restoreLinkVersion(capabilities);
    if (stored === undefined) return;
    const own = await getVersion(capabilities);
    if (stored !== own) throw new OtherVersionError(stored, own);
}

module.exports = {
    isOtherVersionError,
    refuseBrowserRestoreAtOtherVersion,
    refuseUnaskedBrowserMigration,
};
