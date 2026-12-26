/**
 * The checkpoint a version migration runs inside, where the installation keeps one.
 */

const { checkpointMigration } = require("./database");

/** @typedef {import('./database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('./database/gitstore').CheckpointCapabilities} CheckpointCapabilities */

/**
 * Run a migration inside the checkpoint this installation keeps
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 *
 * A Node installation renders its database into its Git checkpoint repository before
 * and after the migration, and refuses to migrate a copy older than the one it saved
 * there (`checkpointMigration`). A browser database has no Git and no checkpoint
 * repository, and its database is never replaced by copied files: a browser starts
 * from a join. Its migration builds the target in the inactive replica and moves the
 * replica pointer only once the target is verified, so the old replica stays whole until
 * then and stays as the inactive replica after it; the device's published Journal on
 * vau.place is its record beyond that. So a browser migration takes no checkpoint.
 *
 * @template T
 * @param {CheckpointCapabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @param {string} preMessage
 * @param {string} postMessage
 * @param {() => Promise<T>} callback
 * @returns {Promise<T>}
 */
async function checkpointMigrationWhereKept(capabilities, rootDatabase, preMessage, postMessage, callback) {
    if (capabilities.levelDatabase.databaseKind === 'browser') {
        return await callback();
    }
    return await checkpointMigration(capabilities, rootDatabase, preMessage, postMessage, callback);
}

module.exports = {
    checkpointMigrationWhereKept,
};
