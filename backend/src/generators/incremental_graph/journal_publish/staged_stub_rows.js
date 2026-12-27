/**
 * Staging a receiver's retained Journal into the inactive target when some of its old
 * rows are dropped to this browser's cache folder
 * (`docs/specs/skrynia-local-storage-limit.md`, "Migrations, rebuild and reset", "Reset").
 *
 * A reset stages the receiver's whole retained history into the replica it builds
 * (`staged_records.js`). Read through the receiver's streaming source, every dropped
 * range would be fetched from the cache folder and written back as full rows, so a
 * browser with most of its history dropped would fill up again, and its next drop pass
 * would cut new ranges and upload them again. Here a dropped range travels as it is
 * stored instead: its range stub and the header stubs inside it are copied as rows,
 * naming the same cache object, and nothing is fetched. A row the target already holds
 * inside such a range (the reset's source snapshot holds the same records) is deleted,
 * because the receiver's records are what the target keeps there, as when they are
 * written over it, and the range now stands for them. Every other record is decoded,
 * checked against its key and written as `stageRetainedRecords` writes it. A range
 * that would overlap a range stub the target already holds is read through the pass's
 * fetcher and written as rows, as before.
 *
 * The heads keep their header stubs: the cutover batch writes every retained shard,
 * and the shard writer writes a header stub for each head inside a dropped range
 * (`keepHeadHeader`, `retained_shard_writer.js`).
 */

const {
    journalKeyToString, journalTextToString, stringToJournalKey, stringToJournalText,
} = require('../database');
const {
    encodeJournalRecord, journalAuthorToString, journalSequenceToString, makeJournalSourceReadError,
    tryDecodeJournalRecord,
} = require('../journal');
const {
    RANGE_STUB_KEY_PREFIX, currentJournalItemFetcher, isHeaderStub, isRangeStub, looksLikeStub,
    makeJournalRecordKey, overlapsDroppedRange, parseJournalStub, parseRangeStubKey, rangesOfJournal,
    recordKeyText, resolvedRecordRows, sequenceOfRecordKey,
} = require('../journal_store');

/** @typedef {import('../journal/oracle/record_source').JournalSource} JournalSource */
/** @typedef {import('../journal_store/sublevel_source').JournalRanges} JournalRanges */
/** @typedef {import('../database/root_database').SchemaStorage} SchemaStorage */
/** @typedef {{ push: (operation: *) => Promise<void> }} OperationWriter */

/**
 * One range stub of the receiver, raw, with whether it is carried as a stub.
 * @typedef {object} ReceiverRange
 * @property {string} key
 * @property {string} text
 * @property {bigint} from
 * @property {bigint} to
 * @property {boolean} carried
 */

const UPPER = '\uFFFF';

/**
 * The range stubs of `author` in the receiver, in coordinate order.
 * @param {JournalRanges} receiver
 * @param {string} author
 * @returns {Promise<Array<ReceiverRange>>}
 */
async function receiverRangesOf(receiver, author) {
    /** @type {Array<ReceiverRange>} */
    const ranges = [];
    const prefix = RANGE_STUB_KEY_PREFIX + author + '|';
    for await (const [rawKey, rawText] of receiver.iterator({ gte: stringToJournalKey(prefix), lte: stringToJournalKey(prefix + UPPER) })) {
        const key = journalKeyToString(rawKey);
        const text = journalTextToString(rawText);
        const named = parseRangeStubKey(key);
        if (named === undefined || named.author !== author || !isRangeStub(parseJournalStub(text))) {
            throw makeJournalSourceReadError('the range stub ' + key + ' is malformed');
        }
        ranges.push({ key, text, from: named.from, to: named.to, carried: false });
    }
    return ranges;
}

/**
 * Write one receiver record row as `stageRetainedRecords` writes it, checked against its key.
 * @param {SchemaStorage} target
 * @param {OperationWriter} writer
 * @param {string} key
 * @param {string} text
 * @param {(recordKey: string) => Error} makeError
 */
async function stageRecordRow(target, writer, key, text, makeError) {
    const record = tryDecodeJournalRecord(text);
    if (record instanceof Error) throw record;
    const recordKey = makeJournalRecordKey(record.id.author, record.id.sequence);
    if (recordKey instanceof Error) throw makeError(journalAuthorToString(record.id.author));
    if (journalKeyToString(recordKey) !== key) {
        throw makeJournalSourceReadError('the journal sublevel key ' + key + ' disagrees with the record it stores');
    }
    await writer.push(target.journal.putOp(recordKey, stringToJournalText(encodeJournalRecord(record))));
}

