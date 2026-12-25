/**
 * Publishing a synchronization by staging it into the inactive replica.
 *
 * `incremental-graph-synchronization.md` REQ-SYNC-02 and `incremental-graph-journal-sync.md`
 * §Atomic publication publish a synchronization from inactive staging: the cutover publishes
 * `Jfinal`, `project(Jfinal)`, the local writer state and the derived indexes together by
 * moving the replica pointer, so nothing a synchronization writes is observed before it.
 * The ordinary publication rebuilds the whole inactive replica first, copying the
 * receiver's retained history and lowering the whole projection into it, which costs the
 * receiver's whole history and graph however small the change.
 *
 * This publication stages only the change. The inactive replica is first brought up to the
 * active one by the Journal records between their two committed frontiers
 * (`replica_catch_up.js`). It then receives the imported foreign records, the
 * receiver-authored records, the graph rows of exactly the nodes whose projection the
 * synchronization may have changed, their occurrence-index entries and validity rows, the
 * retained-state shards of those nodes, the identifier map and the committed writer state,
 * in batches of `STAGED_WRITE_BATCH_SIZE` operations, and the replica pointer moves. Until
 * the pointer moves, the active replica, and every checkpoint rendered from it, is exactly
 * as it was; a staging that stops partway leaves the inactive replica unmarked, and the
 * next synchronization makes it a whole copy of the active replica before staging again.
 *
 * A node outside the changed set has the same selected occurrence, the same freshness and
 * the same certificate as before the synchronization, because the changed set is the union
 * of the affected closures every projection cut of the synchronization resolved
 * (`projectRetainedReplay`), and each closure contains every node whose selection changed
 * and every node downstream of one. Its rows are therefore already `project(Jfinal)`'s
 * rows, and leaving them in place is the lowering.
 */

const {
    IDENTIFIERS_KEY,
    LAST_NODE_INDEX_KEY,
    compareNodeIdentifier,
    makeIdentifierLookup,
    nodeIdentifierToString,
    serializeIdentifierLookup,
    stringToJournalText,
    stringToNodeKeyString,
    requireComputedValue,
} = require('../database');
const {
    encodeJournalRecord,
    isJournalError,
    journalAuthorToString,
} = require('../journal');
const {
    JOURNAL_STATE_KEY,
    appendRetainedStateOp,
    makeJournalOccurrenceKey,
    makeJournalOccurrenceKeyOfCanonical,
    makeJournalOccurrenceText,
    makeJournalRecordKey,
    serializeWriterState,
} = require('../journal_store');
const { bringInactiveReplicaUpToActive } = require('./replica_catch_up');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/root_database').SchemaStorage} SchemaStorage */
/** @typedef {import('../database/types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('../database/types').ComputedValue} ComputedValue */
/** @typedef {import('../journal_sync').SyncOutcome} SyncOutcome */
/** @typedef {import('../journal/oracle/projection').ProjectedOccurrence} ProjectedOccurrence */
/** @typedef {import('../journal/types').JournalAuthor} JournalAuthor */

class SyncStagedPublicationError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'SyncStagedPublicationError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is SyncStagedPublicationError}
 */
function isSyncStagedPublicationError(object) {
    return object instanceof SyncStagedPublicationError;
}

/**
 * @typedef {object} StagedPublicationRequest
 * @property {RootDatabase} database - The receiver.
 * @property {string} fingerprint - The receiver's database fingerprint.
 * @property {JournalAuthor} localWriter - The receiver's own writer.
 * @property {SyncOutcome} outcome - What `synchronizeRetainedJournal` computed.
 * @property {(nodeKeyString: string) => ReadonlyArray<string>} currentInputKeysOfNode
 */

/**
 * The work a staged publication did, for tests which bound it.
 *
 * @typedef {object} StagedPublicationStats
 * @property {import('./replica_catch_up').CatchUpStats} catchUp - What bringing the
 *   inactive replica up to the active one copied.
 * @property {number} importedRecords - Foreign records the staging imported.
 * @property {number} changedNodes - Nodes whose rows the staging rewrote or removed.
 * @property {number} stagedOperations - Operations the staging wrote after the catch-up.
 */

/** How many operations one batch of the staging writes. */
const STAGED_WRITE_BATCH_SIZE = 4096;

/**
 * Operations written to a replica in batches of `STAGED_WRITE_BATCH_SIZE`.
 *
 * @param {SchemaStorage} storage
 */
function makeBatchedWriter(storage) {
    /** @type {Array<*>} */
    let pending = [];
    let written = 0;
    return {
        /** @param {*} operation */
        async push(operation) {
            pending.push(operation);
            if (pending.length >= STAGED_WRITE_BATCH_SIZE) {
                await this.flush();
            }
        },
        async flush() {
            if (pending.length === 0) return;
            const operations = pending;
            pending = [];
            written += operations.length;
            await storage.batch(operations);
        },
        written: () => written + pending.length,
    };
}

