/**
 * What Settings shows of what a browser stores (`docs/specs/skrynia-local-storage-limit.md`,
 * "The floor", "Over the limit, and a warning", "When things go wrong"), and the
 * smallest limit Settings accepts.
 *
 * - **Counted:** the total the limit applies to, its database and file parts, and of
 *   it: what a drop pass may move to vau.place now (`droppableBytes`, the candidates
 *   that pass every check but the access times: synced values, Journal runs and
 *   photos), what is not on vau.place yet (`unsentBytes`: this device's own Journal rows
 *   after its published end, and photos or recordings not yet uploaded), and the rest,
 *   the floor, which stays on the device whatever the limit.
 * - **The smallest limit:** a pass drops down to 90% of the limit, so the floor must fit
 *   in 90% of it, with a margin for its growth.
 * - **Why it is over the limit**, in words the interface turns into sentences.
 * - **Lost items** (`lostItems`): cache objects that could not come back.
 */

const skrynia = require('../../../skrynia');
const { storedBytesUsage, passDatabaseAccess, tidyBeforeCounting } = require('../browser_storage');
const { isSkryniaTransportSelected, lostItems, mediaDoneName, openJoinedTransport } = require('../skrynia_sync');
const { unsentJournalBytes } = require('../journal_cache');
const { blobDropRefusal, makeBlobIndex } = require('../value_cache');
const { gatherCandidates } = require('./candidates');
const { TARGET_SHARE } = require('./drop_pass');

/** @typedef {import('./candidates').StorageLimitCapabilities} StorageLimitCapabilities */
/** @typedef {import('../value_cache').KeptLocal} KeptLocal */
/** @typedef {import('../value_cache').DropShared} DropShared */
/** @typedef {import('../browser_storage').ExclusiveDatabase} ExclusiveDatabase */
/** @typedef {import('./drop_pass').DropPassResult} DropPassResult */
/** @typedef {import('./order').Candidate} Candidate */

/** How much room above the floor the smallest limit leaves for its growth. */
const FLOOR_MARGIN_BYTES = 10 * 1000 * 1000;

/** Limits are set in whole megabytes. */
const MEGABYTE = 1000 * 1000;

/**
 * @typedef {object} StorageCounts
 * @property {number} storedBytes - What the limit applies to.
 * @property {number} databaseBytes
 * @property {number} fileBytes
 * @property {number} droppableBytes - What a drop pass may move to vau.place now.
 * @property {number} unsentBytes - What is not on vau.place yet, as far as it could be counted.
 * @property {boolean} unsentKnown - False when this device's Journal state could not be
 *   read, so nobody can tell what is unsent: Settings then never says that everything is
 *   on vau.place.
 * @property {number} floorBytes - What stays on this device whatever the limit.
 */

/**
 * Why the total is over the limit, or why it may be soon:
 * - each reason a drop pass stopped for (`StopReason`), from the last pass;
 * - `unsent`: data that is not on vau.place yet is past the limit;
 * - `floor`: what stays on this device whatever the limit is past it;
 * - `recently-opened`: the last pass left out items fetched back in the last day
 *   (`protectedBytes`), and without them the total would be at or under the limit: an
 *   item that must stay for now is larger than the room left;
 * - `pending`: none of these; the next drop pass makes room.
 * @typedef {import('./drop_pass').StopReason | 'unsent' | 'floor' | 'recently-opened' | 'pending'} OverReason
 */

/**
 * @typedef {object} StorageReport
 * @property {number} limitBytes
 * @property {number | undefined} minimumLimitBytes - The smallest limit Settings accepts, when counted.
 * @property {StorageCounts | undefined} counted - `undefined` before the database exists.
 * @property {{ atMillis: number, result: DropPassResult } | undefined} lastPass
 * @property {Array<OverReason>} over - Empty when the total is at or under the limit.
 * @property {number} lostItems - Cache objects that could not come back.
 * @property {DamagedRows} damagedRows - Values rows damaged on this device, which Settings offers to mend.
 */

