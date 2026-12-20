/**
 * Publishing a synchronization into the receiver's own active replica.
 *
 * `incremental-graph-journal-sync.md` §Atomic publication requires the cutover to
 * publish `Jfinal`, `project(Jfinal)`, the local writer state and the derived indexes
 * together, and permits the transfer to stream into durable staging first. The staging
 * used to be the whole inactive replica: the receiver's retained history was copied into
 * it, the whole projection was lowered into it, and the replica pointer then moved.
 * That costs the receiver's whole history and graph on every synchronization, however
 * small the change.
 *
 * This publication keeps the receiver's replica and writes only the change:
 *
 * - the imported foreign records are streamed, in bounded chunks, into the active
 *   Journal sublevel. They lie beyond the receiver's committed frontier, and every
 *   reader of a replica's Journal reads it through its committed writer state
 *   (`readJournalSource(journal, committed)`), so a streamed record is not part of the
 *   receiver's Journal until the cutover batch commits the frontier which names it. An
 *   abandoned stream leaves records beyond the frontier which a retry overwrites with
 *   the same bytes, because a foreign coordinate names one immutable record;
 * - the one cutover batch then carries the receiver-authored records, the graph rows of
 *   exactly the nodes whose projection the synchronization may have changed, their
 *   occurrence-index entries and validity rows, the retained-state shards of those
 *   nodes, the identifier map, and the committed writer state.
 *
 * A node outside the changed set has the same selected occurrence, the same freshness
 * and the same certificate as before the synchronization, because the changed set is
 * the union of the affected closures every projection cut of the synchronization
 * resolved (`projectRetainedReplay`), and each closure contains every node whose
 * selection changed and every node downstream of one. Its rows are therefore already
 * `project(Jfinal)`'s rows, and leaving them in place is the lowering.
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
const { BoundedBatchWriter } = require('./staged_records');

/** @typedef {import('../database/root_database').SchemaStorage} SchemaStorage */
/** @typedef {import('../database/types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('../journal_sync').SyncOutcome} SyncOutcome */
/** @typedef {import('../journal/oracle/projection').ProjectedOccurrence} ProjectedOccurrence */
/** @typedef {import('../journal/types').JournalAuthor} JournalAuthor */

class SyncInPlacePublicationError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'SyncInPlacePublicationError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is SyncInPlacePublicationError}
 */
function isSyncInPlacePublicationError(object) {
    return object instanceof SyncInPlacePublicationError;
}

/**
 * @typedef {object} InPlacePublicationRequest
 * @property {SchemaStorage} storage - The receiver's active replica.
 * @property {JournalAuthor} localWriter - The receiver's own writer.
 * @property {SyncOutcome} outcome - What `synchronizeRetainedJournal` computed.
 * @property {(nodeKeyString: string) => ReadonlyArray<string>} currentInputKeysOfNode
 */

/**
 * The work an in-place publication did, for tests which bound it.
 *
 * @typedef {object} InPlacePublicationStats
 * @property {number} streamedRecords - Foreign records streamed before the cutover.
 * @property {number} changedNodes - Nodes whose rows the cutover rewrote or removed.
 * @property {number} cutoverOperations - Operations in the one cutover batch.
 */

/**
 * The receiver's identifier map before this publication.
 *
 * @param {SchemaStorage} storage
 */
async function previousIdentifiers(storage) {
    const raw = await storage.global.get(IDENTIFIERS_KEY);
    if (!Array.isArray(raw)) {
        throw new SyncInPlacePublicationError('the receiver has no identifier map to update');
    }
    const lookup = makeIdentifierLookup(raw);
    if (isJournalError(lookup)) {
        throw new SyncInPlacePublicationError('the receiver identifier map is malformed: ' + lookup.message);
    }
    return lookup;
}

/**
 * The cutover's graph and index operations for the changed nodes only.
 *
 * @param {InPlacePublicationRequest} request
 * @param {ReadonlySet<string>} changed
 * @returns {Promise<Array<*>>}
 */
async function planChangedRows(request, changed) {
    const { storage, outcome, currentInputKeysOfNode } = request;
    const projection = outcome.projection;
    /** @type {Map<string, ProjectedOccurrence>} */
    const present = new Map();
    for (const occurrence of projection.occurrences) {
        present.set(occurrence.nodeKeyString, occurrence);
    }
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
        operations.push(storage.values.putOp(now.nodeIdentifier, now.payload));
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
    // node can change the row of each of its inputs and its own row; every dependent of
    // a changed node is itself changed, so a row's unchanged members are exactly the
    // members which are not changed nodes.
    /** @type {Set<string>} */
    const dependencies = new Set();
    for (const node of changed) {
        dependencies.add(node);
        for (const input of currentInputKeysOfNode(node)) dependencies.add(input);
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
            for (const node of changed) {
                const dependent = present.get(node);
                if (dependent !== undefined && dependent.validInputs.has(dependency)) {
                    members.push(dependent.nodeIdentifier);
                }
            }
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
        throw new SyncInPlacePublicationError(
            'the projection does not induce a bijective identifier mapping: ' + lookup.message
        );
    }
    operations.push(storage.global.putOp(IDENTIFIERS_KEY, serializeIdentifierLookup(lookup)));
    operations.push(storage.global.putOp(LAST_NODE_INDEX_KEY, projection.lastNodeIndex));
    return operations;
}

/**
 * Publish one synchronization outcome into the receiver's active replica.
 *
 * @param {InPlacePublicationRequest} request
 * @returns {Promise<InPlacePublicationStats>}
 */
async function publishSyncInPlace(request) {
    const { storage, outcome, localWriter } = request;
    const local = journalAuthorToString(localWriter);
    const writer = new BoundedBatchWriter(storage);
    let streamedRecords = 0;
    await outcome.recordGrowth.forEachRecord(async (record) => {
        if (journalAuthorToString(record.id.author) === local) {
            return;
        }
        const key = makeJournalRecordKey(record.id.author, record.id.sequence);
        if (key instanceof Error) {
            throw new SyncInPlacePublicationError('record ' + key.message + ' has no storage key');
        }
        await writer.push(storage.journal.putOp(key, stringToJournalText(encodeJournalRecord(record))));
        streamedRecords += 1;
    });
    await writer.flush();

    const changed = outcome.changedNodes;
    /** @type {Array<*>} */
    const operations = [];
    for (const record of outcome.publication.records) {
        const key = makeJournalRecordKey(record.id.author, record.id.sequence);
        if (key instanceof Error) {
            throw new SyncInPlacePublicationError('record ' + key.message + ' has no storage key');
        }
        operations.push(storage.journal.putOp(key, stringToJournalText(encodeJournalRecord(record))));
    }
    operations.push(...await planChangedRows(request, changed));
    outcome.retainedState.persistAffected = new Set(changed);
    const rejected = await appendRetainedStateOp(storage.journal, operations, outcome.retainedState);
    if (rejected !== undefined) {
        throw rejected;
    }
    operations.push(storage.journal.putOp(
        JOURNAL_STATE_KEY,
        stringToJournalText(JSON.stringify(serializeWriterState(outcome.publication.writerState)))
    ));
    await storage.batch(operations);
    return { streamedRecords, changedNodes: changed.size, cutoverOperations: operations.length };
}

module.exports = {
    SyncInPlacePublicationError,
    isSyncInPlacePublicationError,
    publishSyncInPlace,
};
