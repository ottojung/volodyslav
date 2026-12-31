/**
 * Carrying dropped Journal rows through a migration whose codec rewrites records
 * (`docs/specs/skrynia-local-storage-limit.md`, "Migrations, rebuild and reset").
 *
 * In a browser database a dropped run of one writer's rows is one range stub, and a
 * row of it that is a node's head keeps a header stub at its own key. A codec that keeps
 * every record's text carries both as they are (`journal_rewrite.js`). Any other codec
 * changes the records' text, so the bytes a stub names are not the target's: the carry
 * fetches each dropped range inside the migration's pass, one range at a time, rewrites
 * its records and writes them as full rows, and then writes neither the range stub nor
 * its header stubs. The rewritten rows are new bytes that nothing has published at the
 * new version, so they stay local until a publish confirms them.
 */

const {
    RANGE_STUB_KEY_PREFIX,
    currentJournalItemFetcher,
    fetchRangeRows,
    looksLikeStub,
    rangesOfJournal,
    recordKeyText,
    sequenceOfRecordKey,
    storedRanges,
} = require("./journal_store");
const { makeJournalPublicationError } = require("./journal");
const { stringToJournalKey, stringToJournalText } = require("./database");

/** @typedef {import('./journal_rewrite').HistoryRewriter} HistoryRewriter */
/** @typedef {import('./database/root_database').JournalDatabase} JournalDatabase */
/** @typedef {{ push: (operation: ReturnType<JournalDatabase['putOp']>) => Promise<void> }} JournalWriter */

/**
 * The dropped ranges a carry has written out as full rows, by writer.
 * @typedef {Map<string, Array<{ from: bigint, to: bigint }>>} CarriedRanges
 */

/**
 * Fetch every dropped range of `sourceJournal`, rewrite its records and write them to
 * the target as full rows.
 * @param {JournalDatabase} sourceJournal
 * @param {JournalDatabase} targetJournal
 * @param {JournalWriter} writer - The carry's bounded batch writer.
 * @param {HistoryRewriter} rewriter
 * @returns {Promise<CarriedRanges>}
 */
async function carryDroppedRanges(sourceJournal, targetJournal, writer, rewriter) {
    /** @type {CarriedRanges} */
    const carried = new Map();
    for await (const range of storedRanges(rangesOfJournal(sourceJournal))) {
        const rows = await fetchRangeRows(range, currentJournalItemFetcher());
        for (const [sequence, text] of rows) {
            const keyText = recordKeyText(range.author, sequence);
            const rewritten = rewriter.recordText(text, keyText);
            if (rewritten instanceof Error) {
                throw rewritten;
            }
            await writer.push(targetJournal.putOp(stringToJournalKey(keyText), stringToJournalText(rewritten)));
        }
        const ofAuthor = carried.get(range.author) ?? [];
        ofAuthor.push({ from: range.from, to: range.to });
        carried.set(range.author, ofAuthor);
    }
    return carried;
}

/**
 * Whether a source entry stands for rows `carryDroppedRanges` has already written: a
 * range stub, or a header stub inside one of those ranges. A header stub no carried
 * range covers would name a record the target would not hold, so it is refused.
 * @param {CarriedRanges} carried
 * @param {string} keyText
 * @param {string} text
 * @returns {boolean}
 */
function isCarriedDroppedEntry(carried, keyText, text) {
    if (keyText.startsWith(RANGE_STUB_KEY_PREFIX)) {
        return true;
    }
    if (!keyText.startsWith("record|") || !looksLikeStub(text)) {
        return false;
    }
    const sequence = sequenceOfRecordKey(keyText);
    const author = keyText.slice("record|".length, keyText.lastIndexOf("|"));
    const covered = sequence !== undefined
        && (carried.get(author) ?? []).some((range) => range.from <= sequence && sequence <= range.to);
    if (!covered) {
        throw makeJournalPublicationError("the dropped Journal row " + keyText + " is in no dropped range of the migration source");
    }
    return true;
}

module.exports = {
    carryDroppedRanges,
    isCarriedDroppedEntry,
};
