/**
 * The memory setting (`docs/specs/skrynia-local-storage-limit.md`, "Memory"): one
 * number of bytes that caps what Volodyslav keeps in memory by choice, to go faster.
 * It cannot cap what one operation needs (a migration holds its target graph, a pull
 * holds the entry list), and the interface says so.
 *
 * The number is shared out among four caches, each at a rough size per item:
 * - **the copy of the retained replay state** kept between commits
 *   (`journal_store/retained_registry.js`): four copies when the cap is at least
 *   `RETAINED_COPY_BYTES`, and one below, because each holds a summary of the whole
 *   graph (tens of MB for a long history); there is always one, because without it
 *   every entry save would read the whole summary from storage again;
 * - **decoded published segments** one synchronization keeps while it reads a peer
 *   (`skrynia_sync/peer_reader.js`): up to half the cap, at about 1 MB a segment, between 4
 *   and 64 segments;
 * - **the graph's cache of node instantiations** (`lru_cache.js`): up to a quarter of the
 *   cap, at about 1 KB a node, between 1,000 and 10,000 nodes;
 * - **dropped Journal ranges one maintenance pass fetched** (`journal_store/fetched_ranges.js`),
 *   so that reading record after record of one range fetches it once: a quarter of the
 *   cap, in bytes as the ranges are stored, between 1 MB and 32 MB. The pass lets go of
 *   them when it ends.
 *
 * The default cap gives each cache what it had before the setting existed. Fetched
 * items an operation pins are only names (their bytes are written back to the
 * database), so the setting does not cap them. The setting lives in this process: the
 * caller applies the stored value when the engine opens and whenever it changes.
 */

/** The cap when none is set. */
const DEFAULT_MEMORY_CAP_BYTES = 128 * 1000 * 1000;
/** The smallest cap accepted. */
const MINIMUM_MEMORY_CAP_BYTES = 16 * 1000 * 1000;
/** The copy of the retained replay state is kept only when the cap is at least this. */
const RETAINED_COPY_BYTES = 32 * 1000 * 1000;

const SEGMENT_BYTES = 1000 * 1000;
const NODE_BYTES = 1000;
const MIN_FETCHED_RANGE_BYTES = 1000 * 1000;
const MAX_FETCHED_RANGE_BYTES = 32 * 1000 * 1000;

/**
 * @typedef {object} MemoryCaps
 * @property {number} capBytes - The setting itself.
 * @property {number} retainedCopies - How many copies of retained replay states the process keeps.
 * @property {number} segmentCache - How many decoded segments one peer read keeps.
 * @property {number} nodeCacheEntries - How many node instantiations one graph keeps.
 * @property {number} fetchedRangeBytes - How many bytes of fetched Journal ranges one maintenance pass keeps.
 */

/**
 * @param {number} value
 * @param {number} lowest
 * @param {number} highest
 * @returns {number}
 */
function clamp(value, lowest, highest) {
    return Math.min(highest, Math.max(lowest, value));
}

/**
 * What each cache may keep under a cap of `capBytes`.
 * @param {number} capBytes
 * @returns {MemoryCaps}
 */
function memoryCapsOf(capBytes) {
    return {
        capBytes,
        retainedCopies: capBytes >= RETAINED_COPY_BYTES ? 4 : 1,
        segmentCache: clamp(Math.floor(capBytes / 2 / SEGMENT_BYTES), 4, 64),
        nodeCacheEntries: clamp(Math.floor(capBytes / 4 / NODE_BYTES), 1000, 10000),
        fetchedRangeBytes: clamp(Math.floor(capBytes / 4), MIN_FETCHED_RANGE_BYTES, MAX_FETCHED_RANGE_BYTES),
    };
}

/** @type {MemoryCaps} */
let current = memoryCapsOf(DEFAULT_MEMORY_CAP_BYTES);

/**
 * Apply a memory cap to this process. A graph made after this uses its node cache cap;
 * the retained-state copies and a synchronization's segments follow at once.
 * @param {number} capBytes
 * @returns {MemoryCaps}
 */
function applyMemoryCap(capBytes) {
    current = memoryCapsOf(capBytes);
    return current;
}

/** @returns {MemoryCaps} - The caps in force. */
function memoryCaps() {
    return current;
}

module.exports = {
    DEFAULT_MEMORY_CAP_BYTES,
    MINIMUM_MEMORY_CAP_BYTES,
    RETAINED_COPY_BYTES,
    applyMemoryCap,
    memoryCaps,
    memoryCapsOf,
};
