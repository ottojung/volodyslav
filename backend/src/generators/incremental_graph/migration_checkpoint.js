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

/**
 * Whether the replica `name` holds any row.
 * @param {RootDatabase} rootDatabase
 * @param {import('./database/root_database').ReplicaName} name
 * @returns {Promise<boolean>}
 */
async function replicaHoldsRows(rootDatabase, name) {
    for await (const _key of rootDatabase.replicaNamespaceSublevel(name).keys({ limit: 1 })) {
        return true;
    }
    return false;
}

/**
 * Clear the replica a browser migration's cutover left behind, when the cutover stopped
 * after the pointer moved and before that replica was cleared (`cutOverMigration`). Such
 * a replica holds rows, is not the faithful mirror of anything (the pointer move dropped
 * its marker), and is at another version than the active replica. Until it is cleared it
 * holds a second copy of the data, and its rows, at a version no published state names,
 * keep every value they name from being dropped (`value_cache/synced.js`). Clearing it
 * loses nothing: a staged synchronization makes a replica that is no faithful mirror a
 * whole copy of the active one anyway (`replica_catch_up.js`). The caller holds the
 * exclusive lock, as an engine's start does. A Node database keeps its inactive replica.
 * @param {CheckpointCapabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @returns {Promise<boolean>} Whether a replica was cleared.
 */
async function clearReplicaLeftByCutOver(capabilities, rootDatabase) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return false;
    if (await rootDatabase.inactiveReplicaIsFaithful()) return false;
    const inactive = rootDatabase.otherReplicaName();
    const inactiveVersion = await rootDatabase.schemaStorageForReplica(inactive).global.get('version');
    const activeVersion = await rootDatabase.getSchemaStorage().global.get('version');
    if (inactiveVersion === activeVersion) return false;
    if (!(await replicaHoldsRows(rootDatabase, inactive))) return false;
    await rootDatabase.clearReplicaStorage(inactive);
    await rootDatabase._rawSync();
    return true;
}

module.exports = {
    checkpointMigrationWhereKept,
    clearReplicaLeftByCutOver,
    cutOverMigration,
};
