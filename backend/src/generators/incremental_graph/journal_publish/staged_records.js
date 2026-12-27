/**
 * Bounded durable staging of a receiver's retained Journal records.
 *
 * `incremental-graph-journal-sync.md` §Atomic publication and
 * `incremental-graph-journal-reset.md` §Atomicity both permit a transfer to stream
 * into inactive durable staging, with active state changing only at the final
 * replica-pointer cutover. The retained half of a publication is history-sized, so
 * folding it into the one cutover batch would hold the whole retained history in
 * RAM; this module stages it instead, in bounded chunks, into the inactive replica
 * the cutover will later select.
 *
 * ## Why the staging target is the inactive replica
 *
 * A publication targets the namespace which is about to become active, and that
 * namespace is not the active one until the pointer moves. Writing records into it
 * is therefore durable staging rather than a visible change: a fault at any point
 * before the cutover leaves the previously activated replica as the receiver, and
 * the cutover batch is the only write whose success is observed. A retry re-stages
 * the same deterministic record keys, so an abandoned partial stage is overwritten
 * rather than accumulated.
 *
 * ## Why the chunks are bounded
 *
 * Each record becomes one `put` operation under its own author-and-coordinate key,
 * and the writer flushes a full chunk before queueing the next, so the staging path
 * holds at most `RAW_BATCH_CHUNK_SIZE` operations plus the record being staged,
 * never the complete retained history. A chunk is written earlier when its texts reach
 * `RAW_BATCH_TEXT_LENGTH`, because a record carries a whole node value. The chunk size is the database's own
 * `RAW_BATCH_CHUNK_SIZE`, so a staging batch is exactly the size the rest of the
 * tree already uses for large transfers.
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/records').JournalRecord} JournalRecord */
/** @typedef {import('../journal/oracle/record_source').JournalSource} JournalSource */
/** @typedef {import('../journal_sync').RecordGrowth} RecordGrowth */
/** @typedef {import('../database/root_database').SchemaStorage} SchemaStorage */

const { RAW_BATCH_CHUNK_SIZE, RAW_BATCH_TEXT_LENGTH, stringToJournalText } = require('../database');
const {
    encodeJournalRecord,
    journalAuthorToString,
} = require('../journal');
const {
    forEachRetainedRecord,
    makeJournalRecordKey,
} = require('../journal_store');
const { stageRetainedRows } = require('./staged_stub_rows');

/**
 * A `SchemaStorage.batch` writer which never queues more than one bounded chunk.
 *
 * The properties this class carries are:
 * - between `push` calls at most `RAW_BATCH_CHUNK_SIZE - 1` operations are queued, whose
 *   value texts together are shorter than `RAW_BATCH_TEXT_LENGTH`; and
 * - every operation passed to `push` is eventually issued in a `batch` call, either
 *   by `push` itself or by the final `flush`.
 *
 * The proof of those properties is guaranteed by:
 * - `push(...)`: it appends one operation and calls `flush` as soon as either limit is
 *   reached; and
 * - `flush(...)`: it issues everything queued, if anything is, in one `batch` call.
 */
class BoundedBatchWriter {
    /**
     * @param {SchemaStorage} target
     */
    constructor(target) {
        this._target = target;
        /** @type {Array<*>} */
        this._pending = [];
        this._pendingLength = 0;
    }

    /**
     * Queue one operation, and write the queue when it is a complete chunk.
     *
     * @param {*} operation
     * @returns {Promise<void>}
     */
    async push(operation) {
        this._pending.push(operation);
        this._pendingLength += String(operation.value).length;
        if (this._pending.length >= RAW_BATCH_CHUNK_SIZE || this._pendingLength >= RAW_BATCH_TEXT_LENGTH) {
            await this.flush();
        }
    }

    /**
     * Issue every queued operation, including the final partial chunk.
     *
     * @returns {Promise<void>}
     */
    async flush() {
        if (this._pending.length === 0) {
            return;
        }
        const chunk = this._pending;
        this._pending = [];
        this._pendingLength = 0;
        await this._target.batch(chunk);
    }
}

/**
 * @param {SchemaStorage} target
 * @returns {BoundedBatchWriter}
 */
function makeBoundedBatchWriter(target) {
    return new BoundedBatchWriter(target);
}

/**
 * Stage the receiver's retained journal into the inactive target in bounded chunks.
 *
 * The records are folded out of the receiver's own streaming source one at a time
 * and written under their own author-and-coordinate keys, so the target gains exactly
 * the keys `Jfinal` (or `Jreset`) names for them and nothing else. Occurrence keys are
 * not written here: the shared lowering derives the occurrence index from the
 * projection it lowers, so the target's index names the projection and not the
 * receiver's pre-publication occurrences.
 *
 * `makeError` names the failure a record whose storage key the Journal sublevel
 * rejects is reported as, so each front reports the failure against its own outcome.
 *
 * When `retainedJournal` is given and may hold dropped rows (a browser's), the records
 * are staged from its rows instead, and a dropped range travels as its stub
 * (`staged_stub_rows.js`), so staging fetches nothing and fills nothing back.
 *
 * @param {SchemaStorage} target
 * @param {JournalSource} retainedSource - The activated replica's retained journal,
 *   read through its per-writer streaming readers.
 * @param {(recordKey: string) => Error} makeError
 * @param {import('../journal_store/sublevel_source').JournalRanges} [retainedJournal] - The
 *   same replica's Journal rows, as stored.
 * @returns {Promise<void>}
 */
async function stageRetainedRecords(target, retainedSource, makeError, retainedJournal) {
    const writer = makeBoundedBatchWriter(target);
    if (retainedJournal !== undefined && retainedJournal.keepsEveryRow !== true) {
        await stageRetainedRows(target, writer, retainedSource, retainedJournal, makeError);
        await writer.flush();
        return;
    }
    const failure = await forEachRetainedRecord(retainedSource, async (record) => {
        const key = makeJournalRecordKey(record.id.author, record.id.sequence);
        if (key instanceof Error) {
            throw makeError(journalAuthorToString(record.id.author));
        }
        await writer.push(target.journal.putOp(key, stringToJournalText(encodeJournalRecord(record))));
        return undefined;
    });
    if (failure !== undefined) {
        throw failure;
    }
    await writer.flush();
}

/**
 * Stage one operation's journal growth into the inactive target in bounded chunks.
 *
 * The growth is the imported foreign suffix re-read from the held source followed
 * by the operation-authored records, so streaming it into the target makes the
 * target hold every record `Jfinal` (or `Jreset`) names without ever materialising
 * the imported suffix. A reader failure during the re-read throws before the
 * cutover, which is the failure-before-cutover case both specifications allow.
 *
 * @param {SchemaStorage} target
 * @param {RecordGrowth} recordGrowth
 * @param {(recordKey: string) => Error} makeError
 * @returns {Promise<void>}
 */
async function stageGrowthRecords(target, recordGrowth, makeError) {
    const writer = makeBoundedBatchWriter(target);
    await recordGrowth.forEachRecord(async (record) => {
        const key = makeJournalRecordKey(record.id.author, record.id.sequence);
        if (key instanceof Error) {
            throw makeError(journalAuthorToString(record.id.author));
        }
        await writer.push(target.journal.putOp(key, stringToJournalText(encodeJournalRecord(record))));
    });
    await writer.flush();
}

module.exports = {
    makeBoundedBatchWriter,
    stageGrowthRecords,
    stageRetainedRecords,
};
