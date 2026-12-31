/**
 * The Journal half of a Journal-aware migration cutover.
 *
 * `incremental-graph-journal-migrations.md` §22 makes migration an exclusive
 * maintenance transition with one atomic cutover, and §9 requires the inactive target
 * to be built before that cutover happens. This module performs the target's Journal
 * build: it carries the retained history of the source replica into the inactive
 * target, then appends the M1 records over that converted history.
 *
 * Carrying retained history is not optional bookkeeping. The target replica's graph
 * state is a projection of its Journal, so a target which received values without the
 * history which explains them has nodes with no value occurrence to validate against,
 * and the first ordinary publication after the cutover fails. The two halves therefore
 * have to land in the same target: the carried history, and the M1 records which state
 * what the migration changed about it.
 *
 * Representation rewriting proper is §9a's `JournalFormatCodec`, owned by the migration
 * definition rather than by this module. This module applies the rewriter that codec
 * builds, which the same migration hands to the graph-side target key view so that the
 * retained history and the materialized graph name one node key for one node.
 */

const {
    KEYS_BESIDE_RECORDS,
    RECORD_KEYS,
    appendJournalPublicationOps,
    appendRetainedStateOp,
    forEachRetainedRecord,
    readCommittedWriterState,
    readRetainedJournalSource,
} = require("./journal_store");
const {
    finalizeMigrationEmission,
    isWriterStateRecord,
    journalAuthorToString,
    makeJournalAuthor,
    makeJournalPublicationError,
} = require("./journal");
const { makeBoundedBatchWriter } = require("./journal_publish");
const { rewriteJournalEntry } = require("./journal_rewrite");
const { carryDroppedRanges, isCarriedDroppedEntry } = require("./migration_journal_dropped");
const { repairMigrationJournal } = require("./migration_repair");
const { mergeIntentsOf } = require("./migration_merge");
const {
    journalKeyToString,
    journalTextToString,
    stringToJournalKey,
    stringToJournalText,
} = require("./database");

/** @typedef {import('./journal/errors').AnyJournalError} JournalError */
/** @typedef {import('./journal/emission').CommittedWriterState} CommittedWriterState */
/** @typedef {import('./journal/migration_emission').MigrationIntent} MigrationIntent */
/** @typedef {import('./journal_rewrite').HistoryRewriter} HistoryRewriter */
/** @typedef {import('./database/root_database').JournalDatabase} JournalDatabase */
/** @typedef {import('./database/root_database').SchemaStorage} SchemaStorage */

/**
 * Make the inactive target's Journal be the source replica's retained history,
 * rewritten through the source->target codec.
 *
 * Records, the current-occurrence index, and the committed writer state all travel
 * together, because a target which received records without the writer state would
 * allocate the next own-writer coordinate over history it already holds.
 *
 * The target Journal is *replaced*, not merged. The inactive target is the migration's
 * to build, and §22 step 3 makes its retained history the converted source history
 * plus what the migration appends. Whatever the target's Journal holds before the copy
 * is therefore not retained history: it is what the replica held when the pointer left
 * it, or residue of an earlier attempt at this same cutover, which failed after writing
 * and before the pointer selected the target. The target's Journal is cleared first, so
 * neither a record nor an occurrence-index entry of a discarded attempt can survive into
 * a replica the next run declares the current one, where the retained authority would
 * select an occurrence the migration never decided. The source replica is only read.
 *
 * A record whose `JournalRecordId` is preserved travels under the same key it had, so
 * the rewrite changes a key only when the key itself names a node key — which is what
 * an occurrence-index entry does. The rewriter refuses a codec which sends two node keys
 * to one, so no two entries meet under one target key.
 *
 * The entries are read, rewritten and written in bounded batches, so the copy holds one
 * batch and never the retained history. It is not atomic: an attempt which stops between
 * two batches leaves part of the history in the target. This release never opens such a
 * target, because the pointer moves only after the whole target is built, synced and
 * verified, and the next attempt clears it. The pre-Journal release can select it,
 * though, after an upgrade which stopped here (`journal_unfinished_upgrade.js`), and
 * what the next upgrade then does with its Journal is decided by the records. So the
 * records are written before everything else and removed after everything else, last
 * record first: whatever moment the copy stops at, the target's Journal either is empty
 * or holds the first records of the history it was given, and other keys only beside all
 * of those records.
 *
 * @param {SchemaStorage} sourceStorage
 * @param {SchemaStorage} targetStorage
 * @param {HistoryRewriter} rewriter - The migration's one source->target rewrite.
 * @returns {Promise<void>}
 */
