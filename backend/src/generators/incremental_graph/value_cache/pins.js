/**
 * Cache items in use in memory: the items a drop pass has uploaded and not yet dropped
 * or let go, and the items an operation holds while it works
 * (`docs/specs/skrynia-local-storage-limit.md`, "Dropping: upload first, then drop",
 * "Cleaning up"). Cache cleanup never deletes an object whose item is pinned.
 *
 * One engine runs per browser (the Web Lock `volodyslav-engine`), so the pins of this
 * process are all the pins there are.
 */

/** @type {Map<string, number>} */
const pins = new Map();

/**
 * Pin the item of hash `sha256` until the returned function is called.
 * @param {string} sha256
 * @returns {() => void}
 */
function pinCacheItem(sha256) {
    pins.set(sha256, (pins.get(sha256) ?? 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const left = (pins.get(sha256) ?? 1) - 1;
        if (left <= 0) pins.delete(sha256);
        else pins.set(sha256, left);
    };
}

/**
 * Whether the item of hash `sha256` is pinned now.
 * @param {string} sha256
 * @returns {boolean}
 */
function isCacheItemPinned(sha256) {
    return pins.has(sha256);
}

/** @returns {Set<string>} - The hashes of every item pinned now. */
function pinnedCacheItems() {
    return new Set(pins.keys());
}

module.exports = {
    isCacheItemPinned,
    pinCacheItem,
    pinnedCacheItems,
};
