/**
 * A replica's whole retained Journal as one in-memory value, for tests which compare
 * histories. Not a test file.
 */
const {
    journalAuthorToString, makeJournalReplica, makeJournalSourceReadError, tryDecodeJournalRecord,
} = require("../src/generators/incremental_graph/journal");
const {
    forEachRetainedRecord, makeJournalRecordKey, readRetainedJournalSource,
} = require("../src/generators/incremental_graph/journal_store");

/**
 * Every retained record, grouped by writer in stream order. With the committed state it
 * is read as a migration and a projection rebuild read it, and refused when they would
 * refuse it; without, a stream may hold a hole.
 * @param {*} journalDatabase
 * @param {*} [committed]
 */
async function readRetainedJournal(journalDatabase, committed) {
    const byWriter = new Map();
    const collect = (/** @type {*} */ record) => {
        const writer = journalAuthorToString(record.id.author);
        const stream = byWriter.get(writer) ?? [record.id.author, []];
        byWriter.set(writer, stream);
        stream[1].push(record);
        return undefined;
    };
    if (committed === undefined) {
        for await (const key of journalDatabase.keys()) {
            if (!String(key).startsWith("record|")) continue;
            const record = tryDecodeJournalRecord(String(await journalDatabase.get(key)));
            if (record instanceof Error) return record;
            if (makeJournalRecordKey(record.id.author, record.id.sequence) !== key) {
                return makeJournalSourceReadError("the journal key " + key + " disagrees with the record it stores");
            }
            collect(record);
        }
    } else {
        const source = await readRetainedJournalSource(journalDatabase, committed);
        if (source instanceof Error) return source;
        const failure = await forEachRetainedRecord(source, collect);
        if (failure !== undefined) return failure;
    }
    return makeJournalReplica([...byWriter.values()]);
}

module.exports = { readRetainedJournal };
