/**
 * Refuse a database which is an older copy of the one this device already saved in Git.
 *
 * Somebody can put an older copy of the live database back. Rendering it over the
 * device's checkpoint would take the newer entries off the device's branch, and from
 * there off every other device. So the copy is refused before anything is committed.
 */

const path = require('path');
const { defaultBranch } = require('../../../gitstore');
const { CHECKPOINT_WORKING_PATH, DATABASE_SUBPATH, LIVE_DATABASE_WORKING_PATH } = require('./paths');
const { readHeldSourceSummary } = require('./held_source_summary');
const { openHeldGitSnapshot } = require('./held_git_snapshot');
const { RENDERED_REPLICA, holdsRenderedDatabase, isAnotherHostsDatabase, withOwnLatestCheckpoint } =
    require('./own_checkpoint');
const { deriveCurrentInputKeys, parseGraphScheme, GRAPH_SCHEME_KEY } = require('./graph_scheme');
const { IDENTIFIERS_KEY } = require('./identifier_lookup');
const { LAST_NODE_INDEX_KEY } = require('./root_database');
const { parseIdentifierLookup } = require('./sync_merge_identifier_lookup');
const { compareIsoTimestamps } = require('./sync_merge_timestamps');

/** @typedef {import('./own_checkpoint').OwnCheckpointCapabilities & {logger: import('../../../logger').Logger}} Capabilities */
/** @typedef {import('./root_database').RootDatabase} RootDatabase */

const SAVED_IN_GIT =
    "The local database is an older copy than the one this host already saved in " +
    "Git, so it was not saved over it. Its newer entries are in this host's branch " +
    "of the generators repository. ";

const RESTORE_SAVED =
    "stop the server, move the " +
    `${LIVE_DATABASE_WORKING_PATH} directory away and start the server: it restores ` +
    "the saved database. Entries added after the older copy was put back exist only in " +
    "the directory you moved away.";

/**
 * The live database lacks history this host already saved in its checkpoint repository.
 */
