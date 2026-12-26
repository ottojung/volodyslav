/**
 * How many bytes of this browser's own Journal rows are not on vau.place yet
 * (`docs/specs/skrynia-local-storage-limit.md`, "What gets dropped, and when": "the
 * data past the limit is not synced yet"). They are the live replica's rows of this
 * device's own writer after the end its last confirmed published state names. Nothing
 * may drop them, so Settings counts them apart from the floor.
 */

const skrynia = require('../../../skrynia');
const { journalKeyToString, journalTextToString, stringToJournalKey } = require('../database');
const { readCommittedWriterState, recordKeyText } = require('../journal_store');
const { isJournalError, journalAuthorToString } = require('../journal');
const { withJoinedTransport } = require('../skrynia_sync');
const { publishedCover } = require('./eligibility');

/** @typedef {import('./drop').JournalCacheCapabilities} JournalCacheCapabilities */
/** @typedef {import('../browser_storage').ExclusiveDatabase} ExclusiveDatabase */
/** @typedef {import('../skrynia_sync').JoinedTransport} JoinedTransport */

/**
 * The stored bytes (key and text) of this device's own Journal rows that its last
 * confirmed published state does not cover, read under the exclusive lock. 0 when
 * there is no live browser database.
 * @param {JournalCacheCapabilities} capabilities
 * @param {ExclusiveDatabase} access
 * @param {JoinedTransport} [transport] - A transport the caller keeps open; by default one is opened.
 * @returns {Promise<number>}
 */
async function unsentJournalBytes(capabilities, access, transport = undefined) {
    const cover = await withJoinedTransport(capabilities, transport, async ({ store }) => publishedCover(await store.readPublished()));
    const counted = await access(async (db) => {
        const journal = db.schemaStorageForReplica(db.currentReplicaName()).journal;
        const state = await readCommittedWriterState(journal, db.getFingerprint(), true);
        if (isJournalError(state)) return 0;
        const author = journalAuthorToString(state.localWriter);
        const end = cover?.authors.get(author)?.end ?? BigInt(0);
        let bytes = 0;
        for await (const [rawKey, rawText] of journal.entries({
            gte: stringToJournalKey(recordKeyText(author, end + BigInt(1))),
            lte: stringToJournalKey('record|' + author + '|\uFFFF'),
        })) {
            bytes += skrynia.utf8(journalKeyToString(rawKey)).length + skrynia.utf8(journalTextToString(rawText)).length;
        }
        return bytes;
    });
    return counted ?? 0;
}

module.exports = {
    unsentJournalBytes,
};
