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
 * Both replicas are projections of their Journals (`$id-6180473925618407`), so they
 * differ only where the records between the two committed frontiers reach: the records
 * themselves, the rows, occurrence entries and retained-state shards of the nodes those
 * records name and of every node downstream of one in the schema DAG, the validity rows of
 * those nodes' inputs, and the replica's single-key metadata (identifier map, allocator
 * index, Journal state, retained-state metadata). Every other key is the same in both,
 * because a node outside that closure has the same selected occurrence, the same admitted
 * proofs and the same input occurrences in both Journals (the argument
 * `journal_retained/retained.js` `affectedClosure` makes for one projection cut, over
 * the union of the cuts between the two Journals). This module copies exactly those keys
 * from the active replica, byte for byte. It reads the records between the two frontiers
 * and nothing before them.
 *
 * A copy of a key the two replicas already agree on writes the same bytes, so taking a
 * superset of the closure is safe; missing a key is not, which is why the closure is
 * taken over every node the synchronization's retained state names. When the inactive
 * replica cannot be vouched for as the projection of a prefix of the active Journal —
 * the pointer moved before this build recorded the marker, something wrote it since, its
 * version, graph scheme or fingerprint differs, or a frontier does not extend the other
 * one — it is made a whole copy of the active replica instead, which costs the replica's
 * size once.
 */

const {
    GRAPH_SCHEME_KEY,
    IDENTIFIERS_KEY,
    LAST_NODE_INDEX_KEY,
    journalKeyToString,
    makeIdentifierLookup,
    nodeIdentifierToString,
} = require('../database');
const {
    compareJournalSequence,
    isJournalError,
    isWriterStateRecord,
    journalAuthorToString,
    journalSequenceAtFrontier,
    nodeKeyToCanonicalString,
    successorJournalSequence,
    suffixReaderOf,
    ZERO_JOURNAL_SEQUENCE,
} = require('../journal');
const {
    JOURNAL_RETAINED_STATE_KEY,
    makeJournalOccurrenceKeyOfCanonical,
    makeJournalRecordKey,
    readCommittedWriterState,
    readJournalSource,
    retainedShardKeyText,
} = require('../journal_store');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/root_database').ReplicaName} ReplicaName */
/** @typedef {import('../journal/emission').CommittedWriterState} CommittedWriterState */
/** @typedef {import('../journal/types').JournalAuthor} JournalAuthor */
/** @typedef {import('../journal/types').JournalSequence} JournalSequence */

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

/** The replica-level metadata keys no Journal record writes. */
const REPLICA_METADATA_KEYS = ['!global!version', '!global!' + GRAPH_SCHEME_KEY, '!global!fingerprint'];

/** The single keys every publication may rewrite. */
const PUBLICATION_SINGLE_KEYS = [
    '!global!' + IDENTIFIERS_KEY,
    '!global!' + LAST_NODE_INDEX_KEY,
    '!journal!state',
    '!journal!' + journalKeyToString(JOURNAL_RETAINED_STATE_KEY),
];

/**
 * The highest coordinate a committed writer state retains for one writer: the local
 * writer's head for the local writer, the committed frontier for every other.
 *
 * @param {CommittedWriterState} state
 * @param {JournalAuthor} author
 * @returns {JournalSequence}
 */
function retainedThrough(state, author) {
    const frontier = journalSequenceAtFrontier(state.committedFrontier, author);
    if (journalAuthorToString(author) !== journalAuthorToString(state.localWriter)) {
        return frontier;
    }
    return compareJournalSequence(state.writerHead, frontier) > 0 ? state.writerHead : frontier;
}

/**
 * Every writer either committed state names.
 *
 * @param {CommittedWriterState} first
 * @param {CommittedWriterState} second
 * @returns {Array<JournalAuthor>}
 */
function writersOf(first, second) {
    /** @type {Map<string, JournalAuthor>} */
    const writers = new Map();
    for (const state of [first, second]) {
        writers.set(journalAuthorToString(state.localWriter), state.localWriter);
        for (const [author] of state.committedFrontier) {
            writers.set(journalAuthorToString(author), author);
        }
    }
    return [...writers.values()];
}

/**
 * The raw stored text of one inner key of a replica.
 *
 * @param {RootDatabase} database
 * @param {ReplicaName} replica
 * @param {string} innerKey
 * @returns {Promise<string | undefined>}
 */
async function storedText(database, replica, innerKey) {
    return await database._rawTextInSublevel(replica, innerKey);
}

/**
 * The inner key of one Journal record.
 *
 * @param {JournalAuthor} author
 * @param {JournalSequence} sequence
 * @returns {string | undefined}
 */
function recordInnerKey(author, sequence) {
    const key = makeJournalRecordKey(author, sequence);
    return key instanceof Error ? undefined : '!journal!' + journalKeyToString(key);
}

/**
 * Whether the inactive replica's Journal is a prefix of the active one's: every writer's
 * retained coordinate is no greater, and the record at it is the same record.
 *
 * @param {RootDatabase} database
 * @param {ReplicaName} active
 * @param {ReplicaName} inactive
 * @param {CommittedWriterState} activeState
 * @param {CommittedWriterState} inactiveState
 * @returns {Promise<boolean>}
 */
