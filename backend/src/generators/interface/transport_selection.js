/**
 * Which transport a synchronization or reset of this installation runs through.
 */

/** @typedef {import('./types').GeneratorsCapabilities} GeneratorsCapabilities */

const {
    gitInstallationRecoverySource,
    synchronizeNoLock,
    syncJournalReceiverFromHeld,
    syncJournalReceiverToSource,
    isSourceSnapshotIncorporated,
    resetJournalReceiverToSnapshot,
    skryniaSync,
} = require("../incremental_graph");
const { refuseBrowserRestoreAtOtherVersion } = require("./version_gate");

/**
 * The Journal front an operation is performed with.
 *
 * A synchronization of a receiver which retains Journal records is performed by the
 * Journal synchronization rather than by a fieldwise merge, and a reset of such a
 * receiver is performed by the Journal reset rather than by adopting the snapshot's
 * rows. The operation is given the front its mode names, so a reset which reaches a
 * Journal receiver resets it through the Journal instead of stopping at the missing
 * front. Each front runs with the running release's merge rules.
 *
 * @param {{ resetToHostname?: string } | undefined} options
 * @param {import('../incremental_graph').MergeOf} mergeOf
 * @returns {{ resetToHostname?: string, journalReset?: import('../incremental_graph/journal_publish').ResetReceiverToSnapshot, journalSync?: import('../incremental_graph/journal_publish').SyncReceiverToSource, journalSyncFromHeld?: import('../incremental_graph/journal_publish').SyncReceiverFromHeld, journalSourceIncorporated?: import('../incremental_graph/journal_publish').SourceIncorporatedCheck } | undefined}
 */
function withJournalSync(options, mergeOf) {
    if (options?.resetToHostname !== undefined) {
        return { ...options, journalReset: (request) => resetJournalReceiverToSnapshot({ ...request, mergeOf }) };
    }
    return {
        ...options,
        journalSync: (request) => syncJournalReceiverToSource({ ...request, mergeOf }),
        journalSyncFromHeld: (request) => syncJournalReceiverFromHeld({ ...request, mergeOf }),
        journalSourceIncorporated: isSourceSnapshotIncorporated,
    };
}

/**
 * Synchronize or reset through the transport this installation selected: the Skrynia
 * grant store when it has joined a Volodyslav folder on vau.place, Git otherwise.
 *
 * Both transports run the same Journal synchronization and reset; only how a peer's
 * held snapshot is read and how this installation publishes differ.
 *
 * @param {GeneratorsCapabilities} capabilities
 * @param {{ resetToHostname?: string } | undefined} options
 * @param {import('../incremental_graph').MergeOf} mergeOf - The running release's merge rule per node.
 * @returns {Promise<void>}
 */
async function synchronizeThroughSelectedTransport(capabilities, options, mergeOf) {
    const fronts = withJournalSync(options, mergeOf);
    if (!await skryniaSync.isSkryniaTransportSelected(capabilities)) {
        await synchronizeNoLock(capabilities, fronts);
        return;
    }
    const { journalReset, journalSyncFromHeld, journalSourceIncorporated } = fronts ?? {};
    if (options?.resetToHostname !== undefined && journalReset !== undefined) {
        await skryniaSync.resetSkryniaNoLock(capabilities, { target: options.resetToHostname, journalReset, mergeOf });
        return;
    }
    if (journalSyncFromHeld === undefined || journalSourceIncorporated === undefined) {
        throw new Error('the synchronization fronts are missing');
    }
    await skryniaSync.synchronizeSkryniaNoLock(capabilities, { journalSyncFromHeld, journalSourceIncorporated });
}

/**
 * The installation recovery source of the transport this installation selected, for
 * the absent-state decision (`database-lifecycle.md` §4). A browser's restore link that
 * brings data at another version is refused before anything is read or written, unless
 * the start may migrate from that version: that version's build restores it
 * (`version_gate.js`).
 * @param {GeneratorsCapabilities} capabilities
 * @param {import('../incremental_graph').MergeOf} mergeOf - The running release's merge rule per node.
 * @param {ReadonlyArray<string> | undefined} migrateFrom - The versions the start may migrate from.
 */
async function selectedInstallationRecoverySource(capabilities, mergeOf, migrateFrom) {
    if (!await skryniaSync.isSkryniaTransportSelected(capabilities)) {
        return gitInstallationRecoverySource(capabilities, mergeOf);
    }
    await refuseBrowserRestoreAtOtherVersion(capabilities, migrateFrom);
    return skryniaSync.skryniaInstallationRecoverySource(capabilities, mergeOf);
}

module.exports = { selectedInstallationRecoverySource, synchronizeThroughSelectedTransport };
