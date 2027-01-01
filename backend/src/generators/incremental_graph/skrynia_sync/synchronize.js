/**
 * Synchronization over the Skrynia grant store
 * (`docs/specs/skrynia-journal-sync.md` §Publish, §Read peers and import).
 *
 * Publish first, then read peers, every time: this device's own records are in its
 * folder before it imports anything (`database-lifecycle.md` §4.1). Each peer is pinned
 * by one state read and imported through the Journal's held synchronization, which reads
 * only the records the receiver is missing, stages on the inactive replica and moves the
 * replica pointer. One peer's failure is recorded and the others continue. A device an
 * owner device disconnected is no peer (`listPeers`), and a disconnected device does not
 * synchronize at all: it says so, and publishes and imports nothing.
 *
 * A browser that imported something publishes once more at the end, so the records it
 * got from other devices are in its own folder now rather than at its next
 * synchronization: until then its storage limit may drop none of them, nor any value
 * whose record is one of them (`docs/specs/skrynia-local-storage-limit.md`, "What may
 * be dropped"). That publish is the one the next synchronization would make first, so
 * what vau.place holds is the same; a failure to reach vau.place there is logged and
 * left to the next synchronization, which resumes it from the outbox. A Node install
 * keeps everything locally and publishes as before.
 *
 * Callers hold the engine's lock for the whole call, as for every synchronization.
 */

const path = require('path');
const {
    getRootDatabase,
    JournalDatabaseNotStartedError,
    LIVE_DATABASE_WORKING_PATH,
    SyncMergeAggregateError,
} = require('../database');
const { publishLocalJournal } = require('./publish');
const { isDisconnected, labelOf, listPeers, pinPeer } = require('./peers');
const { isJournalVersionCompatibilityError } = require('../journal');
const { makePeerReader, isSegmentMissingError } = require('./peer_reader');
const { openJoinedTransport } = require('./transport');
const { claimRegistration } = require('./registration');
const { JournalRequiredError, StoreIntegrityError } = require('./errors');
const { uploadPendingMedia } = require('./media');
const { cleanUpInvitations } = require('./invitations');
const { takeUpCacheFolder } = require('./cache_token');
const { isUnreachableError, withCacheFetching } = require('./cache_items');

/** @typedef {import('../database/synchronize').Capabilities & import('./transport').TransportCapabilities & import('./media').MediaCapabilities} SkryniaCapabilities */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../journal_publish').SyncReceiverFromHeld} SyncReceiverFromHeld */
/** @typedef {import('../journal_publish').SourceIncorporatedCheck} SourceIncorporatedCheck */

/**
 * @typedef {object} SkryniaSyncOptions
 * @property {SyncReceiverFromHeld} journalSyncFromHeld
 * @property {SourceIncorporatedCheck} journalSourceIncorporated
 */

/**
 * @param {RootDatabase} rootDatabase
 * @returns {Promise<boolean>}
 */
async function carriesJournal(rootDatabase) {
    const storage = rootDatabase.schemaStorageForReplica(rootDatabase.currentReplicaName());
    for await (const _key of storage.journal.keys()) {
        return true;
    }
    return false;
}

/**
 * Import one pinned peer. Returns whether the active replica changed.
 * @param {SkryniaCapabilities} capabilities
 * @param {{ rootDatabase: RootDatabase }} state
 * @param {import('../../../skrynia').GrantClient} client
 * @param {import('../../../skrynia').Root} root
 * @param {import('./peer_reader').PinnedPeer} pinned
 * @param {SkryniaSyncOptions} options
 * @returns {Promise<boolean>}
 */
async function importPeer(capabilities, state, client, root, pinned, options) {
    const reader = makePeerReader(client, root, pinned);
    const replica = state.rootDatabase.currentReplicaName();
    /** @type {boolean} */
    let incorporated;
    try {
        incorporated = await options.journalSourceIncorporated({
            receiverStorage: state.rootDatabase.schemaStorageForReplica(replica),
            receiverJournal: state.rootDatabase.replicaJournalSublevel(replica),
            receiverFingerprint: state.rootDatabase.getFingerprint(),
            source: reader.summary(),
        });
    } catch (error) {
        capabilities.logger.logDebug({ device: pinned.device.name, error }, 'Could not decide whether a peer is incorporated; importing it');
        incorporated = false;
    }
    if (incorporated) {
        capabilities.logger.logInfo({ device: pinned.device.name }, 'Peer is already incorporated; skipping import');
        return false;
    }
    const result = await options.journalSyncFromHeld({
        database: state.rootDatabase,
        capabilities,
        held: reader.held,
        importBound: Number.MAX_SAFE_INTEGER,
    });
    if (result === undefined) {
        throw new StoreIntegrityError(
            `the state of ${pinned.device.name} does not hold the records its committed writer state names`);
    }
    capabilities.logger.logInfo(
        { device: pinned.device.name, changed: result.changed, objectsRead: reader.requestCount() },
        'Imported peer');
    return result.changed;
}

/**
 * A browser's publish after its imports (see the header). A failure to reach vau.place
 * is left to the next synchronization; any other failure fails the synchronization.
 * @param {SkryniaCapabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @param {import('./publish').PublishContext} context
 * @returns {Promise<void>}
 */
async function republishImported(capabilities, rootDatabase, context) {
    try {
        const again = await publishLocalJournal(rootDatabase, context);
        capabilities.logger.logInfo({ published: again.published, counter: again.counter }, 'Published what was imported to vau.place');
    } catch (error) {
        if (!isUnreachableError(error)) throw error;
        capabilities.logger.logWarning({ error }, 'Could not publish what was imported; the next synchronization does');
    }
}