async function inactiveJournalIsPrefix(database, active, inactive, activeState, inactiveState) {
    if (journalAuthorToString(activeState.localWriter) !== journalAuthorToString(inactiveState.localWriter)) {
        return false;
    }
    for (const author of writersOf(activeState, inactiveState)) {
        const behind = retainedThrough(inactiveState, author);
        if (compareJournalSequence(behind, retainedThrough(activeState, author)) > 0) {
            return false;
        }
        if (compareJournalSequence(behind, ZERO_JOURNAL_SEQUENCE) === 0) {
            continue;
        }
        const innerKey = recordInnerKey(author, behind);
        if (innerKey === undefined) {
            return false;
        }
        const text = await storedText(database, inactive, innerKey);
        if (text === undefined || text !== await storedText(database, active, innerKey)) {
            return false;
        }
    }
    return true;
}

/**
 * Every node downstream of `touched` in the schema DAG, `touched` included.
 *
 * @param {Iterable<string>} nodeKeyStrings
 * @param {ReadonlySet<string>} touched
 * @param {(nodeKeyString: string) => ReadonlyArray<string>} currentInputKeysOfNode
 * @returns {Set<string>}
 */
function downstreamClosure(nodeKeyStrings, touched, currentInputKeysOfNode) {
    /** @type {Set<string>} */
    const closure = new Set(touched);
    if (touched.size === 0) {
        return closure;
    }
    /** @type {Map<string, string[]>} */
    const dependents = new Map();
    for (const node of nodeKeyStrings) {
        for (const input of currentInputKeysOfNode(node)) {
            const existing = dependents.get(input);
            if (existing === undefined) dependents.set(input, [node]);
            else existing.push(node);
        }
    }
    const pending = [...touched];
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
        for (const dependent of dependents.get(current) ?? []) {
            if (!closure.has(dependent)) {
                closure.add(dependent);
                pending.push(dependent);
            }
        }
    }
    return closure;
}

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
    for (const innerKey of REPLICA_METADATA_KEYS) {
        if (await storedText(database, inactive, innerKey) !== await storedText(database, active, innerKey)) {
            return await copyWhole(database);
        }
    }
    const activeState = await readCommittedWriterState(
        database.schemaStorageForReplica(active).journal, fingerprint, true
    );
    const inactiveState = await readCommittedWriterState(
        database.schemaStorageForReplica(inactive).journal, fingerprint, true
    );
    if (isJournalError(activeState) || isJournalError(inactiveState) ||
        !await inactiveJournalIsPrefix(database, active, inactive, activeState, inactiveState)) {
        return await copyWhole(database);
    }

    // The records between the two frontiers, read from the active replica's journal from
    // the first coordinate the inactive one lacks.
    const source = await readJournalSource(database.replicaJournalSublevel(active), activeState);
    if (source instanceof Error) {
        return await copyWhole(database);
    }
    /** @type {Set<string>} */
    const keys = new Set();
    /** @type {Set<string>} */
    const touched = new Set();
    let records = 0;
    for (const author of writersOf(activeState, inactiveState)) {
        const from = successorJournalSequence(retainedThrough(inactiveState, author));
        if (isJournalError(from) || from instanceof Error) {
            return await copyWhole(database);
        }
        if (compareJournalSequence(from, retainedThrough(activeState, author)) > 0) {
            continue;
        }
        const reader = suffixReaderOf(source, author, from);
        for (let record = await reader.nextRecord(); record !== undefined; record = await reader.nextRecord()) {
            records += 1;
            const innerKey = recordInnerKey(record.id.author, record.id.sequence);
            if (innerKey === undefined) {
                return await copyWhole(database);
            }
            keys.add(innerKey);
            if (!isWriterStateRecord(record)) {
                touched.add(nodeKeyToCanonicalString(record.node));
            }
        }
        if (reader.failure() !== undefined) {
            return await copyWhole(database);
        }
    }

    const closure = downstreamClosure(nodeKeyStrings, touched, currentInputKeysOfNode);
    if (closure.size > 0) {
        const before = await identifiersOf(database, inactive);
        const now = database.getActiveIdentifierLookup();
        if (before === undefined) {
            return await copyWhole(database);
        }
        /** @param {string} node */
        const identifiersOfNode = (node) => {
            /** @type {Set<string>} */
            const identifiers = new Set();
            for (const lookup of [before, now]) {
                const id = lookup.keyToId.get(node);
                if (id !== undefined) identifiers.add(nodeIdentifierToString(id));
            }
            return identifiers;
        };
        for (const node of closure) {
            for (const id of identifiersOfNode(node)) {
                for (const sublevel of ['values', 'freshness', 'timestamps', 'valid']) {
                    keys.add('!' + sublevel + '!' + id);
                }
            }
            keys.add('!journal!' + journalKeyToString(makeJournalOccurrenceKeyOfCanonical(node)));
            keys.add('!journal!' + retainedShardKeyText(node));
            // A changed node can change the validity row of each of its inputs.
            for (const input of currentInputKeysOfNode(node)) {
                for (const id of identifiersOfNode(input)) {
                    keys.add('!valid!' + id);
                }
            }
        }
    }
    if (records > 0) {
        for (const innerKey of PUBLICATION_SINGLE_KEYS) {
            keys.add(innerKey);
        }
    }
    const copiedKeys = await database.copyReplicaKeys(active, inactive, keys);
    return { whole: false, records, nodes: closure.size, copiedKeys };
}

module.exports = {
    bringInactiveReplicaUpToActive,
    downstreamClosure,
};
