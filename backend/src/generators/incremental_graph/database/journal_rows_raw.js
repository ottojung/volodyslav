/**
 * Writing the Journal rows of a browser database that a drop to the cache folder, or a
 * fetch back from it, replaces (`docs/specs/skrynia-local-storage-limit.md`, "Dropping:
 * upload first, then drop", "Counting bytes").
 *
 * Such a write replaces rows by rows that stand for the same records: a range of record
 * rows by one range stub (and header stubs for heads), or the other way round. So:
 *
 * - every operation carries the stored bytes of the row it replaces, read by the
 *   caller, and the count subtracts exactly those (`PRIOR_ROW_BYTES`), so a drop lowers
 *   the count by what it freed and its drift bound does not grow;
 * - every operation keeps the replica's `mirror` marker (`KEEPS_REPLICA_MEANING`), so
 *   the inactive replica is still caught up by the records between the two Journals
 *   and not copied whole;
 * - the whole change is one batch, so it lands together or not at all.
 */

const { PRIOR_ROW_BYTES } = require('./stored_bytes_hook');
const { KEEPS_REPLICA_MEANING } = require('./replica_mirror');
const { storedText, utf8ByteLength } = require('./stored_bytes');
const { rawRows } = require('./stored_bytes_recount');

/** @typedef {import('./types').RootLevelType} RootLevelType */

/** @typedef {'x' | 'y'} JournalReplica */

/**
 * One row of a replica's Journal to write: `text` to put it, `undefined` to delete it,
 * and `priorText`, the text the row holds now (`undefined` when it holds none).
 * @typedef {object} JournalRowChange
 * @property {JournalReplica} replica
 * @property {string} key - The key inside the replica's `journal` sublevel.
 * @property {string | undefined} text
 * @property {string | undefined} priorText
 */

/**
 * @param {JournalReplica} replica
 * @returns {string}
 */
function journalPrefix(replica) {
    return '!' + replica + '!!journal!';
}

/**
 * Write the changes in one batch.
 * @param {RootLevelType} db
 * @param {ReadonlyArray<JournalRowChange>} changes
 * @returns {Promise<void>}
 */
async function writeJournalRows(db, changes) {
    if (changes.length === 0) return;
    const operations = changes.map((change) => {
        const key = journalPrefix(change.replica) + change.key;
        const prior = change.priorText === undefined ? 0 : utf8ByteLength(key) + utf8ByteLength(change.priorText);
        return change.text === undefined
            ? { type: 'del', key, keyEncoding: 'utf8', [PRIOR_ROW_BYTES]: prior, [KEEPS_REPLICA_MEANING]: true }
            : {
                type: 'put', key, value: change.text, keyEncoding: 'utf8', valueEncoding: 'utf8',
                [PRIOR_ROW_BYTES]: prior, [KEEPS_REPLICA_MEANING]: true,
            };
    });
    await Reflect.apply(db.batch, db, [operations, { keyEncoding: 'utf8' }]);
}

/**
 * Every row of the range-stub family of both replicas' Journals, as raw text, for the
 * cache cleanup.
 * @param {RootLevelType} db
 * @returns {AsyncGenerator<{ replica: JournalReplica, key: string, text: string }>}
 */
async function* rangeStubRows(db) {
    /** @type {ReadonlyArray<JournalReplica>} */
    const replicas = ['x', 'y'];
    for (const replica of replicas) {
        const prefix = journalPrefix(replica) + 'dropped|';
        for await (const [key, value] of rawRows(db, { gte: prefix, lt: prefix.slice(0, -1) + '}' })) {
            yield { replica, key: key.slice(journalPrefix(replica).length), text: storedText(value) };
        }
    }
}

module.exports = {
    rangeStubRows,
    writeJournalRows,
};