async function carryRetainedJournal(sourceStorage, targetStorage, rewriter) {
    const targetJournal = targetStorage.journal;
    for (const range of KEYS_BESIDE_RECORDS) {
        await targetJournal.clear(range);
    }
    await targetJournal.clear({ ...RECORD_KEYS, reverse: true });
    const writer = makeBoundedBatchWriter(targetStorage);
    // A codec that rewrites records cannot carry a dropped row's stub, whose bytes are
    // the source's: the dropped ranges are fetched and written as rewritten rows first.
    const carriedDropped = rewriter.preservesRecordText
        ? undefined
        : await carryDroppedRanges(sourceStorage.journal, targetJournal, writer, rewriter);
    for (const range of [RECORD_KEYS, ...KEYS_BESIDE_RECORDS]) {
        for await (const [sourceKey, value] of sourceStorage.journal.entries(range)) {
            if (carriedDropped !== undefined
                && isCarriedDroppedEntry(carriedDropped, journalKeyToString(sourceKey), journalTextToString(value))) {
                continue;
            }
            const rewritten = rewriteJournalEntry(journalKeyToString(sourceKey), value, rewriter);
            if (rewritten instanceof Error) {
                throw rewritten;
            }
            await writer.push(
                targetJournal.putOp(
                    stringToJournalKey(rewritten.keyText),
                    stringToJournalText(rewritten.text)
                )
            );
        }
    }
    await writer.flush();
}

/**
 * Append the M1 publication of one migration to the target replica's Journal.
 *
 * The publication is appended to the converted history the target already carries, so
 * the M1 records are causally after the complete converted frontier, which is the
 * migration observation cut §13 requires.
 *
 * @param {SchemaStorage} targetStorage
 * @param {CommittedWriterState} state - The committed state the converted history leaves behind.
 * @param {ReadonlyArray<MigrationIntent>} intents - The M1 value/absence transition.
 * @param {number} publicationInstant - Epoch milliseconds of the migration publication.
 * @param {number} allocatorWatermark - The allocation watermark the target durably establishes.
 * @param {boolean} forceWriterStateRecord - The old committed watermark lacks a
 *   physical retained WriterStateRecord witness; migrating must explicitly reify it.
 * @returns {Promise<CommittedWriterState | JournalError>}
 */
async function publishMigrationM1(targetStorage, state, intents, publicationInstant, allocatorWatermark, forceWriterStateRecord) {
    if (intents.length === 0 && allocatorWatermark <= state.allocatorWatermark && !forceWriterStateRecord) {
        return state;
    }
    const publication = finalizeMigrationEmission({
        state,
        intents,
        publicationInstant,
        allocatorWatermark,
        forceWriterStateRecord,
    });
    if (publication instanceof Error) {
        return publication;
    }
    /** @type {Array<import('./database/root_database').DatabaseBatchOperation>} */
    const operations = [];
    const rejected = await appendJournalPublicationOps(targetStorage.journal, operations, publication);
    if (rejected !== undefined) {
        return rejected;
    }
    await targetStorage.batch(operations);
    return publication.writerState;
}

/**
 * Build the target replica's Journal for one migration and publish M1 over it.
 *
 * This is the whole Journal half of a cutover in one call: the source's retained
 * history travels into the inactive target under the migration's source->target codec,
 * and the M1 records state what the migration changed about that history. Both land
 * before the cutover selects the target, so a failure anywhere in between leaves the
 * previous active pair selected.
 *
 * @param {SchemaStorage} sourceStorage - The still-active source replica.
 * @param {SchemaStorage} targetStorage - The inactive target replica being built.
 * @param {string} fingerprint - The local writer name.
 * @param {ReadonlyArray<MigrationIntent>} intents - The M1 value/absence transition.
 * @param {number} publicationInstant - Epoch milliseconds of the migration publication.
 * @param {number} allocatorWatermark - The allocation watermark the target durably establishes.
 * @param {HistoryRewriter} rewriter - The migration's one source->target rewrite.
 * @param {Map<import('./database/types').NodeIdentifier, import('./database/types').NodeIdentifier[]>} desiredValid - The target's validity edges, which M2 encodes.
 * @param {Map<import('./database/types').NodeIdentifier, import('./database/types').Freshness>} targetFreshness - The target's freshness flags, which M3 encodes.
 * @param {import('./database/graph_scheme').GraphScheme} graphScheme - The target schema.
 * @param {import('./database/identifier_lookup').IdentifierLookup} targetLookup - The target replica's identifier lookup.
 * @param {import('./migration_merge').MigrationMerges} mergeTargets - The target-present merge nodes, whose
 *   merge records M1 brings to their target values.
 * @returns {Promise<number>} - The final committed allocator watermark after M1-M3.
 */
