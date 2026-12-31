/**
 * Measuring Journal and media volume (`docs/specs/skrynia-volume.md`, "Measuring").
 *
 * Read-only: it reads the committed cut and every retained record of the active
 * replica, and lists the media library. It writes nothing.
 */

const path = require('path');
const { getRootDatabase, JournalDatabaseNotStartedError, LIVE_DATABASE_WORKING_PATH } = require('../database');
const { localRecordTexts, readCommittedCut } = require('./local_cut');
const { utf8 } = require('../../../skrynia');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../../../media_library').MediaLibrary} MediaLibrary */

/**
 * @typedef {object} AuthorVolume
 * @property {string} author
 * @property {number} records
 * @property {number} bytes
 */

/**
 * @typedef {object} VolumeReport
 * @property {number} writers
 * @property {number} records
 * @property {number} bytes
 * @property {Array<AuthorVolume>} authors
 * @property {number} entryListRecords - Value records of the `all_events` node.
 * @property {number} newestEntryListRecordBytes
 * @property {number} recordsPerEntryListChange - Records over entry-list records, as a rough per-entry cost.
 * @property {number} bytesPerEntryListChange
 * @property {number} mediaFiles
 * @property {number} mediaBytes
 * @property {number} longestEventId
 * @property {Array<string>} eventIdsOutsideKeyGrammar
 */

/**
 * Whether a record text is a value record of the `all_events` node.
 * @param {string} text
 * @returns {boolean}
 */
function isEntryListValue(text) {
    if (!text.includes('all_events')) return false;
    try {
        const record = JSON.parse(text);
        if (record === null || typeof record !== 'object' || record.kind !== 'value' || typeof record.node !== 'string') {
            return false;
        }
        const node = JSON.parse(record.node);
        return node !== null && typeof node === 'object' && node.head === 'all_events';
    } catch {
        return false;
    }
}

/**
 * @param {RootDatabase} rootDatabase
 * @param {MediaLibrary} mediaLibrary
 * @returns {Promise<VolumeReport>}
 */
async function measureVolume(rootDatabase, mediaLibrary) {
    const cut = await readCommittedCut(rootDatabase);
    /** @type {Array<AuthorVolume>} */
    const authors = [];
    let entryListRecords = 0;
    let newestEntryListRecordBytes = 0;
    for (const [author, end] of cut.frontier) {
        let records = 0;
        let bytes = 0;
        for await (const text of localRecordTexts(rootDatabase, author)(BigInt(1), end)) {
            const size = utf8(text).length;
            records += 1;
            bytes += size;
            if (isEntryListValue(text)) {
                entryListRecords += 1;
                newestEntryListRecordBytes = size;
            }
        }
        authors.push({ author, records, bytes });
    }
    const records = authors.reduce((sum, a) => sum + a.records, 0);
    const bytes = authors.reduce((sum, a) => sum + a.bytes, 0);
    let mediaFiles = 0;
    let mediaBytes = 0;
    let longestEventId = 0;
    /** @type {Set<string>} */
    const outside = new Set();
    for (const item of await mediaLibrary.list()) {
        mediaFiles += 1;
        mediaBytes += (await mediaLibrary.read(item))?.length ?? 0;
        longestEventId = Math.max(longestEventId, item.eventId.length);
        if (!/^[A-Za-z0-9_-]+$/.test(item.eventId)) outside.add(item.eventId);
    }
    const changes = Math.max(entryListRecords, 1);
    return {
        writers: cut.frontier.size,
        records,
        bytes,
        authors,
        entryListRecords,
        newestEntryListRecordBytes,
        recordsPerEntryListChange: Math.round(records / changes),
        bytesPerEntryListChange: Math.round(bytes / changes),
        mediaFiles,
        mediaBytes,
        longestEventId,
        eventIdsOutsideKeyGrammar: [...outside].sort(),
    };
}

/**
 * Measure the live database of this working directory.
 * @param {import('../database/synchronize').Capabilities & { mediaLibrary: MediaLibrary }} capabilities
 * @returns {Promise<VolumeReport>}
 */
async function measureLiveVolume(capabilities) {
    const live = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
    if ((await capabilities.checker.directoryExists(live)) === null) {
        throw new JournalDatabaseNotStartedError('volume measurement');
    }
    const rootDatabase = await getRootDatabase(capabilities);
    try {
        return await measureVolume(rootDatabase, capabilities.mediaLibrary);
    } finally {
        await rootDatabase.close();
    }
}

module.exports = {
    measureLiveVolume,
    measureVolume,
};
