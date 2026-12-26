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
 * then; after it the old replica is cleared (`migration_runner.js`), and the device's
 * published Journal on vau.place is its record. So a browser migration takes no checkpoint.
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

/**
 * Move the replica pointer to a verified migration target and sync it to disk. A
 * browser then clears the replica the cut leaves: it stays at the old version, so no
 * drop may free its rows, and the next staged synchronization replaces it whole anyway
 * (`journal_publish/replica_catch_up.js`), so until then it would only hold a second
 * copy of the data. Its mirror marker is dropped with the pointer move. A Node database
 * keeps it as it was.
 * @param {CheckpointCapabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @param {import('./database/root_database').ReplicaName} fromReplica
 * @param {import('./database/root_database').ReplicaName} toReplica
 * @returns {Promise<void>}
 */
async function cutOverMigration(capabilities, rootDatabase, fromReplica, toReplica) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') {
        await rootDatabase.setCurrentReplicaPointer(toReplica);
        await rootDatabase._rawSync();
        return;
    }
    await rootDatabase.setCurrentReplicaPointer(toReplica, { abandonLeftReplica: true });
    await rootDatabase._rawSync();
    await rootDatabase.clearReplicaStorage(fromReplica);
}

module.exports = {
    checkpointMigrationWhereKept,
    cutOverMigration,
};
