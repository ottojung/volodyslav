/**
 * The dropped Journal ranges one maintenance pass has fetched, kept while it runs
 * (`docs/specs/skrynia-local-storage-limit.md`, "Maintenance passes fetch inside the
 * pass").
 *
 * Whole-history maintenance reads records one at a time by coordinate (a migration's
 * occurrence and record lookups, the publish's comparison of held records), and many
 * records sit in one dropped range. Without this, each such read fetched its whole
 * range again: an update's migration fetched every range about a dozen times. Now the
 * rows of a range fetched in a pass are kept, keyed by the pass's fetcher, so they go
 * when the pass ends and its fetcher is let go. They are bounded by bytes
 * (`memory_caps.js`, `fetchedRangeBytes`), the least recently used range going first,
 * and a range larger than the bound is not kept. A fetch that fails is not kept either,
 * so the next read asks again.
 */

const { LRUCache } = require('lru-cache');
const { memoryCaps } = require('../memory_caps');

/** @typedef {import('./journal_item_fetcher').JournalItemFetcher} JournalItemFetcher */

/**
 * One kept range: its size as stored in the cache folder, and its rows once fetched.
 * @typedef {{ bytes: number, rows: Promise<Map<bigint, string>> }} KeptRange
 */

/** @type {WeakMap<JournalItemFetcher, LRUCache<string, KeptRange>>} */
const byFetcher = new WeakMap();

/**
 * The ranges `fetcher`'s pass keeps.
 * @param {JournalItemFetcher} fetcher
 * @returns {LRUCache<string, KeptRange>}
 */
function keptBy(fetcher) {
    const known = byFetcher.get(fetcher);
    if (known !== undefined) return known;
    /** @type {LRUCache<string, KeptRange>} */
    const made = new LRUCache({
        maxSize: Math.max(1, memoryCaps().fetchedRangeBytes),
        sizeCalculation: (kept) => Math.max(1, kept.bytes),
    });
    byFetcher.set(fetcher, made);
    return made;
}

/**
 * The rows of one range, fetched with `fetch` the first time the pass of `fetcher`
 * asks for them, and from memory after that while they are kept.
 * @param {JournalItemFetcher} fetcher - The pass's fetcher, which names the pass.
 * @param {string} name - The range's stub key and hash: what the rows depend on.
 * @param {number} bytes - The range's stored size.
 * @param {() => Promise<Map<bigint, string>>} fetch
 * @returns {Promise<Map<bigint, string>>}
 */
async function rowsOfPassRange(fetcher, name, bytes, fetch) {
    const kept = keptBy(fetcher);
    const known = kept.get(name);
    if (known !== undefined) return await known.rows;
    const rows = fetch();
    kept.set(name, { bytes, rows });
    try {
        return await rows;
    } catch (error) {
        if (kept.peek(name)?.rows === rows) kept.delete(name);
        throw error;
    }
}

module.exports = {
    rowsOfPassRange,
};