/**
 * The `values` rows that look like a stub and are none (`database/stub_index.js`), and
 * whether one of them shows no hash, so that no value's bytes are deleted until they
 * are mended (`value_cache/mend.js`).
 * @typedef {{ count: number, deletesStopped: boolean }} DamagedRows
 */

/**
 * The bytes of the candidates a pass could drop now: every Journal run and photo it
 * would try, and every value whose rows pass the synced test.
 * @param {StorageLimitCapabilities} capabilities
 * @param {KeptLocal} keptLocal
 * @param {ExclusiveDatabase} access
 * @param {DropShared} shared
 * @returns {Promise<number>}
 */
async function droppableBytes(capabilities, keptLocal, access, shared) {
    const gathered = await gatherCandidates(capabilities, keptLocal, access, shared);
    if (gathered === undefined) return 0;
    const record = await shared.transport.store.readPublished();
    const published = record === undefined ? undefined : skrynia.parseDeviceState(skrynia.utf8(record.stateText));
    let bytes = 0;
    for (const candidate of gathered.candidates) {
        if (candidate.kind !== 'value') bytes += candidate.bytes;
    }
    const values = gathered.candidates.flatMap((candidate) => candidate.kind === 'value' ? [candidate] : []);
    // Every value is checked under one hold of the exclusive lock.
    const synced = await access(async (db) => {
        const storage = db.browserStorage();
        if (storage === undefined) return 0;
        /** @param {'x' | 'y'} replica */
        const maps = (replica) => shared.index.idToKey(db, storage, replica);
        let syncedBytes = 0;
        for (const candidate of values) {
            const rows = await shared.index.rowsNaming(db, storage, candidate.sha256);
            const text = () => storage.readLocalBlob(candidate.sha256);
            if (await blobDropRefusal(db, rows, published, keptLocal, maps, text) === undefined) syncedBytes += candidate.bytes;
        }
        return syncedBytes;
    });
    return bytes + (synced ?? 0);
}

/**
 * The bytes of photos and recordings this device stores that are not on vau.place yet.
 * @param {StorageLimitCapabilities} capabilities
 * @param {import('../skrynia_sync').JoinedTransport} transport
 * @returns {Promise<number>}
 */
async function unsentMediaBytes(capabilities, { store, settings }) {
    const library = capabilities.mediaLibrary;
    const sizeOf = library.storedContentBytes;
    if (sizeOf === undefined) return 0;
    let bytes = 0;
    for (const item of await library.list()) {
        const size = sizeOf(item);
        if (size !== undefined && await store.readValue(mediaDoneName(settings, item)) !== true) bytes += size;
    }
    return bytes;
}

/**
 * Count what this browser stores, and how much of it may go to vau.place. `undefined`
 * when there is no browser database.
 * @param {StorageLimitCapabilities} capabilities
 * @param {KeptLocal} keptLocal
 * @param {number} limitBytes
 * @returns {Promise<{ counts: StorageCounts, lost: number, damaged: DamagedRows } | undefined>}
 */