class DatabaseBehindCheckpointError extends Error {
    /**
     * @param {{isPreJournal: boolean}} database - Whether the database is still the
     *   previous release's, which that release can go on using.
     */
    constructor({ isPreJournal }) {
        super(SAVED_IN_GIT + (isPreJournal
            ? "There are two ways to go on. To go on from the saved database, " + RESTORE_SAVED +
                " Or, if you added entries to the older copy with the previous release and want to " +
                `keep them: stop the server, move only the ${CHECKPOINT_WORKING_PATH} directory away, ` +
                "start the previous release again and synchronize with it (it reports the devices " +
                "which already run this release; that does no harm), and then start this release. " +
                "Entries saved after the older copy was made then come back from the other " +
                "devices, and those which no other device received stay in the Git history of " +
                "this host's branch."
            : "To go on from there, " + RESTORE_SAVED));
        this.name = "DatabaseBehindCheckpointError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is DatabaseBehindCheckpointError}
 */
function isDatabaseBehindCheckpointError(object) {
    return object instanceof DatabaseBehindCheckpointError;
}

/**
 * Refuse a database without the last records of the checkpoint `commit` holds.
 *
 * A checkpoint which continues the recorded render base needs no such check: the base is
 * stored in the database itself, so an older copy does not name the current commit.
 *
 * @param {Capabilities} capabilities
 * @param {RootDatabase} database
 * @param {string} workDir - A repository which holds `commit`.
 * @param {string} commit
 * @returns {Promise<void>}
 * @throws {DatabaseBehindCheckpointError}
 */
async function refuseDatabaseBehindCheckpoint(capabilities, database, workDir, commit) {
    const replica = database.currentReplicaName();
    const checkpoint = await readHeldSourceSummary(
        capabilities, workDir, commit, path.posix.join(DATABASE_SUBPATH, 'r'), replica
    );
    if (checkpoint === undefined) {
        return;
    }
    // Lazy require: the Journal publication front requires the database barrel.
    const { isBehindCheckpoint } = require('../journal_publish');
    if (await isBehindCheckpoint(
        database.schemaStorageForReplica(replica), database.getFingerprint(), checkpoint
    )) {
        throw new DatabaseBehindCheckpointError({ isPreJournal: false });
    }
}

/**
 * Refuse to migrate a database which is behind what this device saved.
 *
 * The local repository answers from its last commit. One which holds no database yet,
 * because it was lost or never made, says nothing, so then the device's branch on the
 * remote is asked. A remote which cannot be reached does not stop the migration: the first
 * synchronization compares the database with that branch before it joins it
 * (`publish_database.js`).
 *
 * @param {Capabilities} capabilities
 * @param {RootDatabase} database
 * @param {string} workDir - The local checkpoint repository.
 * @returns {Promise<void>}
 * @throws {DatabaseBehindCheckpointError}
 */
async function refuseMigrationBehindCheckpoint(capabilities, database, workDir) {
    if (await holdsRenderedDatabase(capabilities, path.join(workDir, '.git'), 'HEAD')) {
        await refuseDatabaseBehindCheckpoint(capabilities, database, workDir, 'HEAD');
        return;
    }
    try {
        await withOwnLatestCheckpoint(capabilities, workDir, async (checkpoint) => {
            if (checkpoint !== null) {
                await refuseDatabaseBehindCheckpoint(capabilities, database, checkpoint, 'HEAD');
            }
        });
    } catch (error) {
        if (isDatabaseBehindCheckpointError(error)) {
            throw error;
        }
        capabilities.logger.logWarning(
            { error },
            "Could not compare the database with this host's branch; the next synchronization does"
        );
    }
}

/**
 * Refuse to upgrade a pre-Journal database which this device's own latest checkpoint has
 * left behind.
 *
 * It has no records to compare, so three facts are, each of which only an older copy can
 * show:
 *
 * - the checkpoint holds a Journal under another version. The upgrade was already done
 *   once, and a database the previous release went on using and synchronized has that
 *   release's checkpoint as the latest one;
 * - the checkpoint gave out more node numbers. No release ever takes one back;
 * - a node without inputs, which is where everything the user enters is kept, is missing.
 *   A synchronization never deletes such a node. It does delete nodes with several inputs, so
 *   those say nothing;
 * - the entry list was modified earlier than in the checkpoint and lacks an entry which the
 *   checkpoint has. The time alone does not show it: a clock which was ahead and has been
 *   corrected since gives a newer list an earlier time.
 *
 * Right after a reset the checkpoint can be the other device's database. It is not
 * compared, because the reset may not have reached the live database.
 *
 * @param {Capabilities} capabilities
 * @param {RootDatabase} database
 * @returns {Promise<void>}
 * @throws {DatabaseBehindCheckpointError}
 */
async function refusePreJournalDatabaseBehindCheckpoint(capabilities, database) {
    const repository = path.join(capabilities.environment.workingDirectory(), CHECKPOINT_WORKING_PATH);
    await withOwnLatestCheckpoint(capabilities, repository, async (checkpoint) => {
        if (checkpoint === null || await isAnotherHostsDatabase(capabilities, checkpoint, defaultBranch(capabilities))) {
            return;
        }
        const replica = database.currentReplicaName();
        const saved = await readHeldSourceSummary(capabilities, checkpoint, 'HEAD', RENDERED_REPLICA, replica);
        if (
            (saved !== undefined && saved.version !== await database.getGlobalVersion()) ||
            await holdsLaterInput(capabilities, database, checkpoint)
        ) {
            throw new DatabaseBehindCheckpointError({ isPreJournal: true });
        }
    });
}

/**
 * Whether a checkpoint of this database holds a node number or an input it lacks.
 *
 * @param {Capabilities} capabilities
 * @param {RootDatabase} database
 * @param {string} checkpoint
 * @returns {Promise<boolean>}
 */
async function holdsLaterInput(capabilities, database, checkpoint) {
    const replica = database.currentReplicaName();
    const storage = database.schemaStorageForReplica(replica);
    const held = await openHeldGitSnapshot(capabilities, checkpoint, 'HEAD', RENDERED_REPLICA, replica);
    const [fingerprint, savedIndex, savedIdentifiers, savedScheme] = await held.readValues(
        ['fingerprint', LAST_NODE_INDEX_KEY, IDENTIFIERS_KEY, GRAPH_SCHEME_KEY]
            .map((key) => ({ sublevel: 'global', key }))
    );
    if (fingerprint !== database.getFingerprint() || savedIdentifiers === undefined) {
        return false;
    }
    const ownIndex = await storage.global.get(LAST_NODE_INDEX_KEY);
    if (typeof savedIndex === 'number' && typeof ownIndex === 'number' && savedIndex > ownIndex) {
        return true;
    }
    const scheme = parseGraphScheme(savedScheme);
    const own = parseIdentifierLookup(await storage.global.get(IDENTIFIERS_KEY), 'pre-Journal database');
    const inputs = [...parseIdentifierLookup(savedIdentifiers, 'own checkpoint').idToKey]
        .filter(([, key]) => deriveCurrentInputKeys(scheme, key).length === 0);
    for (const [savedIdentifier, key] of inputs) {
        const identifier = own.keyToId.get(String(key));
        if (identifier === undefined) {
            return true;
        }
        const [savedTimestamps, savedValue] = await held.readValues([
            { sublevel: 'timestamps', key: savedIdentifier },
            { sublevel: 'values', key: savedIdentifier },
        ]);
        const timestamps = await storage.timestamps.get(identifier);
        if (
            compareIsoTimestamps(timestamps?.modifiedAt, modifiedAtOf(savedTimestamps)) < 0 &&
            lacksEntryOf(await storage.values.get(identifier), savedValue)
        ) {
            return true;
        }
    }
    return false;
}

/**
 * The ids of the entries a stored entry list holds; none for any other value.
 *
 * @param {unknown} value
 * @returns {Array<unknown>}
 */
function entryIdsOf(value) {
    if (typeof value !== 'object' || value === null || !('type' in value) || value.type !== 'all_events' ||
        !('events' in value) || !Array.isArray(value.events)) {
        return [];
    }
    return value.events.map((event) => event?.id);
}

/**
 * @param {unknown} ownValue
 * @param {unknown} savedValue
 * @returns {boolean}
 */
function lacksEntryOf(ownValue, savedValue) {
    const own = new Set(entryIdsOf(ownValue));
    return entryIdsOf(savedValue).some((id) => !own.has(id));
}

/**
 * @param {unknown} timestamps
 * @returns {string | undefined}
 */
function modifiedAtOf(timestamps) {
    return typeof timestamps === 'object' && timestamps !== null && 'modifiedAt' in timestamps &&
        typeof timestamps.modifiedAt === 'string' ? timestamps.modifiedAt : undefined;
}

module.exports = {
    DatabaseBehindCheckpointError,
    isDatabaseBehindCheckpointError,
    refuseDatabaseBehindCheckpoint,
    refuseMigrationBehindCheckpoint,
    refusePreJournalDatabaseBehindCheckpoint,
};
