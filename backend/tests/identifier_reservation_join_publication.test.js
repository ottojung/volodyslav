/**
 * End-to-end publication tests for the joinable identifier reservation.
 *
 * Two live operations which need the same fresh node key share one identifier:
 * the first to need the key reserves it, the second joins that reservation rather
 * than minting a second identifier for the same key. What the joining operation
 * then publishes under the shared identifier is a question about publication
 * order, and the reservation unit tests cannot answer it: they drive the
 * reservation directly and never publish anything.
 *
 * These tests drive the real graph over the real root database. A shared
 * dependency is pulled by its own nested operation under its own telescope and
 * commits before any dependent computor runs (`incremental-graph-volatile-consistency.md`
 * P11), so concurrent dependents that both need it for the first time see one
 * materialisation:
 *
 * - two concurrent dependents materialise the shared node once, under one
 *   identifier, and both compute from that one committed value;
 * - a dependent whose own computor fails does not take the shared node with it:
 *   the shared node stays committed, later operations use it, and no reservation
 *   is left behind.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { createIncrementalGraph } = require('../src/generators/incremental_graph');
const {
    getRootDatabase,
    makeIdentifierLookup,
    IDENTIFIERS_KEY,
} = require('../src/generators/incremental_graph/database');
const { getMockedRootCapabilities } = require('./spies');
const { stubLogger, stubEnvironment } = require('./stubs');
const { numberComputedValue } = require('./computed_value_fixture');

/**
 * @typedef {import('../src/generators/incremental_graph/database/types').NodeIdentifier} NodeIdentifier
 * @typedef {import('../src/generators/incremental_graph/database/types').NodeKeyString} NodeKeyString
 * @typedef {import('../src/generators/incremental_graph/database/types').ComputedValue} ComputedValue
 * @typedef {import('../src/generators/incremental_graph/database/types').RootDatabase} RootDatabase
 */

const KEY_Z = JSON.stringify({ head: 'z', args: [] });

/**
 * @returns {{ promise: Promise<unknown>, resolve: (value?: unknown) => void }}
 */
function makeDeferred() {
    /** @type {(value?: unknown) => void} */
    let resolve = () => {};
    const promise = new Promise((res) => {
        resolve = res;
    });
    return { promise, resolve };
}

/**
 * @returns {import('../src/generators/incremental_graph/database/types').DatabaseCapabilities & {tmpDir: string}}
 */
function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reservation-publication-'));
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    return { ...capabilities, tmpDir };
}

/**
 * @param {string} tmpDir
 */