async function countStorage(capabilities, keptLocal, limitBytes) {
    const pass = passDatabaseAccess(capabilities);
    try {
        // Garbage is not stored data: blobs no value names any more go before the count,
        // and a count drifted far past what is stored is redone, so the floor holds neither.
        await tidyBeforeCounting(capabilities, pass.access, limitBytes, { thresholds: [limitBytes, TARGET_SHARE * limitBytes], floorShown: true });
        const usage = await storedBytesUsage(capabilities, pass.access);
        if (usage === undefined) return undefined;
        const damaged = await pass.access(async (db) => {
            const storage = db.browserStorage();
            return storage === undefined ? undefined : { count: storage.damagedStubRows().length, deletesStopped: storage.deletesStopped() };
        }) ?? { count: 0, deletesStopped: false };
        const base = { storedBytes: usage.storedBytes, databaseBytes: usage.databaseBytes, fileBytes: usage.fileBytes };
        if (!(await isSkryniaTransportSelected(capabilities))) {
            return { counts: { ...base, droppableBytes: 0, unsentBytes: 0, unsentKnown: true, floorBytes: usage.storedBytes }, lost: 0, damaged };
        }
        const transport = await openJoinedTransport(capabilities);
        try {
            const shared = { transport, index: makeBlobIndex() };
            const droppable = await droppableBytes(capabilities, keptLocal, pass.access, shared);
            const journalUnsent = await unsentJournalBytes(capabilities, pass.access, transport);
            const unsent = (journalUnsent ?? 0) + await unsentMediaBytes(capabilities, transport);
            const floorBytes = Math.max(0, usage.storedBytes - droppable - unsent);
            const counts = { ...base, droppableBytes: droppable, unsentBytes: unsent, unsentKnown: journalUnsent !== undefined, floorBytes };
            return { counts, lost: (await lostItems(transport.store)).length, damaged };
        } finally {
            await transport.store.close();
        }
    } finally {
        await pass.close();
    }
}

/**
 * The smallest limit Settings accepts for a floor: the floor in 90% of it, plus a
 * margin, in whole megabytes.
 * @param {number} floorBytes
 * @returns {number}
 */
function minimumLimitFor(floorBytes) {
    return Math.ceil((floorBytes / TARGET_SHARE + FLOOR_MARGIN_BYTES) / MEGABYTE) * MEGABYTE;
}

/**
 * Why the total is over the limit.
 * @param {number} limitBytes
 * @param {StorageCounts} counts
 * @param {DropPassResult | undefined} last
 * @param {boolean} offline - Whether the network is known to be down now.
 * @returns {Array<OverReason>}
 */
function overReasons(limitBytes, counts, last, offline) {
    if (counts.storedBytes <= limitBytes) return [];
    /** @type {Array<OverReason>} */
    const reasons = offline ? ['offline'] : [];
    if (last?.stopped !== undefined && last.stopped !== 'nothing-left' && !reasons.includes(last.stopped)) reasons.push(last.stopped);
    if (counts.floorBytes > TARGET_SHARE * limitBytes) reasons.push('floor');
    if (counts.unsentBytes > 0 && counts.floorBytes + counts.unsentBytes > TARGET_SHARE * limitBytes) reasons.push('unsent');
    if (last !== undefined && last.protectedBytes > 0 && counts.storedBytes - last.protectedBytes <= limitBytes) reasons.push('recently-opened');
    if (reasons.length === 0) reasons.push(last?.stopped === 'nothing-left' ? 'nothing-left' : 'pending');
    return reasons;
}

/**
 * What Settings shows.
 * @param {StorageLimitCapabilities} capabilities
 * @param {KeptLocal} keptLocal
 * @param {number} limitBytes
 * @param {{ atMillis: number, result: DropPassResult } | undefined} lastPass
 * @returns {Promise<StorageReport>}
 */
async function storageReport(capabilities, keptLocal, limitBytes, lastPass) {
    const counted = await countStorage(capabilities, keptLocal, limitBytes);
    return {
        limitBytes,
        minimumLimitBytes: counted === undefined ? undefined : minimumLimitFor(counted.counts.floorBytes),
        counted: counted?.counts,
        lastPass,
        over: counted === undefined ? [] : overReasons(limitBytes, counted.counts, lastPass?.result, capabilities.grantTransport.reachable?.() === false),
        lostItems: counted?.lost ?? 0,
        damagedRows: counted?.damaged ?? { count: 0, deletesStopped: false },
    };
}

module.exports = {
    FLOOR_MARGIN_BYTES,
    minimumLimitFor,
    overReasons,
    storageReport,
};