/**
 * The receiver's identifier map before this publication.
 *
 * @param {SchemaStorage} storage
 */
async function previousIdentifiers(storage) {
    const raw = await storage.global.get(IDENTIFIERS_KEY);
    if (!Array.isArray(raw)) {
        throw new SyncStagedPublicationError('the receiver has no identifier map to update');
    }
    const lookup = makeIdentifierLookup(raw);
    if (isJournalError(lookup)) {
        throw new SyncStagedPublicationError('the receiver identifier map is malformed: ' + lookup.message);
    }
    return lookup;
}

/**
 * The projection's occurrences by node key, and the value of every changed node
 * that is present, checked to be a graph value (`requireComputedValue`): the
 * Journal holds values as opaque JSON, and these are the values the staging lowers
 * into the graph.
 *
 * @param {SyncOutcome} outcome
 * @param {ReadonlySet<string>} changed
 * @returns {{present: Map<string, ProjectedOccurrence>, values: Map<string, ComputedValue>}}
 */
function presentWithCheckedValues(outcome, changed) {
    /** @type {Map<string, ProjectedOccurrence>} */
    const present = new Map();
    for (const occurrence of outcome.projection.occurrences) {
        present.set(occurrence.nodeKeyString, occurrence);
    }
    /** @type {Map<string, ComputedValue>} */
    const values = new Map();
    for (const node of changed) {
        const now = present.get(node);
        if (now !== undefined) {
            values.set(node, requireComputedValue(now.payload));
        }
    }
    return { present, values };
}

/**
 * The cutover's graph and index operations for the changed nodes only.
 *
 * @param {{storage: SchemaStorage, outcome: SyncOutcome, currentInputKeysOfNode: (nodeKeyString: string) => ReadonlyArray<string>}} request
 * @param {ReadonlySet<string>} changed
 * @param {{present: Map<string, ProjectedOccurrence>, values: Map<string, ComputedValue>}} checked - The
 *   projection's occurrences by node key and the changed nodes' checked values
 *   (`presentWithCheckedValues`).
 * @returns {Promise<Array<*>>}
 */
async function planChangedRows(request, changed, checked) {
    const { present, values } = checked;
    const { storage, outcome, currentInputKeysOfNode } = request;
    const projection = outcome.projection;
    const before = await previousIdentifiers(storage);
    /** @param {string} node */
    const oldIdOf = (node) => before.keyToId.get(node);

    /** @type {Array<*>} */
    const operations = [];
    /** @type {Set<string>} */
    const changedIdentifiers = new Set();
    for (const node of changed) {
        const oldId = oldIdOf(node);
        const now = present.get(node);
        if (oldId !== undefined) changedIdentifiers.add(nodeIdentifierToString(oldId));
        if (now !== undefined) changedIdentifiers.add(nodeIdentifierToString(now.nodeIdentifier));
        if (oldId !== undefined &&
            (now === undefined || nodeIdentifierToString(now.nodeIdentifier) !== nodeIdentifierToString(oldId))) {
            operations.push(storage.values.delOp(oldId));
            operations.push(storage.freshness.delOp(oldId));
            operations.push(storage.timestamps.delOp(oldId));
        }
        if (now === undefined) {
            operations.push(storage.journal.delOp(makeJournalOccurrenceKeyOfCanonical(node)));
            continue;
        }
        const value = values.get(node);
        if (value === undefined) {
            throw new SyncStagedPublicationError('the changed node ' + node + ' has no checked value');
        }
        operations.push(storage.values.putOp(now.nodeIdentifier, value));
        operations.push(storage.freshness.putOp(
            now.nodeIdentifier, now.fresh ? 'up-to-date' : 'potentially-outdated'
        ));
        operations.push(storage.timestamps.putOp(
            now.nodeIdentifier, { createdAt: now.createdAt, modifiedAt: now.modifiedAt }
        ));
        operations.push(storage.journal.putOp(
            makeJournalOccurrenceKey(now.nodeKey),
            makeJournalOccurrenceText(now.nodeKey, now.valueId)
        ));
    }

    // `valid` is keyed by the dependency and lists its validated dependents. A changed
    // node can change the row of each of its inputs and its own row. A row's members
    // which are not changed nodes keep their membership: their projection is unchanged,
    // so they still validate against the same occurrence of this dependency, and a
    // dependency whose occurrence changed invalidates its dependents, which puts them in
    // the changed set. So a row is its unchanged members plus the changed nodes which
    // now validate against it.
    /** @type {Set<string>} */
    const dependencies = new Set();
    /** @type {Map<string, Array<NodeIdentifier>>} */
    const changedValidating = new Map();
    for (const node of changed) {
        dependencies.add(node);
        for (const input of currentInputKeysOfNode(node)) dependencies.add(input);
        const dependent = present.get(node);
        if (dependent === undefined) continue;
        for (const input of dependent.validInputs) {
            const members = changedValidating.get(input);
            if (members === undefined) changedValidating.set(input, [dependent.nodeIdentifier]);
            else members.push(dependent.nodeIdentifier);
        }
    }
    for (const dependency of dependencies) {
        const oldId = oldIdOf(dependency);
        const now = present.get(dependency);
        /** @type {Array<NodeIdentifier>} */
        const members = [];
        if (oldId !== undefined) {
            const held = await storage.valid.get(oldId);
            for (const member of held ?? []) {
                if (!changedIdentifiers.has(nodeIdentifierToString(member))) members.push(member);
            }
        }
        if (now !== undefined) {
            members.push(...(changedValidating.get(dependency) ?? []));
        }
        if (oldId !== undefined &&
            (now === undefined || nodeIdentifierToString(now.nodeIdentifier) !== nodeIdentifierToString(oldId))) {
            operations.push(storage.valid.delOp(oldId));
        }
        if (now === undefined) continue;
        if (members.length === 0) {
            operations.push(storage.valid.delOp(now.nodeIdentifier));
        } else {
            members.sort(compareNodeIdentifier);
            operations.push(storage.valid.putOp(now.nodeIdentifier, members));
        }
    }

    const lookup = makeIdentifierLookup(projection.occurrences.map(
        (occurrence) => [occurrence.nodeIdentifier, stringToNodeKeyString(occurrence.nodeKeyString)]
    ));
    if (isJournalError(lookup)) {
        throw new SyncStagedPublicationError(
            'the projection does not induce a bijective identifier mapping: ' + lookup.message
        );
    }
    operations.push(storage.global.putOp(IDENTIFIERS_KEY, serializeIdentifierLookup(lookup)));
    operations.push(storage.global.putOp(LAST_NODE_INDEX_KEY, projection.lastNodeIndex));
    return operations;
}

