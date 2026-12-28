/**
 * Reset to another device over the grant store
 * (`docs/specs/skrynia-journal-sync.md` §Reset to another device, decision D2).
 *
 * The target's graph is not published, so the reset projects the target from its
 * records: `PS = project(S.records)`, exactly as restore does. That image is written
 * into the receiver's inactive replica, and the Journal reset then reads it there as its
 * held snapshot, publishes `Jreset + project(Jreset)` into the same replica in one batch
 * and moves the replica pointer. The receiver keeps its own identity throughout and
 * publishes the outcome in its own folder. In a browser, the values it had dropped and
 * the reset wrote back are dropped again once that publish is confirmed, or at once
 * when the reset fails before its cutover (`reset_drops.js`).
 */

const path = require('path');
const skrynia = require('../../../skrynia');
const {
    getRootDatabase,
    JournalDatabaseNotStartedError,
    LIVE_DATABASE_WORKING_PATH,
} = require('../database');
const { materializeSnapshotInto } = require('../journal_recovery_source');
const { snapshotFromHeldRecords } = require('../journal_git_recovery');
const { listPeers, pinPeer } = require('./peers');
const { makePeerReader } = require('./peer_reader');
const { openJoinedTransport } = require('./transport');
const { withResetCacheFetching } = require('./cache_items');
const { publishLocalJournal } = require('./publish');
const { dropAgainAfterFailedReset, dropAgainAfterReset, droppedValuesOf } = require('./reset_drops');
const { uploadPendingMedia } = require('./media');
const { readAllRecords } = require('./records');
const { JournalRequiredError } = require('./errors');

/** @typedef {import('./synchronize').SkryniaCapabilities} SkryniaCapabilities */
/** @typedef {import('../journal_publish').ResetReceiverToSnapshot} ResetReceiverToSnapshot */

class ResetTargetNotFoundError extends Error {
    /** @param {string} target */
    constructor(target) {
        super(`no published device is named or labelled ${JSON.stringify(target)}`);
        this.name = 'ResetTargetNotFoundError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is ResetTargetNotFoundError}
 */
function isResetTargetNotFoundError(object) {
    return object instanceof ResetTargetNotFoundError;
}

/**
 * @param {import('../../../skrynia').GrantClient} client
 * @param {import('../../../skrynia').TransportSettings} settings
 * @param {string} target - A device name, or a device's label.
 * @returns {Promise<import('../../../skrynia').DeviceName>}
 */
async function findDevice(client, settings, target) {
    for (const device of await listPeers(client, settings)) {
        if (device.name === target) return device;
        const { value } = await client.get(skrynia.registrationKey(settings.root, device));
        const label = JSON.parse(skrynia.fromUtf8(value))['label'];
        if (label === target) return device;
    }
    throw new ResetTargetNotFoundError(target);
}

/**
 * The names a reset can target: each other device's label when it is a valid
 * hostname, else its device name (both are accepted by the reset).
 * @param {import('./transport').TransportCapabilities} capabilities
 * @returns {Promise<Array<string>>}
 */
async function listResetTargets(capabilities) {
    const { store, settings, client } = await openJoinedTransport(capabilities);
    try {
        /** @type {Array<string>} */
        const names = [];
        for (const device of await listPeers(client, settings)) {
            const { value } = await client.get(skrynia.registrationKey(settings.root, device));
            const label = JSON.parse(skrynia.fromUtf8(value))['label'];
            names.push(typeof label === 'string' && /^[0-9A-Za-z_-]+$/.test(label) ? label : device.name);
        }
        return [...new Set(names)].sort();
    } finally {
        await store.close();
    }
}

/**
 * Reset to another device's published state. The caller holds the exclusive lock, so
 * this is a maintenance pass that fetches the dropped Journal ranges it meets
 * (`cache_items.js`); one it cannot fetch for want of vau.place fails it with
 * `NeedsVauPlaceError`.
 * @param {SkryniaCapabilities} capabilities
 * @param {{ target: string, journalReset: ResetReceiverToSnapshot, mergeOf: import('../journal').MergeOf }} options
 * @returns {Promise<void>}
 */
async function resetSkryniaNoLock(capabilities, options) {
    const livePath = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
    if ((await capabilities.checker.directoryExists(livePath)) === null) {
        throw new JournalDatabaseNotStartedError('reset');
    }
    const transport = await openJoinedTransport(capabilities);
    await withResetCacheFetching(capabilities, transport, async () => await resetInPass(capabilities, options, transport));
}

/**
 * @param {SkryniaCapabilities} capabilities
 * @param {{ target: string, journalReset: ResetReceiverToSnapshot, mergeOf: import('../journal').MergeOf }} options
 * @param {Awaited<ReturnType<typeof openJoinedTransport>>} transport - Closed when the pass ends.
 * @returns {Promise<void>}
 */
async function resetInPass(capabilities, options, transport) {
    const { store, settings, client } = transport;
    let database = await getRootDatabase(capabilities);
    const context = {
        client, settings, store,
        nowMillis: () => capabilities.datetime.now().toMillis(),
        mediaReady: async () => { await uploadPendingMedia(capabilities, client, settings, store); },
    };
    /** @type {import('./reset_drops').DroppedValues} */
    let dropped = new Set();
    let cutOver = false;
    try {
        const receiver = database.schemaStorageForReplica(database.currentReplicaName());
        let started = false;
        for await (const key of receiver.journal.keys()) { started = key !== undefined; break; }
        if (!started) throw new JournalRequiredError('a reset needs a started database that holds Journal state');
        await publishLocalJournal(database, context);
        dropped = await droppedValuesOf(database);
        const device = await findDevice(client, settings, options.target);
        const pinned = await pinPeer(client, settings, store, device);
        if (pinned === 'absent') throw new ResetTargetNotFoundError(options.target);
        const reader = makePeerReader(client, settings.root, pinned);
        const snapshot = await snapshotFromHeldRecords({
            streams: await readAllRecords(reader, pinned.state),
            fingerprint: pinned.state.fingerprint,
            writerStateValue: JSON.parse(pinned.state.writerState),
            lastNodeIndex: pinned.state.lastNodeIndex,
            graphSchemeString: pinned.state.graphScheme,
            databaseVersion: pinned.state.databaseVersion,
            mergeOf: options.mergeOf,
        });
        const inactive = database.otherReplicaName();
        await database.clearReplicaStorage(inactive);
        await materializeSnapshotInto(database.schemaStorageForReplica(inactive), snapshot, options.mergeOf);
        const changed = await options.journalReset({
            database, capabilities, receiver: database.currentReplicaName(), source: inactive,
        });
        cutOver = changed;
        if (changed) {
            await database.close();
            database = await getRootDatabase(capabilities);
        }
        await publishLocalJournal(database, context);
        await dropAgainAfterReset(capabilities, database, dropped, transport);
    } catch (error) {
        // Before the cutover the receiver is as it was but for the values written back.
        if (!cutOver) await dropAgainAfterFailedReset(capabilities, database, dropped);
        throw error;
    } finally {
        await database.close();
        await store.close();
    }
}

module.exports = {
    listResetTargets,
    isResetTargetNotFoundError,
    resetSkryniaNoLock,
};
