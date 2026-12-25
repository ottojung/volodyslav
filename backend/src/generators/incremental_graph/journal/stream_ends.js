/**
 * Which records at the end of a shared prefix show whether two streams of one writer are
 * the same up to there.
 *
 * Two copies of one database which both kept writing hold different records at the same
 * record ids. Comparing the last shared record alone does not always show it. A writer
 * state record names nothing but an allocator index, and a record like an invalidation
 * can be the same in both copies too: its authority time is only counted up while the
 * writer's clock is behind the greatest time it has seen, for example the one another
 * device wrote.
 *
 * A record which states a time read from the writer's clock is different in two copies,
 * because they wrote it at different moments. So the comparison starts at the last shared
 * record and goes back to the first one which states such a time. That is nearly always
 * within the last publication: its first record, or the change it made.
 */

const { isSemanticEvent, isValueEvent } = require("./records");
const { isMergeEvent } = require("./merge_record");
const { compareJournalSequence, ZERO_JOURNAL_SEQUENCE } = require("./types");
const { predecessorJournalSequence } = require("./coordinates");

/** @typedef {import('./records').JournalRecord} JournalRecord */
/** @typedef {import('./types').JournalSequence} JournalSequence */

/**
 * The most records of one writer a comparison reads. A longer run without a time of its own is
 * one publication that invalidated many nodes. Two copies could agree on this many records and
 * differ before them only if both invalidated the same nodes, starting from the same
 * record id, while their clocks were behind.
 */
const MOST_COMPARED_RECORDS = 16;

/**
 * Whether a record states a time its writer read from the clock: a fresh authority time,
 * or the modification time of a value or a change.
 *
 * @param {JournalRecord} record
 * @returns {boolean}
 */
function statesItsOwnTime(record) {
    return isSemanticEvent(record) && (
        isValueEvent(record) || isMergeEvent(record) ||
        compareJournalSequence(record.authorityTime.logical, ZERO_JOURNAL_SEQUENCE) === 0
    );
}

/**
 * Compare two streams of one writer from their last shared record back to one which states
 * its own time.
 *
 * @param {JournalSequence} last - The last coordinate both streams hold.
 * @param {(sequence: JournalSequence) => Promise<{same: boolean, record?: JournalRecord}>} compareAt -
 *   Compares the two records at one coordinate. It answers no record when what both hold
 *   is the same but cannot be read as one, which ends the comparison.
 * @returns {Promise<boolean>} Whether every compared record is the same.
 */
async function streamEndsAgree(last, compareAt) {
    /** @type {JournalSequence} */
    let sequence = last;
    for (let compared = 0; compared < MOST_COMPARED_RECORDS; compared += 1) {
        const { same, record } = await compareAt(sequence);
        if (!same) {
            return false;
        }
        const previous = predecessorJournalSequence(sequence);
        if (record === undefined || statesItsOwnTime(record) || previous instanceof Error ||
            compareJournalSequence(previous, ZERO_JOURNAL_SEQUENCE) === 0) {
            return true;
        }
        sequence = previous;
    }
    return true;
}

module.exports = {
    streamEndsAgree,
};
