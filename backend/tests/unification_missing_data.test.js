/**
 * The unifier lets an item that is not stored locally, and a fetch of one that failed
 * for want of vau.place, through unwrapped (`docs/specs/skrynia-local-storage-limit.md`,
 * "Fetching without holding the graph lock", step 4): the pass that ran it sees what it
 * met. Every other read failure is wrapped in `UnificationReadError`.
 */

const { unifyStores, isUnificationReadError } = require('../src/generators/incremental_graph/database/unification');
const { makeMissingDataError, makeNeedsVauPlaceError } = require('../src/missing_data');

/**
 * An adapter over one key present on both sides, whose `side` read throws `error`.
 * @param {'source' | 'target'} side
 * @param {unknown} error
 */
function failingAdapter(side, error) {
    const fail = async () => { throw error; };
    const value = async () => ({ type: 'x' });
    return {
        async *listSourceKeys() { yield 'values\x00a'; },
        async *listTargetKeys() { yield 'values\x00a'; },
        readSource: side === 'source' ? fail : value,
        readTarget: side === 'target' ? fail : value,
        equals: () => false,
        putTarget: async () => undefined,
        deleteTarget: async () => undefined,
    };
}

describe('unifyStores and data kept on vau.place only', () => {
    const missing = makeMissingDataError('a', 'ab'.repeat(32), 'value');

    test.each([['source'], ['target']])('a %s read that meets a dropped item throws MissingDataError as it is', async (side) => {
        await expect(unifyStores(failingAdapter(side, missing))).rejects.toBe(missing);
    });

    test.each([['source'], ['target']])('a %s read whose fetch needs vau.place throws NeedsVauPlaceError as it is', async (side) => {
        const needs = makeNeedsVauPlaceError(missing, new Error('offline'));
        await expect(unifyStores(failingAdapter(side, needs))).rejects.toBe(needs);
    });

    test('any other read failure is wrapped', async () => {
        const failure = await unifyStores(failingAdapter('source', new Error('disk'))).then(() => undefined, (error) => error);
        expect(isUnificationReadError(failure)).toBe(true);
    });
});