/**
 * Stage one synchronization outcome into the receiver's inactive replica and move the
 * replica pointer to it.
 *
 * @param {StagedPublicationRequest} request
 * @returns {Promise<StagedPublicationStats>}
 */
async function publishSyncStaged(request) {
    const { database, fingerprint, outcome, localWriter, currentInputKeysOfNode } = request;
    const changed = outcome.changedNodes;
    // The values are checked before anything is written: a refused value then leaves the
    // inactive replica as the pointer left it, still vouched for as a projection of a
    // prefix of the active Journal, so a retry does not have to copy the whole replica.
    const checked = presentWithCheckedValues(outcome, changed);
    const catchUp = await bringInactiveReplicaUpToActive({
        database,
        fingerprint,
        nodeKeyStrings: outcome.retainedState.heads.keys(),
        currentInputKeysOfNode,
    });
    const target = database.otherReplicaName();
    const storage = database.schemaStorageForReplica(target);
    const writer = makeBatchedWriter(storage);
    const local = journalAuthorToString(localWriter);
    let importedRecords = 0;
    await outcome.recordGrowth.forEachRecord(async (record) => {
        if (journalAuthorToString(record.id.author) === local) {
            return;
        }
        importedRecords += 1;
        const key = makeJournalRecordKey(record.id.author, record.id.sequence);
        if (key instanceof Error) {
            throw new SyncStagedPublicationError('record ' + key.message + ' has no storage key');
        }
        await writer.push(storage.journal.putOp(key, stringToJournalText(encodeJournalRecord(record))));
    });
    for (const record of outcome.publication.records) {
        const key = makeJournalRecordKey(record.id.author, record.id.sequence);
        if (key instanceof Error) {
            throw new SyncStagedPublicationError('record ' + key.message + ' has no storage key');
        }
        await writer.push(storage.journal.putOp(key, stringToJournalText(encodeJournalRecord(record))));
    }
    /** @type {Array<*>} */
    const derived = await planChangedRows({ storage, outcome, currentInputKeysOfNode }, changed, checked);
    outcome.retainedState.persistAffected = new Set(changed);
    const rejected = await appendRetainedStateOp(storage.journal, derived, outcome.retainedState);
    if (rejected !== undefined) {
        throw rejected;
    }
    derived.push(storage.journal.putOp(
        JOURNAL_STATE_KEY,
        stringToJournalText(JSON.stringify(serializeWriterState(outcome.publication.writerState)))
    ));
    for (const operation of derived) {
        await writer.push(operation);
    }
    await writer.flush();
    // The staged replica now differs from the active one only in keys written to it since
    // the catch-up began, so the render base follows the pointer.
    await database.setCurrentReplicaPointer(target, { carryRenderBase: true });
    return {
        catchUp,
        importedRecords,
        changedNodes: changed.size,
        stagedOperations: writer.written(),
    };
}

module.exports = {
    STAGED_WRITE_BATCH_SIZE,
    SyncStagedPublicationError,
    isSyncStagedPublicationError,
    publishSyncStaged,
};
