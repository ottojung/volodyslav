/**
 * Bringing a dropped run of Journal rows back from this browser's cache folder
 * (`docs/specs/skrynia-local-storage-limit.md`, "Fetching without holding the graph
 * lock").
 *
 * The item is read by its hash with no lock held and checked against its hash and
 * size. Then, under the exclusive lock and in one local batch, every replica whose
 * range stub still names that item gets its exact rows back, over its header stubs,
 * and loses the range stub. Readers never need this: a maintenance pass reads a
 * dropped range in memory and writes nothing back. It is the way to keep a range local
 * again.
 */

const { journalTextToString, stringToJournalKey } = require('../database');
const { heldStore, makeCacheItemFetcher, openJoinedTransport } = require('../skrynia_sync');
const { withLiveBrowserDatabase } = require('../browser_storage');
const {
    isRangeStub, looksLikeStub, parseJournalStub, rangeStubKey, recordKeyText, rowsOfPacked,
} = require('../journal_store');
const { REPLICAS } = require('./eligibility');

/** @typedef {import('./drop').JournalCacheCapabilities} JournalCacheCapabilities */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/journal_rows_raw').JournalRowChange} JournalRowChange */
/** @typedef {import('../journal_store').RangeStub} RangeStub */

/** Thrown when a replica holds a record where its range stub says the bytes are dropped. */
class JournalRestoreError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'JournalRestoreError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is JournalRestoreError}
 */
function isJournalRestoreError(object) {
    return object instanceof JournalRestoreError;
}

/**
 * The range stub every replica holds under `key`.
 * @param {RootDatabase} db
 * @param {string} key
 * @returns {Promise<Array<{ replica: 'x' | 'y', stub: RangeStub, text: string }>>}
 */
async function stubsAt(db, key) {
    /** @type {Array<{ replica: 'x' | 'y', stub: RangeStub, text: string }>} */
    const found = [];
    for (const replica of REPLICAS) {
        const raw = await db.schemaStorageForReplica(replica).journal.get(stringToJournalKey(key));
        if (raw === undefined) continue;
        const text = journalTextToString(raw);
        const stub = parseJournalStub(text);
        if (isRangeStub(stub)) found.push({ replica, stub, text });
    }
    return found;
}

/**
 * Bring `author`'s dropped rows `from..to` back into every replica whose range stub
 * names them. `unnamed` when no replica holds that range stub. A missing or damaged
 * cache object is rebuilt from this device's published segments; when that fails too,
 * `CacheItemLostError` says so, and nothing local changes.
 * @param {JournalCacheCapabilities} capabilities
 * @param {string} author
 * @param {bigint} from
 * @param {bigint} to
 * @returns {Promise<'fetched' | 'unnamed'>}
 */
async function fetchJournalRange(capabilities, author, from, to) {
    const key = rangeStubKey(author, from, to);
    const { store, settings, client } = await openJoinedTransport(capabilities);
    try {
        const named = await withLiveBrowserDatabase(capabilities, (db) => stubsAt(db, key));
        const first = named?.[0];
        if (first === undefined) return 'unnamed';
        // A missing or damaged cache object is rebuilt from the published Journal.
        const fetch = makeCacheItemFetcher(capabilities, client, settings, heldStore(store));
        const range = { key, author, from, to, stub: first.stub };
        const rows = rowsOfPacked(range, await fetch(first.stub.sha256, first.stub.bytes, { author, from, to }));
        const written = await withLiveBrowserDatabase(capabilities, async (db) => {
            /** @type {Array<JournalRowChange>} */
            const changes = [];
            for (const held of await stubsAt(db, key)) {
                if (held.stub.sha256 !== first.stub.sha256) continue;
                const journal = db.schemaStorageForReplica(held.replica).journal;
                for (const [sequence, text] of rows) {
                    const rowKey = recordKeyText(author, sequence);
                    const raw = await journal.get(stringToJournalKey(rowKey));
                    const now = raw === undefined ? undefined : journalTextToString(raw);
                    if (now !== undefined && !looksLikeStub(now)) {
                        if (now === text) continue;
                        throw new JournalRestoreError(`replica ${held.replica} holds another record at ${rowKey} inside a dropped range`);
                    }
                    changes.push({ replica: held.replica, key: rowKey, text, priorText: now });
                }
                changes.push({ replica: held.replica, key, text: undefined, priorText: held.text });
            }
            await db.browserStorage()?.writeJournalRows(changes);
            return changes.length > 0;
        });
        return written === true ? 'fetched' : 'unnamed';
    } finally {
        await store.close();
    }
}

module.exports = {
    fetchJournalRange,
    isJournalRestoreError,
};