async function buildMigrationJournal(sourceStorage, targetStorage, fingerprint, intents, publicationInstant, allocatorWatermark, rewriter, desiredValid, targetFreshness, graphScheme, targetLookup, mergeTargets) {
    await carryRetainedJournal(sourceStorage, targetStorage, rewriter);
    const sourceWriterState = await readCommittedWriterState(sourceStorage.journal, fingerprint);
    if (sourceWriterState instanceof Error) {
        throw sourceWriterState;
    }
    // Legacy checkpoints can carry an already committed local allocator floor
    // without any physical WriterStateRecord witness. The replayed allocator
    // would otherwise be zero even though the carried writer-state metadata is
    // larger. Reify that floor during migration, without pretending a new index
    // was allocated. This is an O(H) maintenance-only scan, never routine open.
    const carried = await readRetainedJournalSource(targetStorage.journal, sourceWriterState);
    if (carried instanceof Error) {
        throw carried;
    }
    const localName = journalAuthorToString(sourceWriterState.localWriter);
    let witnessedWatermark = 0;
    const unread = await forEachRetainedRecord(carried, (record) => {
        if (isWriterStateRecord(record) && journalAuthorToString(record.id.author) === localName) {
            witnessedWatermark = record.lastNodeIndex;
        }
        return undefined;
    });
    if (unread !== undefined) {
        throw unread;
    }
    if (witnessedWatermark > sourceWriterState.allocatorWatermark) {
        throw makeJournalPublicationError(
            "migration source writer state is below its retained allocator witness"
        );
    }
    const forceWriterStateRecord = witnessedWatermark < sourceWriterState.allocatorWatermark;

    const targetWriterState = await publishMigrationM1(
        targetStorage,
        sourceWriterState,
        [...intents, ...await mergeIntentsOf(carried, mergeTargets, intents)],
        publicationInstant,
        allocatorWatermark,
        forceWriterStateRecord
    );
    if (targetWriterState instanceof Error) {
        throw targetWriterState;
    }
    const localWriter = makeJournalAuthor(fingerprint);
    if (localWriter instanceof Error) {
        throw localWriter;
    }
    // §16 and §17: M2 encodes the target's validity edges and M3 its persistent
    // staleness, so replay derives the same facts the target graph persists.
    const repaired = await repairMigrationJournal({
        targetStorage,
        graphScheme,
        targetLookup,
        localWriter,
        desiredValid,
        targetFreshness,
        state: targetWriterState,
        publicationInstant,
        mergeOf: mergeTargets.mergeOf,
    });
    if ("error" in repaired) {
        throw repaired.error;
    }
    // The migration target's retained replay state is the summary the cutover selects,
    // so it is written before the pointer moves. `incremental-graph-journal-storage.md`
    // §Change-bounded proof summary permits Journal-aware migration to rebuild the
    // summary while traversing H, which is what `repairMigrationJournal` does, and
    // §Derived indexes requires a maintained index to be updated in durable staging
    // before the state it describes becomes active.
    /** @type {Array<import('./database/root_database').DatabaseBatchOperation>} */
    const operations = [];
    if (repaired.records.length > 0) {
        const rejected = await appendJournalPublicationOps(targetStorage.journal, operations, repaired);
        if (rejected !== undefined) {
            throw rejected;
        }
    }
    const stateRejected = await appendRetainedStateOp(targetStorage.journal, operations, repaired.retainedState);
    if (stateRejected !== undefined) {
        throw stateRejected;
    }
    await targetStorage.batch(operations);
    return repaired.writerState.allocatorWatermark;
}

module.exports = {
    buildMigrationJournal,
};