/**
 * Synchronize with vau.place. The caller holds the exclusive lock, so this is a
 * maintenance pass, and a dropped Journal range it meets is fetched from this browser's
 * cache folder (`cache_items.js`).
 * @param {SkryniaCapabilities} capabilities
 * @param {SkryniaSyncOptions} options
 * @returns {Promise<void>}
 */
async function synchronizeSkryniaNoLock(capabilities, options) {
    const liveDatabasePath = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
    if ((await capabilities.checker.directoryExists(liveDatabasePath)) === null) {
        throw new JournalDatabaseNotStartedError('synchronization');
    }
    const transport = await openJoinedTransport(capabilities);
    await withCacheFetching(capabilities, transport, async () => await synchronizeInPass(capabilities, options, transport));
}

/** What the page says on a device an owner device disconnected. */
const DISCONNECTED_WORDS = 'This device is disconnected, so it doesn\'t sync: its entries don\'t reach other devices and theirs don\'t reach it. An owner device can reconnect it on the Devices page.';

/**
 * What a browser's page says, in plain words, of a peer it could not import because it
 * runs another version; `undefined` for any other failure, and on a Node install, whose
 * words stay as they were. The technical text stays in the failure's message.
 * @param {SkryniaCapabilities} capabilities
 * @param {import('../../../skrynia').GrantClient} client
 * @param {import('../../../skrynia').TransportSettings} settings
 * @param {import('../../../skrynia').DeviceName} device
 * @param {unknown} error
 * @returns {Promise<string | undefined>}
 */
async function plainWordsOf(capabilities, client, settings, device, error) {
    if (capabilities.levelDatabase.databaseKind !== 'browser' || !isJournalVersionCompatibilityError(error)) return undefined;
    const label = await labelOf(client, settings, device);
    return `This device and ${label} run different versions of Volodyslav, so they don't sync: entries saved on one don't reach the other until both run the same version. Settings says whether an update waits here.`;
}

/**
 * @param {SkryniaCapabilities} capabilities
 * @param {SkryniaSyncOptions} options
 * @param {Awaited<ReturnType<typeof openJoinedTransport>>} transport - Closed when the pass ends.
 * @returns {Promise<void>}
 */
async function synchronizeInPass(capabilities, options, transport) {
    const { store, settings, client } = transport;
    /** @type {{ rootDatabase: RootDatabase }} */
    const state = { rootDatabase: await getRootDatabase(capabilities) };
    /** @type {Array<{ hostname: string, message: string, plain?: string | undefined }>} */
    const failures = [];
    try {
        if (!await carriesJournal(state.rootDatabase)) {
            throw new JournalRequiredError('the local database holds no Journal state; start it before synchronizing');
        }
        if (await isDisconnected(client, settings, settings.device)) {
            throw new SyncMergeAggregateError([{
                hostname: settings.device.name, message: 'this device is disconnected, so it does not synchronize', plain: DISCONNECTED_WORDS,
            }]);
        }
        // A new device's folder is registered at its first synchronization, once its
        // database has the fingerprint that becomes the folder's writer.
        await claimRegistration(client, settings, store, state.rootDatabase.getFingerprint(),
            capabilities.datetime.now().toISOString());
        const context = {
            client, settings, store,
            nowMillis: () => capabilities.datetime.now().toMillis(),
            mediaReady: async () => { await uploadPendingMedia(capabilities, client, settings, store); },
        };
        const published = await publishLocalJournal(state.rootDatabase, context);
        capabilities.logger.logInfo({ published: published.published, counter: published.counter }, 'Published to vau.place');
        let imported = false;
        for (const device of await listPeers(client, settings)) {
            try {
                for (let attempt = 0; ; attempt += 1) {
                    const pinned = await pinPeer(client, settings, store, device);
                    if (pinned === 'absent') break;
                    try {
                        if (await importPeer(capabilities, state, client, settings.root, pinned, options)) {
                            imported = true;
                            await state.rootDatabase.close();
                            state.rootDatabase = await getRootDatabase(capabilities);
                        }
                    } catch (error) {
                        // A segment replaced under a state read moments ago: read the state again, once.
                        if (isSegmentMissingError(error) && attempt === 0) continue;
                        throw error;
                    }
                    await store.writePeerSeen(device.name, { counter: pinned.state.counter, sha: pinned.sha });
                    break;
                }
            } catch (error) {
                failures.push({
                    hostname: device.name,
                    message: error instanceof Error ? error.message : String(error),
                    plain: await plainWordsOf(capabilities, client, settings, device, error),
                });
                capabilities.logger.logInfo({ device: device.name, error }, 'Failed to import peer; continuing with the others');
            }
        }
        if (capabilities.levelDatabase.databaseKind === 'browser' && imported) {
            await republishImported(capabilities, state.rootDatabase, context);
        }
        if (capabilities.levelDatabase.databaseKind === 'browser') {
            // A browser takes up the cache folder an owner device gave it; a Node
            // database keeps everything locally and has none.
            try {
                await takeUpCacheFolder(client, settings, store);
            } catch (error) {
                capabilities.logger.logWarning({ error }, 'Could not take up this browser\'s cache folder; trying again next time');
            }
        }
        try {
            await cleanUpInvitations(client, settings, store, capabilities.datetime.now().toISOString());
        } catch (error) {
            capabilities.logger.logWarning({ error }, 'Could not delete used invitations; trying again next time');
        }
    } finally {
        await state.rootDatabase.close();
        await store.close();
    }
    if (failures.length > 0) {
        throw new SyncMergeAggregateError(failures);
    }
}

module.exports = {
    synchronizeSkryniaNoLock,
};
