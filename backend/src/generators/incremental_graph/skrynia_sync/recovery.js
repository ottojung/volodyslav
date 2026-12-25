/**
 * Installation recovery over the grant store
 * (`docs/specs/skrynia-journal-sync.md` §Absent restore, `database-lifecycle.md` §4).
 *
 * An installation whose invitation names no folder to continue is new: its recovery
 * answer is definite absence, and startup creates it fresh. A re-issued device
 * (decision D6) continues the writer of the folder its invitation names:
 * - that folder's state is definitely absent (`object_not_found`) → fresh creation;
 * - any other failure → indeterminate, so startup fails rather than create fresh;
 * - present → this device first registers its own new folder to the old writer, which
 *   only one installation can do, and then restores every record the old state names.
 *
 * Continuation safety holds because the old folder's tokens were revoked before the
 * restore link was made, so the old state is frozen and never moved backwards, and the
 * writer continues in exactly one new folder.
 */

const skrynia = require('../../../skrynia');
const { makeInstallationRecoverySource } = require('../journal_recovery_source');
const { snapshotFromHeldRecords } = require('../journal_git_recovery');
const { makePeerReader } = require('./peer_reader');
const { readAllRecords } = require('./records');
const { openJoinedTransport } = require('./transport');
const { claimRegistration } = require('./registration');

/** @typedef {import('./synchronize').SkryniaCapabilities} SkryniaCapabilities */

/**
 * @param {SkryniaCapabilities} capabilities
 * @param {import('../journal').MergeOf} mergeOf - The running release's merge rule per node.
 */
function skryniaInstallationRecoverySource(capabilities, mergeOf) {
    return makeInstallationRecoverySource({
        async queryInstallationRecovery() {
            const { store, settings, client } = await openJoinedTransport(capabilities);
            try {
                if (settings.restoreFrom === undefined) return null;
                const old = settings.restoreFrom;
                /** @type {Uint8Array} */
                let bytes;
                try {
                    bytes = (await client.get(skrynia.stateKey(settings.root, old))).value;
                } catch (error) {
                    if (skrynia.isRefusal(error, 'object_not_found')) return null;
                    throw error;
                }
                const state = skrynia.parseDeviceState(bytes);
                await claimRegistration(client, settings, store, state.fingerprint, capabilities.datetime.now().toISOString());
                const reader = makePeerReader(client, settings.root, { device: old, state, sha: skrynia.sha256Hex(bytes) });
                const streams = await readAllRecords(reader, state);
                return await snapshotFromHeldRecords({
                    streams,
                    fingerprint: state.fingerprint,
                    writerStateValue: JSON.parse(state.writerState),
                    lastNodeIndex: state.lastNodeIndex,
                    graphSchemeString: state.graphScheme,
                    databaseVersion: state.databaseVersion,
                    mergeOf,
                });
            } finally {
                await store.close();
            }
        },
    });
}

module.exports = {
    skryniaInstallationRecoverySource,
};
