/**
 * Bringing the inactive replica up to the active one by the Journal records between them.
 *
 * A synchronization stages into the inactive replica and then moves the replica pointer
 * (`incremental-graph-synchronization.md` REQ-SYNC-02). Staging must start from a replica
 * that already holds the active replica's state, so that the synchronization writes only
 * its own change into it. The inactive replica is the one the pointer last left, which
 * still holds what it held then (`database/replica_mirror.js`), so it is the projection
 * of an older Journal, and that Journal is a prefix of the active replica's: the active
 * replica's journal only grew since, by local publications and by the synchronization
 * that moved the pointer.
 *
 * Both replicas are projections of their Journals, so they differ only in the keys the
 * Journal records between them reach (`journal_suffix_keys.js`). This module copies
 * exactly those keys from the active replica, byte for byte, reading the records between
 * the two frontiers and nothing before them. A copy of a key the two replicas already
 * agree on writes the same bytes, so a superset is safe. A record the active replica
 * holds only as a dropped row carries the range stub that stands for it, and a copied
 * node shard carries its head's header stub where the inactive replica lacks it
 * (`catch_up_stubs.js`).
 *
 * When the inactive replica cannot be vouched for as the projection of a prefix of the
 * active Journal — the pointer moved before this build recorded the marker, something
 * wrote it since, its version, graph scheme or fingerprint differs, or a frontier does
 * not extend the other one — it is made a whole copy of the active replica instead,
 * which costs the replica's size once.
 */

const { IDENTIFIERS_KEY, makeIdentifierLookup } = require('../database');
const { isJournalError } = require('../journal');
const { readCommittedWriterState } = require('../journal_store');
const { keysChangedSince } = require('./journal_suffix_keys');
const { withCopiedHeadHeaders, withCoveringRangeStubs } = require('./catch_up_stubs');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/root_database').ReplicaName} ReplicaName */

/**
 * @typedef {object} CatchUpStats
 * @property {boolean} whole - Whether the inactive replica was made a whole copy.
 * @property {number} records - Journal records read between the two frontiers.
 * @property {number} nodes - Nodes in the closure whose rows were copied.
 * @property {number} copiedKeys - Keys copied from the active replica.
 */

/**
 * @typedef {object} CatchUpRequest
 * @property {RootDatabase} database
 * @property {string} fingerprint - The receiver's database fingerprint.
 * @property {Iterable<string>} nodeKeyStrings - Every node the receiver's retained state
 *   names, over which the downstream closure is taken.
 * @property {(nodeKeyString: string) => ReadonlyArray<string>} currentInputKeysOfNode
 */

/**
 * The identifier lookup a replica's global sublevel stores.
 *
 * @param {RootDatabase} database
 * @param {ReplicaName} replica
 * @returns {Promise<import('../database/identifier_lookup').IdentifierLookup | undefined>}
 */
async function identifiersOf(database, replica) {
    const raw = await database.schemaStorageForReplica(replica).global.get(IDENTIFIERS_KEY);
    if (!Array.isArray(raw)) {
        return undefined;
    }
    const lookup = makeIdentifierLookup(raw);
    return isJournalError(lookup) || lookup instanceof Error ? undefined : lookup;
}

/**
 * Make the inactive replica the active one's whole copy.
 *
 * @param {RootDatabase} database
 * @returns {Promise<CatchUpStats>}
 */
async function copyWhole(database) {
    const copiedKeys = await database.copyWholeReplica(database.currentReplicaName(), database.otherReplicaName());
    return { whole: true, records: 0, nodes: 0, copiedKeys };
}

/**
 * Bring the inactive replica up to the active one.
 *
 * @param {CatchUpRequest} request
 * @returns {Promise<CatchUpStats>}
 */
async function bringInactiveReplicaUpToActive(request) {
    const { database, fingerprint, nodeKeyStrings, currentInputKeysOfNode } = request;
    const active = database.currentReplicaName();
    const inactive = database.otherReplicaName();
    if (!await database.inactiveReplicaIsFaithful()) {
        return await copyWhole(database);
    }
    const activeState = await readCommittedWriterState(
        database.schemaStorageForReplica(active).journal, fingerprint, true
    );
    const inactiveState = await readCommittedWriterState(
        database.schemaStorageForReplica(inactive).journal, fingerprint, true
    );
    if (isJournalError(activeState) || isJournalError(inactiveState)) {
        return await copyWhole(database);
    }
    const changed = await keysChangedSince({
        fromState: inactiveState,
        fromText: (innerKey) => database._rawTextInSublevel(inactive, innerKey),
        toState: activeState,
        toText: (innerKey) => database._rawTextInSublevel(active, innerKey),
        toJournal: database.replicaJournalSublevel(active),
        fromIdentifiers: () => identifiersOf(database, inactive),
        toIdentifiers: async () => database.getActiveIdentifierLookup(),
        nodeKeyStrings: async () => nodeKeyStrings,
        currentInputKeysOfNode,
    });
    if (changed === undefined) {
        return await copyWhole(database);
    }
    const withHeads = await withCopiedHeadHeaders(database, active, inactive, changed.keys);
    const keys = await withCoveringRangeStubs(database, active, inactive, withHeads);
    if (keys === undefined) {
        return await copyWhole(database);
    }
    const copiedKeys = await database.copyReplicaKeys(active, inactive, keys);
    return { whole: false, records: changed.records, nodes: changed.nodes, copiedKeys };
}

module.exports = {
    bringInactiveReplicaUpToActive,
};