/**
 * Carry one receiver range into the target: as its stub when no range stub of the
 * target overlaps it, deleting the target's rows the receiver holds nothing at;
 * otherwise as its rows, fetched by the running pass.
 * @param {SchemaStorage} target
 * @param {OperationWriter} writer
 * @param {JournalRanges} receiver
 * @param {string} author
 * @param {ReceiverRange} range
 * @param {(recordKey: string) => Error} makeError
 */
async function stageRange(target, writer, receiver, author, range, makeError) {
    const targetRanges = rangesOfJournal(target.journal);
    const bounds = {
        gte: stringToJournalKey(recordKeyText(author, range.from)),
        lte: stringToJournalKey(recordKeyText(author, range.to)),
    };
    if (await overlapsDroppedRange(targetRanges, author, range.from, range.to)) {
        for await (const [key, text] of resolvedRecordRows(receiver, author, range.from, range.to, currentJournalItemFetcher())) {
            await stageRecordRow(target, writer, journalKeyToString(key), text, makeError);
        }
        return;
    }
    range.carried = true;
    await writer.push(target.journal.putOp(stringToJournalKey(range.key), stringToJournalText(range.text)));
    /** @type {Set<string>} */
    const held = new Set();
    for await (const [rawKey] of receiver.iterator(bounds)) held.add(journalKeyToString(rawKey));
    for await (const [rawKey] of target.journal.entries(bounds)) {
        if (!held.has(journalKeyToString(rawKey))) await writer.push(target.journal.delOp(rawKey));
    }
}

/**
 * Stage the receiver's retained records into the target, its dropped ranges as stubs.
 * @param {SchemaStorage} target
 * @param {OperationWriter} writer
 * @param {JournalSource} retainedSource - Names each writer and its retained length.
 * @param {JournalRanges} receiver - The receiver's Journal rows, as stored.
 * @param {(recordKey: string) => Error} makeError
 * @returns {Promise<void>}
 */
async function stageRetainedRows(target, writer, retainedSource, receiver, makeError) {
    for (const writerAuthor of retainedSource.writers()) {
        const author = journalAuthorToString(writerAuthor);
        const length = retainedSource.retainedLengthOf(writerAuthor);
        if (length === undefined) continue;
        const end = BigInt(journalSequenceToString(length));
        const ranges = (await receiverRangesOf(receiver, author)).filter((range) => range.to <= end);
        for (const range of ranges) await stageRange(target, writer, receiver, author, range, makeError);
        let expected = BigInt(1);
        let next = 0;
        /** @param {bigint} until */
        const covered = (until) => {
            while (expected < until) {
                const range = ranges[next];
                if (range === undefined || range.from > expected) {
                    throw makeJournalSourceReadError('the retained journal of ' + author + ' has a hole at ' + expected.toString());
                }
                if (range.to >= expected) expected = range.to + BigInt(1);
                next += 1;
            }
        };
        const rows = receiver.iterator({
            gte: stringToJournalKey(recordKeyText(author, BigInt(1))), lte: stringToJournalKey(recordKeyText(author, end)),
        });
        for await (const [rawKey, rawText] of rows) {
            const key = journalKeyToString(rawKey);
            const sequence = sequenceOfRecordKey(key);
            if (sequence === undefined) continue;
            const text = journalTextToString(rawText);
            const inRange = ranges.find((range) => range.from <= sequence && sequence <= range.to);
            covered(sequence);
            expected = sequence + BigInt(1) > expected ? sequence + BigInt(1) : expected;
            if (inRange !== undefined && !inRange.carried) continue;
            if (looksLikeStub(text)) {
                if (inRange === undefined || !isHeaderStub(parseJournalStub(text))) {
                    throw makeJournalSourceReadError('the stub at ' + key + ' is covered by no range');
                }
                await writer.push(target.journal.putOp(rawKey, stringToJournalText(text)));
            } else {
                await stageRecordRow(target, writer, key, text, makeError);
            }
        }
        covered(end + BigInt(1));
    }
}

module.exports = {
    stageRetainedRows,
};
