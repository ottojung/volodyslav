/**
 * The part of a retained replica its committed frontier names.
 *
 * A synchronization streams imported foreign records into the active Journal sublevel
 * before its cutover batch commits the frontier which names them
 * (`journal_publish/sync_in_place.js`), so an abandoned synchronization can leave records
 * beyond the frontier. They are not part of the database's Journal.
 */

const {
    compareJournalSequence,
    journalSequenceAtFrontier,
    makeJournalReplica,
    makeJournalSourceReadError,
} = require("../journal");

/** @typedef {import("../journal/records").JournalRecord} JournalRecord */
/** @typedef {import("../journal/replica").JournalReplica} JournalReplica */
/** @typedef {import("../journal/types").JournalAuthor} JournalAuthor */
/** @typedef {import("../journal/emission").CommittedWriterState} CommittedWriterState */
/** @typedef {import("../journal/errors").AnyJournalError} JournalError */

/**
 * @param {JournalReplica} replica - The replica `streams` assembled to.
 * @param {Array<[JournalAuthor, Array<JournalRecord>]>} streams - Every physical record, per writer.
 * @param {CommittedWriterState} committed
 * @returns {JournalReplica | JournalError}
 */
function boundReplicaToCommitted(replica, streams, committed) {
    /** @type {Array<[JournalAuthor, Array<JournalRecord>]>} */
    const bounded = [];
    let trimmed = false;
    for (const [author, records] of streams) {
        const through = journalSequenceAtFrontier(committed.committedFrontier, author);
        const kept = records.filter((record) => compareJournalSequence(record.id.sequence, through) <= 0);
        if (kept.length !== records.length) trimmed = true;
        if (kept.length > 0) bounded.push([author, kept]);
    }
    if (!trimmed) {
        return replica;
    }
    const committedReplica = makeJournalReplica(bounded);
    if (committedReplica instanceof Error) {
        return makeJournalSourceReadError(
            "the journal sublevel could not assemble its committed replica: " + committedReplica.message
        );
    }
    return committedReplica;
}

module.exports = { boundReplicaToCommitted };