function cleanup(tmpDir) {
    if (fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

/**
 * The persisted identifier table, which is the durable record of which key owns
 * which identifier. It is the only place a second identifier for one key could
 * become visible.
 * @param {RootDatabase} db
 * @returns {Promise<Array<[NodeIdentifier, NodeKeyString]>>}
 */
async function readPersistedLookup(db) {
    return await db.getSchemaStorage().global.get(IDENTIFIERS_KEY);
}

/**
 * The number of persisted mappings which name the given key. More than one means
 * two identifiers were minted for one key.
 * @param {Array<[NodeIdentifier, NodeKeyString]>} persisted
 * @param {string} key
 * @returns {number}
 */
function countMappingsFor(persisted, key) {
    return persisted.filter(([, nodeKey]) => nodeKey === key).length;
}

/**
 * The committed value of the node the key names.
 * @param {Array<[NodeIdentifier, NodeKeyString]>} persisted
 * @param {string} key
 * @param {RootDatabase} db
 * @returns {Promise<ComputedValue | undefined>}
 */
async function readCommittedValue(persisted, key, db) {
    const lookup = makeIdentifierLookup(persisted);
    const identifier = lookup.keyToId.get(key);
    if (identifier === undefined) {
        throw new Error(`no committed identifier for key ${key}`);
    }
    return await db.getSchemaStorage().values.get(identifier);
}

describe('shared dependency publication', () => {
    test('two concurrent dependents materialise a fresh shared dependency once', async () => {
        const capabilities = getTestCapabilities();
        try {
            const db = await getRootDatabase(capabilities);

            const bothEntered = makeDeferred();
            let entered = 0;
            let zComputations = 0;
            let firstZValue = -1;
            let secondZValue = -1;

            const bothHaveEntered = () => {
                entered += 1;
                if (entered === 2) {
                    bothEntered.resolve();
                }
                return bothEntered.promise;
            };

            const graph = await createIncrementalGraph(capabilities, db, [
                {
                    output: 'z',
                    inputs: [],
                    computor: async () => {
                        const value = zComputations;
                        zComputations += 1;
                        return numberComputedValue(value);
                    },
                    isDeterministic: false,
                    hasSideEffects: false,
                },
                {
                    output: 'x',
                    inputs: ['z'],
                    computor: async ([zValue]) => {
                        firstZValue = zValue.value;
                        await bothHaveEntered();
                        return numberComputedValue(firstZValue);
                    },
                    isDeterministic: false,
                    hasSideEffects: false,
                },
                {
                    output: 'y',
                    inputs: ['z'],
                    computor: async ([zValue]) => {
                        secondZValue = zValue.value;
                        await bothHaveEntered();
                        return numberComputedValue(secondZValue);
                    },
                    isDeterministic: false,
                    hasSideEffects: false,
                },
            ]);

            await Promise.all([graph.pull('x'), graph.pull('y')]);

            // Both dependents' computors were open at the same time, yet the shared
            // node was computed once and both read that one committed value.
            expect(zComputations).toBe(1);
            expect(firstZValue).toBe(0);
            expect(secondZValue).toBe(0);

            const persisted = await readPersistedLookup(db);
            expect(countMappingsFor(persisted, KEY_Z)).toBe(1);
            expect(() => makeIdentifierLookup(persisted)).not.toThrow();
            const committed = await readCommittedValue(persisted, KEY_Z, db);
            expect(committed).toEqual(numberComputedValue(0));
            expect(await graph.getFreshness('x')).toBe('up-to-date');
            expect(await graph.getFreshness('y')).toBe('up-to-date');

            expect(db._pendingAllocations.has(KEY_Z)).toBe(false);
            expect(db._pendingAllocationsById.size).toBe(0);

            await db.close();
        } finally {
            cleanup(capabilities.tmpDir);
        }
    });

    test('a dependent whose computor fails leaves the shared dependency committed for the others', async () => {
        const capabilities = getTestCapabilities();
        try {
            const db = await getRootDatabase(capabilities);

            const bothEntered = makeDeferred();
            let entered = 0;
            let zComputations = 0;
            let abandonedZValue = -1;
            let survivorZValue = -1;

            const bothHaveEntered = () => {
                entered += 1;
                if (entered === 2) {
                    bothEntered.resolve();
                }
                return bothEntered.promise;
            };

            const graph = await createIncrementalGraph(capabilities, db, [
                {
                    output: 'z',
                    inputs: [],
                    computor: async () => {
                        const value = zComputations;
                        zComputations += 1;
                        return numberComputedValue(value);
                    },
                    isDeterministic: false,
                    hasSideEffects: false,
                },
                {
                    output: 'x',
                    inputs: ['z'],
                    computor: async ([zValue]) => {
                        abandonedZValue = zValue.value;
                        await bothHaveEntered();
                        throw new Error('abandoned operation');
                    },
                    isDeterministic: false,
                    hasSideEffects: false,
                },
                {
                    output: 'y',
                    inputs: ['z'],
                    computor: async ([zValue]) => {
                        survivorZValue = zValue.value;
                        await bothHaveEntered();
                        return numberComputedValue(survivorZValue);
                    },
                    isDeterministic: false,
                    hasSideEffects: false,
                },
                {
                    output: 't',
                    inputs: ['z'],
                    computor: async ([zValue]) => numberComputedValue(zValue.value),
                    isDeterministic: false,
                    hasSideEffects: false,
                },
            ]);

            const abandoned = graph.pull('x');
            const survivor = graph.pull('y');
            await expect(abandoned).rejects.toThrow('abandoned operation');
            await survivor;
            await graph.pull('t');

            expect(zComputations).toBe(1);
            expect(abandonedZValue).toBe(0);
            expect(survivorZValue).toBe(0);

            const persisted = await readPersistedLookup(db);
            expect(countMappingsFor(persisted, KEY_Z)).toBe(1);
            expect(() => makeIdentifierLookup(persisted)).not.toThrow();
            const committed = await readCommittedValue(persisted, KEY_Z, db);
            expect(committed).toEqual(numberComputedValue(0));
            expect(await graph.getFreshness('z')).toBe('up-to-date');
            expect(await graph.getFreshness('x')).toBeUndefined();
            expect(await graph.getFreshness('y')).toBe('up-to-date');
            expect(await graph.getFreshness('t')).toBe('up-to-date');

            // Nothing leaked: once every operation has ended, no reservation and no
            // reverse entry for one is left behind.
            expect(db._pendingAllocations.has(KEY_Z)).toBe(false);
            expect(db._pendingAllocationsById.size).toBe(0);

            await db.close();
        } finally {
            cleanup(capabilities.tmpDir);
        }
    }, 20000);
});
