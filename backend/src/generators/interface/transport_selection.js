/**
 * Which transport a synchronization or reset of this installation runs through.
 */

/** @typedef {import('./types').GeneratorsCapabilities} GeneratorsCapabilities */

const {
    synchronizeNoLock,
    syncJournalReceiverFromHeld,
    syncJournalReceiverToSource,
    isSourceSnapshotIncorporated,
    resetJournalReceiverToSnapshot,
    skryniaSync,
} = require("../incremental_graph");

/**
 * The Journal front an operation is performed with.
 *
 * A synchronization of a receiver which retains Journal records is performed by the
 * Journal synchronization rather than by a fieldwise merge, and a reset of such a
 * receiver is performed by the Journal reset rather than by adopting the snapshot's
 * rows. The operation is given the front its mode names, so a reset which reaches a
 * Journal receiver resets it through the Journal instead of stopping at the missing
 * front.
 *
 * @param {{ resetToHostname?: string } | undefined} options
 * @returns {{ resetToHostname?: string, journalReset?: import('../incremental_graph/journal_publish').ResetReceiverToSnapshot, journalSync?: import('../incremental_graph/journal_publish').SyncReceiverToSource, journalSyncFromHeld?: import('../incremental_graph/journal_publish').SyncReceiverFromHeld, journalSourceIncorporated?: import('../incremental_graph/journal_publish').SourceIncorporatedCheck } | undefined}
 */
function withJournalSync(options) {
    if (options?.resetToHostname !== undefined) {
        return { ...options, journalReset: resetJournalReceiverToSnapshot };
    }
    return {
        ...options,
        journalSync: syncJournalReceiverToSource,
        journalSyncFromHeld: syncJournalReceiverFromHeld,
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
 * @returns {Promise<void>}
 */
async function synchronizeThroughSelectedTransport(capabilities, options) {
    if (!await skryniaSync.isSkryniaTransportSelected(capabilities)) {
        await synchronizeNoLock(capabilities, withJournalSync(options));
        return;
    }
    if (options?.resetToHostname !== undefined) {
        await skryniaSync.resetSkryniaNoLock(capabilities, {
            target: options.resetToHostname,
            journalReset: resetJournalReceiverToSnapshot,
        });
        return;
    }
    await skryniaSync.synchronizeSkryniaNoLock(capabilities, {
        journalSyncFromHeld: syncJournalReceiverFromHeld,
        journalSourceIncorporated: isSourceSnapshotIncorporated,
    });
}

module.exports = { synchronizeThroughSelectedTransport };
