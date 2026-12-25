/**
 * The range operations of an in-memory `GenericDatabase` fake, over its backing map:
 * ordered bounded iteration and clearing, as a LevelDB sublevel answers them.
 * Not a test file.
 *
 * @param {Map<string, unknown>} store
 */
function inMemoryRanges(store) {
    return {
        /** @param {{gte?: string, lte?: string, limit?: number, reverse?: boolean}} [options] */
        async *entries({ gte, lte, limit, reverse } = {}) {
            const keys = [...store.keys()].sort().filter(
                (key) => (gte === undefined || key >= gte) && (lte === undefined || key <= lte)
            );
            if (reverse === true) keys.reverse();
            for (const key of keys.slice(0, limit)) yield [key, store.get(key)];
        },
        /** @param {{gte?: string, lte?: string}} [options] */
        async clear({ gte, lte } = {}) {
            for (const key of [...store.keys()]) {
                if ((gte === undefined || key >= gte) && (lte === undefined || key <= lte)) store.delete(key);
            }
        },
    };
}

module.exports = { inMemoryRanges };
