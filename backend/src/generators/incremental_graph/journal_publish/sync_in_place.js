/**
 * Publishing a synchronization into the receiver's own active replica.
 *
 * `incremental-graph-journal-sync.md` §Atomic publication requires the cutover to
 * publish `Jfinal`, `project(Jfinal)`, the local writer state and the derived indexes
 * together, and permits the transfer to stream into durable staging first. The ordinary
 * publication stages into the whole inactive replica: the receiver's retained history is
 * copied into it, the whole projection is lowered into it, and the replica pointer then
 * moves. That costs the receiver's whole history and graph on every synchronization,
 * however small the change.
 *
 * This publication keeps the receiver's replica and writes only the change, in one
 * cutover batch: the imported foreign records, the receiver-authored records, the graph
 * rows of exactly the nodes whose projection the synchronization may have changed, their
 * occurrence-index entries and validity rows, the retained-state shards of those nodes,
 * the identifier map, and the committed writer state. Nothing reaches the active replica
 * before that batch, so a synchronization which fails at any point leaves the replica,
 * and every checkpoint rendered from it, exactly as it was.
 *
 * Carrying the imported records in the batch bounds its size by the import, so this
 * publication is used only for an import of at most `IN_PLACE_IMPORT_BOUND` records,
 * which the caller decides from the two committed frontiers before synchronizing. A
 * larger import, such as a first synchronization with a host's whole history, goes
 * through the ordinary publication, which stages into the inactive replica.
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
    compareJournalSequence,
    encodeJournalRecord,
    isJournalError,
    journalAuthorToString,
    journalSequenceAtFrontier,
    journalSequenceToString,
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
 * @property {number} importedRecords - Foreign records the cutover batch imported.
 * @property {number} changedNodes - Nodes whose rows the cutover rewrote or removed.
 * @property {number} cutoverOperations - Operations in the one cutover batch.
 */

/** The most foreign records one in-place publication imports in its cutover batch. */
const IN_PLACE_IMPORT_BOUND = 4096;

/**
 * The most nodes whose rows one in-place publication rewrites. The changed-node set is
 * held in memory until the cutover, so it is bounded like the import: synchronization
 * stops at the projection cut that crosses the bound, so the union holds at most the bound
 * plus one cut's affected closure, and that synchronization goes through the ordinary
 * publication instead. The closure of one cut is held by every synchronization, in place
 * or not.
 */
const IN_PLACE_CHANGED_BOUND = 4096;

/**
 * How many foreign records a synchronization would import: for every writer other than
 * the receiver's own, how far the source's committed frontier is ahead of the
 * receiver's. One coordinate per writer, read from the two committed writer states.
 *
 * @param {JournalAuthor} localWriter
 * @param {import('../journal/types').JournalFrontier} receiverFrontier
 * @param {import('../journal/types').JournalFrontier} sourceFrontier
 * @returns {bigint}
 */
function pendingForeignRecords(localWriter, receiverFrontier, sourceFrontier) {
    const local = journalAuthorToString(localWriter);
    let pending = BigInt(0);
    for (const [author, sequence] of sourceFrontier) {
        if (journalAuthorToString(author) === local) continue;
        const retained = journalSequenceAtFrontier(receiverFrontier, author);
        if (compareJournalSequence(sequence, retained) > 0) {
            pending += BigInt(journalSequenceToString(sequence)) - BigInt(journalSequenceToString(retained));
        }
    }
    return pending;
}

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
    // node can change the row of each of its inputs and its own row. A row's members
    // which are not changed nodes keep their membership: their projection is unchanged,
    // so they still validate against the same occurrence of this dependency, and a
    // dependency whose occurrence changed invalidates its dependents, which puts them in
    // the changed set. So a row is its unchanged members plus the changed nodes which
    // now validate against it.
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
    /** @type {Array<*>} */
    const operations = [];
    let importedRecords = 0;
    await outcome.recordGrowth.forEachRecord(async (record) => {
        if (journalAuthorToString(record.id.author) === local) {
            return;
        }
        importedRecords += 1;
        if (importedRecords > IN_PLACE_IMPORT_BOUND) {
            throw new SyncInPlacePublicationError(
                'the synchronization imports more than ' + String(IN_PLACE_IMPORT_BOUND) +
                    ' records, which an in-place publication does not carry'
            );
        }
        const key = makeJournalRecordKey(record.id.author, record.id.sequence);
        if (key instanceof Error) {
            throw new SyncInPlacePublicationError('record ' + key.message + ' has no storage key');
        }
        operations.push(storage.journal.putOp(key, stringToJournalText(encodeJournalRecord(record))));
    });

    const changed = outcome.changedNodes;
    if (changed.size > IN_PLACE_CHANGED_BOUND) {
        throw new SyncInPlacePublicationError(
            'the synchronization changes more than ' + String(IN_PLACE_CHANGED_BOUND) +
                ' nodes, which an in-place publication does not carry'
        );
    }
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
    return { importedRecords, changedNodes: changed.size, cutoverOperations: operations.length };
}

module.exports = {
    IN_PLACE_CHANGED_BOUND,
    IN_PLACE_IMPORT_BOUND,
    SyncInPlacePublicationError,
    pendingForeignRecords,
    isSyncInPlacePublicationError,
    publishSyncInPlace,
};
