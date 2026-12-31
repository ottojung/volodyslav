const { runMigration } = require("../src/generators/incremental_graph/migration_runner");
const { compileNodeDef } = require("../src/generators/incremental_graph/compiled_node");
const {
    IDENTIFIERS_KEY,
    LAST_NODE_INDEX_KEY,
    GRAPH_SCHEME_KEY,
    nodeIdentifierToString,
    buildGraphSchemeFromNodeDefs,
    serializeGraphScheme,
    isMissingGraphSchemeError,
    isMissingIdentifierLookupError,
    isMalformedIdentifierLookupError,
    nodeIdentifierFromString,
    deserializeNodeKey,
} = require("../src/generators/incremental_graph/database");
const {
    finalizeEmission,
    makeJournalAuthor,
} = require("../src/generators/incremental_graph/journal");
const {
    appendJournalPublicationOps,
    makeInitialCommittedWriterState,
} = require("../src/generators/incremental_graph/journal_store");
const { fromISOString } = require("../src/datetime");
const {
    isUndecidedNodes,
    isDecisionConflict,
    isUnsupportedPersistedIdentifierError,
} = require("../src/generators/incremental_graph");
const { toJsonKey } = require("./test_json_key_helper");
const { getMockedRootCapabilities } = require("./spies");
const { stubLogger, stubDatetime, stubEnvironment } = require("./stubs");
const { inMemoryRanges } = require("./in_memory_ranges");
jest.mock('../src/generators/incremental_graph/database', () => ({
    ...jest.requireActual('../src/generators/incremental_graph/database'),
    checkpointMigration: jest.fn(),
}));
const { checkpointMigration: mockCheckpointMigration } = require('../src/generators/incremental_graph/database');

/** The writer name every fixture replica publishes its own occurrences as. */
const FIXTURE_FINGERPRINT = "testmigrfinprt";

/**
 * A replica addresses its graph sublevels by `NodeIdentifier`, and the identifier
 * lookup maps that identifier to the semantic `NodeKeyString` the node denotes.
 * These fixtures need both, and the two are not interchangeable, so each head gets
 * one fixture identifier and one node key and the tests name whichever they mean.
 * @type {Map<string, import('../src/generators/incremental_graph/database').NodeIdentifier>}
 */
const fixtureIdentifiersByHead = new Map();

/**
 * The fixture materialization of a node head.
 * @param {string} name
 * @returns {import('../src/generators/incremental_graph/database').NodeIdentifier}
 */
function fixtureNode(name) {
    const existing = fixtureIdentifiersByHead.get(name);
    if (existing !== undefined) {
        return existing;
    }
    const identifier = nodeIdentifierFromString(
        `${fixtureIdentifiersByHead.size + 1}-${FIXTURE_FINGERPRINT}`
    );
    fixtureIdentifiersByHead.set(name, identifier);
    return identifier;
}

/**
 * The semantic node key a fixture materialization denotes.
 * @param {import('../src/generators/incremental_graph/database').NodeIdentifier} identifier
 * @returns {string}
 */
function nodeKeyOf(identifier) {
    const identifierString = nodeIdentifierToString(identifier);
    for (const [name, candidate] of fixtureIdentifiersByHead) {
        if (nodeIdentifierToString(candidate) === identifierString) {
            return toJsonKey(name);
        }
    }
    throw new Error(`no fixture head is registered for ${identifierString}`);
}

const validationActual = jest.requireActual('../src/generators/incremental_graph/database/sync_merge_validation');
jest.mock('../src/generators/incremental_graph/database/sync_merge_validation', () => ({
    ...jest.requireActual('../src/generators/incremental_graph/database/sync_merge_validation'),
    assertValidFinalMergeState: jest.fn(),
    assertValidReplicaMaterializationState: jest.fn(),
}));
const {
    assertValidFinalMergeState,
    assertValidReplicaMaterializationState,
    FinalMergeStateError,
    ReplicaStateInvariantError,
    isReplicaStateInvariantError,
} = require("../src/generators/incremental_graph/database/sync_merge_validation");
const {
    makeIdentifierLookup,
} = require("../src/generators/incremental_graph/database");

/**
 * Get the migrated identifier for a given node materialization from the storage's
 * global IDENTIFIERS_KEY. A decision which allocates a new materialization changes
 * the identifier the node is addressed by, so an assertion about the migrated
 * graph has to ask the lookup which identifier the node now has.
 * @param {import('../src/generators/incremental_graph/database').SchemaStorage} storage
 * @param {string} nodeIdentifier
 * @returns {Promise<string>}
 */
async function getMigratedKey(storage, nodeIdentifier) {
    const entries = await storage.global.get(IDENTIFIERS_KEY);
    if (!entries) return nodeIdentifier;
    const entry = entries.find(([identifier]) => nodeIdentifierToString(identifier) === nodeIdentifier);
    return entry ? nodeIdentifierToString(entry[0]) : nodeIdentifier;
}

function makeInMemoryDb(table) {
    const store = new Map();
    return {
        async get(key) { return store.get(key); },
        async getRow(key) { return store.get(key); },
        async put(key, value) { store.set(key, value); },
        async noFlushPut(key, value) { store.set(key, value); },
        async del(key) { store.delete(key); },
        async noFlushDel(key) { store.delete(key); },
        putOp(key, value) { return { type: "put", table, key, value }; },
        delOp(key) { return { type: "del", table, key }; },
        ...inMemoryRanges(store),
        async *keys() {
            for (const key of [...store.keys()].sort()) yield key;
        },
        apply(operation) {
            if (operation.table === table) {
                if (operation.type === "put") {
                    store.set(operation.key, operation.value);
                } else if (operation.type === "del") {
                    store.delete(operation.key);
                }
            }
        },
    };
}

function makeSchemaStorage() {
    const values = makeInMemoryDb("values");
    const freshness = makeInMemoryDb("freshness");
    const global = makeInMemoryDb("global");
    const valid = makeInMemoryDb("valid");
    const timestamps = makeInMemoryDb("timestamps");
    // A replica's journal is one of its sublevels: the migration cutover builds the
    // target's journal alongside the target's graph state, so the double carries one.
    const journal = makeInMemoryDb("journal");
    return {
        values, freshness, global, valid, timestamps, journal,
        /**
         * The writer state the fixture's own publications reached, so a replica
         * double threads its own Journal the way a replica does.
         * @type {import('../src/generators/incremental_graph/journal/emission').CommittedWriterState | undefined}
         */
        fixtureWriterState: undefined,
        async batch(operations) {
            for (const op of operations) {
                values.apply(op);
                freshness.apply(op);
                global.apply(op);
                valid.apply(op);
                timestamps.apply(op);
                journal.apply(op);
            }
        },
    };
}

/**
 * Seed a node into storage with value, freshness, and timestamps.
 *
 * The occurrence a replica's graph is a projection of is published alongside the
 * graph state, because the migration cutover verifies that the target replica's two
 * representations agree, and a replica which wrote a value without the record
 * explaining it cannot.
 *
 * @param {import('../src/generators/incremental_graph/database').SchemaStorage} storage
 * @param {import('../src/generators/incremental_graph/database').NodeIdentifier} nodeIdentifier
 */
async function seedNode(storage, nodeIdentifier) {
    const key = nodeIdentifier;
    await storage.values.put(key, { type: "all_events", events: [] });
    await storage.freshness.put(key, "up-to-date");
    const timestamps = { createdAt: "2024-01-01T00:00:00.000Z", modifiedAt: "2024-01-01T00:00:00.000Z" };
    await storage.timestamps.put(key, timestamps);
    await publishFixtureOccurrence(storage, nodeIdentifier, timestamps, { type: "all_events", events: [] });
}

/**
 * The local writer every fixture replica publishes as.
 * @returns {import('../src/generators/incremental_graph/journal/types').JournalAuthor}
 */
function fixtureLocalWriter() {
    const localWriter = makeJournalAuthor(FIXTURE_FINGERPRINT);
    if (localWriter instanceof Error) {
        throw new Error("the fixture fingerprint is not a valid writer name: " + localWriter.message);
    }
    return localWriter;
}

/**
 * Publish the ordinary occurrence a seeded node's graph state is a projection of.
 *
 * The occurrence is published without a certificate. These fixtures exercise which
 * validity edges the migration constructs, and a target validity edge is M2's
 * record to author, so seeding one here would assert a repair the migration has
 * not made.
 *
 * @param {import('../src/generators/incremental_graph/database').SchemaStorage & {fixtureWriterState?: import('../src/generators/incremental_graph/journal/emission').CommittedWriterState}} storage
 * @param {import('../src/generators/incremental_graph/database').NodeIdentifier} nodeIdentifier
 * @param {{createdAt: string, modifiedAt: string}} timestamps
 * @param {object} payload - The computed value the occurrence carries.
 * @returns {Promise<void>}
 */
async function publishFixtureOccurrence(storage, nodeIdentifier, timestamps, payload) {
    const initial = makeInitialCommittedWriterState(fixtureLocalWriter());
    if (initial instanceof Error) {
        throw new Error("the fixture writer state is malformed: " + initial.message);
    }
    const state = storage.fixtureWriterState === undefined ? initial : storage.fixtureWriterState;
    const publication = finalizeEmission({
        state,
        intents: [{
            kind: "materialize",
            node: deserializeNodeKey(nodeKeyOf(nodeIdentifier)),
            nodeIdentifier,
            payload,
            createdAt: timestamps.createdAt,
            modifiedAt: timestamps.modifiedAt,
            inputs: [],
        }],
        publicationInstant: fromISOString(timestamps.modifiedAt).toMillis(),
        allocatorWatermark: 1,
    });
    if (publication instanceof Error) {
        throw new Error("the fixture occurrence was rejected: " + publication.message);
    }
    /** @type {Array<import('../src/generators/incremental_graph/database/root_database').DatabaseBatchOperation>} */
    const operations = [];
    const rejected = await appendJournalPublicationOps(storage.journal, operations, publication);
    if (rejected !== undefined) {
        throw new Error("the fixture occurrence could not be appended: " + rejected.message);
    }
    await storage.batch(operations);
    storage.fixtureWriterState = publication.writerState;
}

/**
 * Seed identifiers and last_node_index for a replica.
 * @param {import('../src/generators/incremental_graph/database').SchemaStorage} storage
 * @param {Array<[string, string]>} identifiers - array of [identifier, key] pairs
 * @param {number} [lastNodeIndex=0]
 */
async function seedIdentifiers(storage, identifiers, lastNodeIndex = 0) {
    await storage.global.put(IDENTIFIERS_KEY, identifiers);
    await storage.global.put(LAST_NODE_INDEX_KEY, lastNodeIndex);
}

/**
 * Build a standard in-memory rootDatabase mock.
 * @param {object} opts
 * @param {string|undefined} opts.prevVersion - what getGlobalVersion returns
 * @param {string} opts.currentVersion - version field on rootDatabase
 * @param {object} opts.xStorage - the x-namespace SchemaStorage
 * @param {object} opts.yStorage - the y-namespace SchemaStorage
 * @returns {{ rootDatabase: any, setCurrentReplicaPointerCalled: boolean }}
 */
function makeRootDatabaseMock({ prevVersion, currentVersion, xStorage, yStorage }) {
    let setCurrentReplicaPointerCalled = false;
    let setCurrentReplicaPointerCalledWith = undefined;
    let clearReplicaStorageCalledWith = undefined;
    let setGlobalVersionCalledWith = undefined;

    const rootDatabase = {
        version: currentVersion,
        async getGlobalVersion() { return prevVersion; },
        getSchemaStorage() { return xStorage; },
        currentReplicaName() { return 'x'; },
        otherReplicaName() { return 'y'; },
        schemaStorageForReplica(name) {
            if (name === 'x') {
                return xStorage;
            }
            if (name === 'y') {
                return yStorage;
            }
            throw new Error(`Unexpected replica name: ${name}`);
        },
        async clearReplicaStorage(name) { clearReplicaStorageCalledWith = name; },
        async setCurrentReplicaPointer(name) {
            setCurrentReplicaPointerCalled = true;
            setCurrentReplicaPointerCalledWith = name;
        },
        async setGlobalVersion(v) {
            setGlobalVersionCalledWith = v;
        },
        async _rawSync() {},
        getFingerprint() { return 'testmigrfinprt'; },
        getVersion() { return this.version; },
        getLastNodeIndex() { return this._computed.lastNodeIndex; },
        advanceLastNodeIndex(value) { this._computed.lastNodeIndex = Math.max(this._computed.lastNodeIndex, value); },
        _computed: { lastNodeIndex: 0 },
    };

    return {
        rootDatabase,
        get setCurrentReplicaPointerCalled() { return setCurrentReplicaPointerCalled; },
        get setCurrentReplicaPointerCalledWith() { return setCurrentReplicaPointerCalledWith; },
        get clearReplicaStorageCalledWith() { return clearReplicaStorageCalledWith; },
        get setGlobalVersionCalledWith() { return setGlobalVersionCalledWith; },
    };
}


/**
 * Creates test capabilities.
 * @returns {Promise<object>}
 */
async function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    mockCheckpointMigration.mockReset();
    mockCheckpointMigration.mockImplementation(async (_caps, _db, _pre, _post, callback) => await callback());
    capabilities.checkpointMigration = mockCheckpointMigration;
    return capabilities;
}

/**
 * Seed a graph_scheme from nodeDefs. Does NOT write identifiers or
 * last_node_index.
 * @param {import('../src/generators/incremental_graph/database').SchemaStorage} storage
 * @param {Array<import('../src/generators/incremental_graph/types').NodeDef>} nodeDefs
 */
async function seedGraphSchemeOnly(storage, nodeDefs) {
    const compiledNodes = nodeDefs.map(compileNodeDef);
    const scheme = serializeGraphScheme(buildGraphSchemeFromNodeDefs(compiledNodes));
    await storage.global.put(GRAPH_SCHEME_KEY, JSON.stringify(scheme));
}

/**
 * Seed a graph_scheme, identifiers, and last_node_index from nodeDefs.
 * @param {import('../src/generators/incremental_graph/database').SchemaStorage} storage
 * @param {Array<import('../src/generators/incremental_graph/types').NodeDef>} nodeDefs
 */
async function seedGraphScheme(storage, nodeDefs) {
    await seedGraphSchemeOnly(storage, nodeDefs);
    const identifiers = nodeDefs.map(def => [fixtureNode(def.output), toJsonKey(def.output)]);
    await seedIdentifiers(storage, identifiers);
}

/**
 * Seed the standard zero-arity A graph scheme used by single-node tests.
 * @param {import('../src/generators/incremental_graph/database').SchemaStorage} storage
 */
async function seedSingleAGraphScheme(storage) {
    await seedGraphScheme(storage, [{
        output: "A",
        inputs: [],
        computor: async () => ({ type: "all_events", events: [] }),
        isDeterministic: true,
        hasSideEffects: false,
    }]);
}

/**
 * Builds a minimal but representative migration scenario.
 * The xStorage has one node ("A") that the migration callback can act upon.
 */
async function makeSimpleMigrationSetup({ prevVersion = "1.0.0", currentVersion = "2.0.0" } = {}) {
    const xStorage = makeSchemaStorage();
    const yStorage = makeSchemaStorage();
    const nodeKey = fixtureNode("A");
    const nodeDefs = [{
        output: "A",
        inputs: [],
        computor: async () => ({ type: "all_events", events: [] }),
        isDeterministic: true,
        hasSideEffects: false,
    }];
    await seedNode(xStorage, nodeKey);

    await seedGraphScheme(xStorage, nodeDefs);
    const { rootDatabase } = makeRootDatabaseMock({
        prevVersion,
        currentVersion,
        xStorage,
        yStorage,
    });
    return { rootDatabase, nodeDefs, nodeKey, xStorage, yStorage };
}

beforeEach(() => {
    assertValidFinalMergeState.mockImplementation(
        (storage, lookup) => validationActual.assertValidFinalMergeState(storage, lookup)
    );
    assertValidReplicaMaterializationState.mockImplementation(
        (storage, lookup, context) => validationActual.assertValidReplicaMaterializationState(storage, lookup, context)
    );
});

describe("runMigration", () => {

    test("versioned source without graph_scheme fails before activating target", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        const value = { type: "all_events", events: [] };

        await xStorage.values.put(nodeKey, value);
        await xStorage.freshness.put(nodeKey, "up-to-date");
        await xStorage.global.put("version", "1.0.0");
        await xStorage.global.put(IDENTIFIERS_KEY, [[nodeKey, nodeKeyOf(nodeKey)]]);

        const mock = makeRootDatabaseMock({
            prevVersion: "1.0.0",
            currentVersion: "2.0.0",
            xStorage,
            yStorage,
        });
        const nodeDefs = [{
            output: "A",
            inputs: [],
            computor: async () => value,
            isDeterministic: true,
            hasSideEffects: false,
        }];

        let caught;
        try {
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeDefined();
        expect(String(caught && caught.message)).toContain("global/graph_scheme");
        expect(isMissingGraphSchemeError(caught)).toBe(true);
        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
        expect(mock.setCurrentReplicaPointerCalledWith).toBeUndefined();
        expect(await yStorage.global.get("version")).toBeUndefined();
    });

    test("cyclic schema is rejected before migration writes target state", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();
        const aKey = fixtureNode("A");
        const bKey = fixtureNode("B");

        await xStorage.values.put(aKey, { type: "all_events", events: [] });
        await xStorage.values.put(bKey, { type: "all_events", events: [] });
        await xStorage.freshness.put(aKey, "up-to-date");
        await xStorage.freshness.put(bKey, "up-to-date");
        await xStorage.global.put("version", "1.0.0");
        await xStorage.global.put(IDENTIFIERS_KEY, [[aKey, nodeKeyOf(aKey)], [bKey, nodeKeyOf(bKey)]]);

        // seed a valid old graph scheme for the source replica
        const validDefs = [
            { output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: false, hasSideEffects: false },
            { output: "B", inputs: ["A"], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: false, hasSideEffects: false },
        ];
        await seedGraphScheme(xStorage, validDefs);

        // The new schema has a cycle (A -> B -> A)
        const cyclicDefs = [
            { output: "A", inputs: ["B(x)"], computor: async () => ({ value: "a" }), isDeterministic: false, hasSideEffects: false },
            { output: "B", inputs: ["A(x)"], computor: async () => ({ value: "b" }), isDeterministic: false, hasSideEffects: false },
        ];

        const mock = makeRootDatabaseMock({
            prevVersion: "1.0.0",
            currentVersion: "2.0.0",
            xStorage,
            yStorage,
        });

        let caught;
        try {
            await runMigration(capabilities, mock.rootDatabase, cyclicDefs, async (_storage) => {
                throw new Error("migration callback should not be called");
            });
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeDefined();
        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
        expect(await yStorage.global.get("version")).toBeUndefined();
        expect(await yStorage.values.get(aKey)).toBeUndefined();
    });

    // ── Migration source metadata rejection tests ─────────────────────

    test("rejects source with missing IDENTIFIERS_KEY", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");

        await seedNode(xStorage, nodeKey);

        await xStorage.global.put("version", "1.0.0");
        await xStorage.global.put(GRAPH_SCHEME_KEY, JSON.stringify(serializeGraphScheme(buildGraphSchemeFromNodeDefs([compileNodeDef({ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false })]))));
        // Intentionally do NOT set IDENTIFIERS_KEY

        const mock = makeRootDatabaseMock({ prevVersion: "1.0.0", currentVersion: "2.0.0", xStorage, yStorage });
        const nodeDefs = [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }];


        let caught;
        try {
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async () => { throw new Error("callback should not execute"); });
        } catch (e) { caught = e; }

        expect(caught).toBeDefined();
        expect(isMissingIdentifierLookupError(caught)).toBe(true);
        expect(String(caught.message)).toMatch(/identifiers_keys_map/i);
        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
    });

    test("rejects source with malformed IDENTIFIERS_KEY", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");

        await seedNode(xStorage, nodeKey);

        await xStorage.global.put("version", "1.0.0");
        await xStorage.global.put(IDENTIFIERS_KEY, "not-an-array");

        const mock = makeRootDatabaseMock({ prevVersion: "1.0.0", currentVersion: "2.0.0", xStorage, yStorage });
        const nodeDefs = [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }];
        await seedGraphSchemeOnly(xStorage, nodeDefs);

        let caught;
        try {
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async () => { throw new Error("callback should not execute"); });
        } catch (e) { caught = e; }

        expect(caught).toBeDefined();
        expect(isMalformedIdentifierLookupError(caught)).toBe(true);
        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
    });

    test("rejects source whose persisted identifier is outside the supported domain, before writing a target", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();

        // The shape a pre-identifier-fingerprint source replica persisted: a
        // bare nine-letter text with no base36 index and no separator.
        const legacyIdentifier = "gafdmopql";
        fixtureNode("A");
        await xStorage.global.put("version", "1.0.0");
        await seedIdentifiers(
            xStorage,
            [[nodeIdentifierFromString(legacyIdentifier), toJsonKey("A")]],
            0
        );

        const mock = makeRootDatabaseMock({ prevVersion: "1.0.0", currentVersion: "2.0.0", xStorage, yStorage });
        const nodeDefs = [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }];
        await seedGraphSchemeOnly(xStorage, nodeDefs);

        let caught;
        try {
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async () => { throw new Error("callback should not execute"); });
        } catch (e) { caught = e; }

        expect(isUnsupportedPersistedIdentifierError(caught)).toBe(true);
        expect(caught.identifier).toBe(legacyIdentifier);
        expect(String(caught.message)).toMatch(/outside the supported NodeIdentifier domain/);
        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
        // The defect this boundary closes: the target would otherwise persist the
        // identifier it transported, leaving a replica whose materialized nodes no
        // Journal record can name.
        expect(await yStorage.global.get(IDENTIFIERS_KEY)).toBeUndefined();
    });

    test("rejects source with missing LAST_NODE_INDEX_KEY", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();

        // Empty lookup to avoid ReplicaStateInvariantError from
        // assertValidReplicaMaterializationState (no timestamps needed).
        await xStorage.global.put("version", "1.0.0");
        await xStorage.global.put(IDENTIFIERS_KEY, []);
        // Intentionally do NOT set LAST_NODE_INDEX_KEY

        const mock = makeRootDatabaseMock({ prevVersion: "1.0.0", currentVersion: "2.0.0", xStorage, yStorage });
        const nodeDefs = [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }];
        await seedGraphSchemeOnly(xStorage, nodeDefs);

        let caught;
        try {
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async () => { throw new Error("callback should not execute"); });
        } catch (e) { caught = e; }

        expect(caught).toBeDefined();
        expect(isMissingIdentifierLookupError(caught)).toBe(true);
        expect(String(caught.message)).toMatch(/identifiers_keys_map/i);
        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
    });

    test("rejects source with negative LAST_NODE_INDEX_KEY", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();

        await xStorage.global.put("version", "1.0.0");
        await xStorage.global.put(IDENTIFIERS_KEY, []);
        await xStorage.global.put(LAST_NODE_INDEX_KEY, -1);

        const mock = makeRootDatabaseMock({ prevVersion: "1.0.0", currentVersion: "2.0.0", xStorage, yStorage });
        const nodeDefs = [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }];
        await seedGraphSchemeOnly(xStorage, nodeDefs);

        let caught;
        try {
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async () => { throw new Error("callback should not execute"); });
        } catch (e) { caught = e; }

        expect(caught).toBeDefined();
        expect(isMissingIdentifierLookupError(caught)).toBe(true);
        expect(String(caught.message)).toContain("last_node_index");
        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
    });

    test("rejects source with non-integer LAST_NODE_INDEX_KEY", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();

        await xStorage.global.put("version", "1.0.0");
        await xStorage.global.put(IDENTIFIERS_KEY, []);
        await xStorage.global.put(LAST_NODE_INDEX_KEY, 3.14);

        const mock = makeRootDatabaseMock({ prevVersion: "1.0.0", currentVersion: "2.0.0", xStorage, yStorage });
        const nodeDefs = [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }];
        await seedGraphSchemeOnly(xStorage, nodeDefs);

        let caught;
        try {
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async () => { throw new Error("callback should not execute"); });
        } catch (e) { caught = e; }

        expect(caught).toBeDefined();
        expect(isMissingIdentifierLookupError(caught)).toBe(true);
        expect(String(caught.message)).toContain("last_node_index");
        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
    });

    test("rejects source with string LAST_NODE_INDEX_KEY", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();

        await xStorage.global.put("version", "1.0.0");
        await xStorage.global.put(IDENTIFIERS_KEY, []);
        await xStorage.global.put(LAST_NODE_INDEX_KEY, "0");

        const mock = makeRootDatabaseMock({ prevVersion: "1.0.0", currentVersion: "2.0.0", xStorage, yStorage });
        const nodeDefs = [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }];
        await seedGraphSchemeOnly(xStorage, nodeDefs);

        let caught;
        try {
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async () => { throw new Error("callback should not execute"); });
        } catch (e) { caught = e; }

        expect(caught).toBeDefined();
        expect(isMissingIdentifierLookupError(caught)).toBe(true);
        expect(String(caught.message)).toContain("last_node_index");
        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
    });

    test("empty but initialized source replica succeeds", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();

        // Fully initialized replica with no graph records:
        await xStorage.global.put("version", "1.0.0");
        await xStorage.global.put(IDENTIFIERS_KEY, []);
        await xStorage.global.put(LAST_NODE_INDEX_KEY, 0);
        await xStorage.global.put("fingerprint", "testfingerprnt");
        await xStorage.global.put(GRAPH_SCHEME_KEY, JSON.stringify({ format: 1, nodes: [{ head: "A", arity: 0, inputTemplates: [] }] }));

        const mock = makeRootDatabaseMock({ prevVersion: "1.0.0", currentVersion: "2.0.0", xStorage, yStorage });
        const nodeDefs = [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }];
        await seedGraphSchemeOnly(xStorage, nodeDefs);

        let migrationRan = false;
        await expect(runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
            migrationRan = true;
            // Can create a new node since the source is empty
            await storage.create(toJsonKey("A"), () => Promise.resolve({ type: "all_events", events: [] }), "up-to-date");
        })).resolves.toBe(mock.rootDatabase);

        expect(migrationRan).toBe(true);
        // Target should have the new node
        const targetEntries = await yStorage.global.get(IDENTIFIERS_KEY);
        expect(targetEntries).toBeDefined();
        expect(targetEntries.length).toBe(1);
    });

    test("invalidate preserves graph records from previous storage", async () => {
        const capabilities = await getTestCapabilities();
        const previousStorage = makeSchemaStorage();
        const currentStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");

        await seedNode(previousStorage, nodeKey);


        const yStorage = currentStorage;
        const { rootDatabase } = makeRootDatabaseMock({
            prevVersion: "previous",
            currentVersion: "current",
            xStorage: previousStorage,
            yStorage,
        });

        const nodeDefs = [{
            output: "A",
            inputs: [],
            computor: async () => ({ type: "all_events", events: [] }),
            isDeterministic: true,
            hasSideEffects: false,
        }];

        await seedGraphScheme(previousStorage, nodeDefs);
        await runMigration(capabilities, rootDatabase, nodeDefs, async (storage) => {
            await storage.invalidate(nodeKey);
        });

        const migratedKey = await getMigratedKey(currentStorage, nodeKey);
        await expect(currentStorage.freshness.get(migratedKey)).resolves.toBe("potentially-outdated");
    });

    describe("fresh database (getGlobalVersion returns undefined)", () => {
        test("skips migration and does not switch to replica", async () => {
            const capabilities = await getTestCapabilities();
            const previousStorage = makeSchemaStorage();
            const currentStorage = makeSchemaStorage();
            const yStorage = currentStorage;
            const mock = makeRootDatabaseMock({
                prevVersion: undefined,
                currentVersion: "1.0.0",
                xStorage: previousStorage,
                yStorage,
            });

            await runMigration(capabilities, mock.rootDatabase, [], async (_storage) => {
                throw new Error("callback must not be called for a fresh database");
            });

            expect(mock.setCurrentReplicaPointerCalled).toBe(false);
        });

        test("fresh init is now owned by prepareIncrementalGraphStorage, not runMigration", async () => {
              const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: undefined,
                currentVersion: "1.0.0",
                xStorage,
                yStorage,
            });

            await runMigration(capabilities, mock.rootDatabase, [], async () => {});

            // runMigration no longer writes version for fresh databases.
            // Fresh initialization is handled by prepareIncrementalGraphStorage.
            const storedVersion = await xStorage.global.get("version");
            expect(storedVersion).toBeUndefined();
        });

        test("does not call checkpointMigration", async () => {
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: undefined,
                currentVersion: "1.0.0",
                xStorage,
                yStorage,
            });

            await runMigration(capabilities, mock.rootDatabase, [], async () => {});

            expect(capabilities.checkpointMigration).not.toHaveBeenCalled();
        });

        test("fresh graph_scheme init is owned by prepareIncrementalGraphStorage", async () => {
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: undefined,
                currentVersion: "1.0.0",
                xStorage,
                yStorage,
            });

            const nodeDefs = [{
                output: "A",
                inputs: [],
                computor: async () => ({ type: "all_events", events: [] }),
                isDeterministic: true,
                hasSideEffects: false,
            }];

            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async () => {});

            // runMigration no longer writes graph_scheme for fresh databases.
            const storedScheme = await xStorage.global.get(GRAPH_SCHEME_KEY);
            expect(storedScheme).toBeUndefined();
        });
    });

    describe("no migration needed (version already matches)", () => {
        test("skips migration and does not switch to replica", async () => {
          const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "1.0.0",
                xStorage,
                yStorage,
            });

            await runMigration(capabilities, mock.rootDatabase, [], async (_storage) => {
                throw new Error("callback must not be called when version matches");
            });

            expect(mock.setCurrentReplicaPointerCalled).toBe(false);
        });

        test("does not call checkpointMigration", async () => {
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "1.0.0",
                xStorage,
                yStorage,
            });

            await runMigration(capabilities, mock.rootDatabase, [], async () => {});

            expect(capabilities.checkpointMigration).not.toHaveBeenCalled();
        });
    });

    describe("successful migration", () => {
        test("y namespace is populated with migrated data after successful migration", async () => {
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const nodeKey = fixtureNode("A");
            await seedNode(xStorage, nodeKey);
            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
                xStorage,
                yStorage,
            });

            const nodeDefs = [{
                output: "A",
                inputs: [],
                computor: async () => ({ type: "all_events", events: [] }),
                isDeterministic: true,
                hasSideEffects: false,
            }];

            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });

            // y namespace is populated with the migrated node's stored data.
            const migratedKey = await getMigratedKey(yStorage, nodeKey);
            const migratedValue = await yStorage.values.get(migratedKey);
            expect(migratedValue).toBeDefined();
        });

        test("migration does not transfer valid flags from old graph state", async () => {
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const nodeKey = fixtureNode("A");
            const depKey = fixtureNode("B");

            // Set up xStorage with a node that has valid flags
            await seedNode(xStorage, nodeKey);
            expect(depKey).toBeDefined();

            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
                xStorage,
                yStorage,
            });

            const nodeDefs = [{
                output: "A",
                inputs: [],
                computor: async () => ({ type: "all_events", events: [] }),
                isDeterministic: true,
                hasSideEffects: false,
            }];

            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });

            // After migration, yStorage must have no valid records.
            // Valid flags are mandatory for every up-to-date input edge;
            // zero-input nodes never have incoming validity.
            const validKeys = [];
            for await (const key of yStorage.valid.keys()) {
                validKeys.push(key);
            }
            expect(validKeys).toEqual([]);
        });

        test("kept node with potentially-outdated freshness does not gain valid flags after migration", async () => {
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const depKey = fixtureNode("A");
            const staleDepKey = fixtureNode("X");
            const keptKey = fixtureNode("B");

            // Set up a graph in xStorage: A (up-to-date, inputs=[]) and X (up-to-date).
            // B depends on both A and X, but B is stale (potentially-outdated).
            // B's inputs are [A, X], but valid is missing for both A and X.
            await seedNode(xStorage, depKey);
            await seedNode(xStorage, staleDepKey);
            await seedNode(xStorage, keptKey);
            await xStorage.freshness.put(keptKey, "potentially-outdated");

            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
                xStorage,
                yStorage,
            });

            const nodeDefs = [
                { output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
                { output: "X", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
                { output: "B", inputs: ["A", "X"], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
            ];
            // valid is intentionally empty, so auto-generation cannot infer B's dependencies.
            await seedGraphScheme(xStorage, nodeDefs);

            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(depKey);
                await storage.keep(staleDepKey);
                await storage.keep(keptKey);
            });

            const keptMigratedKey = await getMigratedKey(yStorage, keptKey);
            const depMigratedKey = await getMigratedKey(yStorage, depKey);
            const staleDepMigratedKey = await getMigratedKey(yStorage, staleDepKey);

            // A and X are up-to-date keeps with zero inputs → no valid entries for them
            const validADeps = await yStorage.valid.get(depMigratedKey);
            const validXDeps = await yStorage.valid.get(staleDepMigratedKey);
            expect(validADeps).toBeUndefined();
            expect(validXDeps).toBeUndefined();

            // B's freshness remains potentially-outdated (B was not up-to-date before migration)
            const bFreshness = await yStorage.freshness.get(keptMigratedKey);
            expect(bFreshness).toBe("potentially-outdated");

            // B was not up-to-date before migration, so no valid flags were built
            // representing B as a dependent of A or X.
            // The valid sublevel must be empty — B did not gain synthetic validity.
            const allValidKeys = [];
            for await (const key of yStorage.valid.keys()) {
                allValidKeys.push(key);
            }
            expect(allValidKeys).toEqual([]);
        });

        test("stale kept node preserves its unaffected incoming proof", async () => {
            // A → B
            // B is potentially-outdated, valid[A] contains B
            // migration keeps A and B
            // after migration valid[A] still contains B: §11 says a stale kept
            // occurrence does not lose otherwise-valid proof merely because it is
            // stale. Only the freshness flag records the staleness; the target
            // input occurrence A is unchanged, so the carried proof edge survives.
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const aKey = fixtureNode("A");
            const bKey = fixtureNode("B");

            await seedNode(xStorage, aKey);
            await seedNode(xStorage, bKey);
            await xStorage.freshness.put(bKey, "potentially-outdated");
            await xStorage.valid.put(aKey, [bKey]);

            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
                xStorage,
                yStorage,
            });

            const nodeDefs = [
                { output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
                { output: "B", inputs: ["A"], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
            ];

            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(aKey);
                await storage.keep(bKey);
            });

            const aMigratedKey = await getMigratedKey(yStorage, aKey);
            const bMigratedKey = await getMigratedKey(yStorage, bKey);

            const validA = await yStorage.valid.get(aMigratedKey) ?? [];
            const bIdStr = String(bMigratedKey);
            expect(validA.some(id => String(id) === bIdStr)).toBe(true);
            expect(await yStorage.freshness.get(bMigratedKey)).toBe("potentially-outdated");
        });

        test("does not invent valid flags for stale kept nodes when valid was absent before migration", async () => {
            // A → B
            // B is potentially-outdated, valid[A] does NOT contain B
            // migration keeps A and B
            // after migration valid[A] still does not contain B
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const aKey = fixtureNode("A");
            const bKey = fixtureNode("B");

            await seedNode(xStorage, aKey);
            await seedNode(xStorage, bKey);
            await xStorage.freshness.put(bKey, "potentially-outdated");
            // valid[A] intentionally missing for B

            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
                xStorage,
                yStorage,
            });

            const nodeDefs = [
                { output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
                { output: "B", inputs: ["A"], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
            ];
            // valid is intentionally empty, so auto-generation cannot infer B's dependency.
            await seedGraphScheme(xStorage, nodeDefs);

            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(aKey);
                await storage.keep(bKey);
            });

            const aMigratedKey = await getMigratedKey(yStorage, aKey);
            const bMigratedKey = await getMigratedKey(yStorage, bKey);

            const validA = await yStorage.valid.get(aMigratedKey) ?? [];
            const bIdStr = String(bMigratedKey);
            expect(validA.some(id => String(id) === bIdStr)).toBe(false);
        });

        test("stale kept node with multiple inputs preserves its incoming proofs", async () => {
            // D ─┐
            //    ├→ N  (N is stale, kept)
            // E ─┘
            // Both D→N and E→N were valid before migration.
            // N is stale and kept: §11 keeps both unaffected incoming proofs and
            // records the staleness only in N's freshness flag.
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const dKey = fixtureNode("D");
            const eKey = fixtureNode("E");
            const nKey = fixtureNode("N");

            await seedNode(xStorage, dKey);
            await seedNode(xStorage, eKey);
            await seedNode(xStorage, nKey);
            await xStorage.freshness.put(nKey, "potentially-outdated");
            await xStorage.valid.put(dKey, [nKey]);
            await xStorage.valid.put(eKey, [nKey]);

            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
                xStorage,
                yStorage,
            });

            const nodeDefs = [
                { output: "D", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
                { output: "E", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
                { output: "N", inputs: ["D", "E"], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
            ];

            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(dKey);
                await storage.keep(eKey);
                await storage.keep(nKey);
            });

            const dMigrated = await getMigratedKey(yStorage, dKey);
            const eMigrated = await getMigratedKey(yStorage, eKey);
            const nMigrated = await getMigratedKey(yStorage, nKey);

            const validD = await yStorage.valid.get(dMigrated) ?? [];
            const validE = await yStorage.valid.get(eMigrated) ?? [];
            expect(validD.some(id => String(id) === String(nMigrated))).toBe(true);
            expect(validE.some(id => String(id) === String(nMigrated))).toBe(true);
            expect(await yStorage.freshness.get(nMigrated)).toBe("potentially-outdated");
        });

        test("writes version to y/global/version before calling setCurrentReplicaPointer", async () => {
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const nodeKey = fixtureNode("A");
            await seedNode(xStorage, nodeKey);
            const callOrder = [];
            let setCurrentReplicaPointerCalled = false;
            const yStorage = makeSchemaStorage();

            // Intercept yStorage.global.noFlushPut to record when version is written.
            const originalNoFlushPut = yStorage.global.noFlushPut.bind(yStorage.global);
            yStorage.global.noFlushPut = async (key, value) => {
                callOrder.push({ action: "globalRawPut", key: String(key), value });
                return originalNoFlushPut(key, value);
            };

            const rootDatabase = {
                version: "2.0.0",
                async getGlobalVersion() { return "1.0.0"; },
                getSchemaStorage() { return xStorage; },
                currentReplicaName() { return 'x'; },
                otherReplicaName() { return 'y'; },
                schemaStorageForReplica(name) { return name === 'x' ? xStorage : yStorage; },
                async clearReplicaStorage(_name) {},
                async setCurrentReplicaPointer(name) {
                    callOrder.push({ action: "setCurrentReplicaPointer", name });
                    setCurrentReplicaPointerCalled = true;
                },
                async setGlobalVersion(_v) {},
                async _rawSync() {},
                getFingerprint() { return 'testmigrfinprt'; },
                getVersion() { return this.version; },
                getLastNodeIndex() { return this._computed.lastNodeIndex; },
                advanceLastNodeIndex(value) { this._computed.lastNodeIndex = Math.max(this._computed.lastNodeIndex, value); },
                _computed: { lastNodeIndex: 0 },
            };

            const nodeDefs = [{
                output: "A",
                inputs: [],
                computor: async () => ({ type: "all_events", events: [] }),
                isDeterministic: true,
                hasSideEffects: false,
            }];

            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });

            expect(setCurrentReplicaPointerCalled).toBe(true);
            // Version must be written to y before setCurrentReplicaPointer is called.
            const versionWriteIdx = callOrder.findIndex(
                (e) => e.action === "globalRawPut" && e.key === "version" && e.value === "2.0.0"
            );
            const switchIdx = callOrder.findIndex((e) => e.action === "setCurrentReplicaPointer");
            expect(versionWriteIdx).toBeGreaterThanOrEqual(0);
            expect(switchIdx).toBeGreaterThan(versionWriteIdx);
            // Also verify the value is readable from yStorage after migration.
            await expect(yStorage.global.get("version")).resolves.toBe("2.0.0");
        });

        test("calls setCurrentReplicaPointer with 'y' on successful migration", async () => {
            const capabilities = await getTestCapabilities();
            const previousStorage = makeSchemaStorage();
            const nodeKey = fixtureNode("A");
            await seedNode(previousStorage, nodeKey);


            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
                xStorage: previousStorage,
                yStorage,
            });

            const nodeDefs = [{
                output: "A",
                inputs: [],
                computor: async () => ({ type: "all_events", events: [] }),
                isDeterministic: true,
                hasSideEffects: false,
            }];

            await seedGraphScheme(previousStorage, nodeDefs);
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });

            expect(mock.setCurrentReplicaPointerCalled).toBe(true);
        });

        test("calls checkpointMigration once for the whole migration", async () => {
            const capabilities = await getTestCapabilities();
            const { rootDatabase, nodeDefs, nodeKey, xStorage } = await makeSimpleMigrationSetup();
            await xStorage.values.put(nodeKey, { type: "all_events", events: [] });

            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });

            expect(capabilities.checkpointMigration).toHaveBeenCalledTimes(1);
        });

        test("pre-migration checkpoint message contains both the old and new version", async () => {
            const capabilities = await getTestCapabilities();
            const { rootDatabase, nodeDefs, nodeKey, xStorage } = await makeSimpleMigrationSetup({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
            });
            await xStorage.values.put(nodeKey, { type: "all_events", events: [] });

            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });

            const preMessage = capabilities.checkpointMigration.mock.calls[0][2];
            expect(preMessage).toContain("pre-migration:");
            expect(preMessage).toContain("1.0.0");
            expect(preMessage).toContain("2.0.0");
        });

        test("post-migration checkpoint message contains the new version", async () => {
            const capabilities = await getTestCapabilities();
            const { rootDatabase, nodeDefs, nodeKey, xStorage } = await makeSimpleMigrationSetup({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
            });
            await xStorage.values.put(nodeKey, { type: "all_events", events: [] });

            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });

            const postMessage = capabilities.checkpointMigration.mock.calls[0][3];
            expect(postMessage).toContain("post-migration:");
            expect(postMessage).toContain("2.0.0");
        });

        test("pre-migration commit happens before setCurrentReplicaPointer inside the checkpointMigration", async () => {
            const capabilities = await getTestCapabilities();
            const callOrder = [];
            capabilities.checkpointMigration.mockImplementation(async (_caps, _db, preMessage, postMessage, callback) => {
                callOrder.push(`checkpoint:${preMessage}`);
                await callback();
                callOrder.push(`checkpoint:${postMessage}`);
            });

            const xStorage = makeSchemaStorage();
            const nodeKey = fixtureNode("A");
            await seedNode(xStorage, nodeKey);
            const yStorage = makeSchemaStorage();
            const rootDatabase = {
                version: "2.0.0",
                async getGlobalVersion() { return "1.0.0"; },
                getSchemaStorage() { return xStorage; },
                currentReplicaName() { return 'x'; },
                otherReplicaName() { return 'y'; },
                schemaStorageForReplica(name) { return name === 'x' ? xStorage : yStorage; },
                async clearReplicaStorage(_name) {},
                async setCurrentReplicaPointer(name) { callOrder.push(`setCurrentReplicaPointer:${name}`); },
                async setGlobalVersion(_v) {},
                async _rawSync() {},
                getFingerprint() { return 'testmigrfinprt'; },
                getVersion() { return this.version; },
                getLastNodeIndex() { return this._computed.lastNodeIndex; },
                advanceLastNodeIndex(value) { this._computed.lastNodeIndex = Math.max(this._computed.lastNodeIndex, value); },
                _computed: { lastNodeIndex: 0 },
            };
            const nodeDefs = [{
                output: "A",
                inputs: [],
                computor: async () => ({ type: "all_events", events: [] }),
                isDeterministic: true,
                hasSideEffects: false,
            }];

            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });

            const preIdx = callOrder.findIndex((e) => typeof e === "string" && e.startsWith("checkpoint:pre-migration"));
            const switchIdx = callOrder.findIndex((e) => typeof e === "string" && e.startsWith("setCurrentReplicaPointer:"));
            expect(preIdx).toBeGreaterThanOrEqual(0);
            expect(switchIdx).toBeGreaterThan(preIdx);
        });

        test("post-migration commit happens after setCurrentReplicaPointer inside the checkpointMigration", async () => {
            const capabilities = await getTestCapabilities();
            const callOrder = [];
            capabilities.checkpointMigration.mockImplementation(async (_caps, _db, preMessage, postMessage, callback) => {
                callOrder.push(`checkpoint:${preMessage}`);
                await callback();
                callOrder.push(`checkpoint:${postMessage}`);
            });

            const xStorage = makeSchemaStorage();
            const nodeKey = fixtureNode("A");
            await seedNode(xStorage, nodeKey);
            const yStorage = makeSchemaStorage();
            const rootDatabase = {
                version: "2.0.0",
                async getGlobalVersion() { return "1.0.0"; },
                getSchemaStorage() { return xStorage; },
                currentReplicaName() { return 'x'; },
                otherReplicaName() { return 'y'; },
                schemaStorageForReplica(name) { return name === 'x' ? xStorage : yStorage; },
                async clearReplicaStorage(_name) {},
                async setCurrentReplicaPointer(name) { callOrder.push(`setCurrentReplicaPointer:${name}`); },
                async setGlobalVersion(_v) {},
                async _rawSync() {},
                getFingerprint() { return 'testmigrfinprt'; },
                getVersion() { return this.version; },
                getLastNodeIndex() { return this._computed.lastNodeIndex; },
                advanceLastNodeIndex(value) { this._computed.lastNodeIndex = Math.max(this._computed.lastNodeIndex, value); },
                _computed: { lastNodeIndex: 0 },
            };
            const nodeDefs = [{
                output: "A",
                inputs: [],
                computor: async () => ({ type: "all_events", events: [] }),
                isDeterministic: true,
                hasSideEffects: false,
            }];

            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });

            const postIdx = callOrder.findIndex((e) => typeof e === "string" && e.startsWith("checkpoint:post-migration"));
            const switchIdx = callOrder.findIndex((e) => typeof e === "string" && e.startsWith("setCurrentReplicaPointer:"));
            expect(postIdx).toBeGreaterThan(switchIdx);
        });
    });

    describe("failure cases", () => {
        test("callback throws: setCurrentReplicaPointer is NOT called and error propagates", async () => {
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const nodeKey = fixtureNode("A");
            await seedNode(xStorage, nodeKey);
            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
                xStorage,
                yStorage,
            });

            const nodeDefs = [{
                output: "A",
                inputs: [],
                computor: async () => ({ type: "all_events", events: [] }),
                isDeterministic: true,
                hasSideEffects: false,
            }];

            const callbackError = new Error("callback failure");
            await seedGraphScheme(xStorage, nodeDefs);
            await expect(
                runMigration(capabilities, mock.rootDatabase, nodeDefs, async (_storage) => {
                    throw callbackError;
                })
            ).rejects.toBe(callbackError);

            expect(mock.setCurrentReplicaPointerCalled).toBe(false);
        });

        test("finalize throws UndecidedNodesError when a node has no decision: setCurrentReplicaPointer is NOT called", async () => {
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const nodeKey = fixtureNode("A");
            await seedNode(xStorage, nodeKey);
            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
                xStorage,
                yStorage,
            });

            const nodeDefs = [{
                output: "A",
                inputs: [],
                computor: async () => ({ type: "all_events", events: [] }),
                isDeterministic: true,
                hasSideEffects: false,
            }];

            // Callback runs but assigns no decision to node A
            let caughtError;
            try {
                await seedGraphScheme(xStorage, nodeDefs);
                await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (_storage) => {
                    // intentionally leave A undecided
                });
            } catch (err) {
                caughtError = err;
            }

            expect(isUndecidedNodes(caughtError)).toBe(true);
            expect(mock.setCurrentReplicaPointerCalled).toBe(false);
        });

        test("callback throws: unification is not attempted and error propagates", async () => {
            const capabilities = await getTestCapabilities();
            const xStorage = makeSchemaStorage();
            const nodeKey = fixtureNode("A");
            await seedNode(xStorage, nodeKey);
            const yStorage = makeSchemaStorage();
            const mock = makeRootDatabaseMock({
                prevVersion: "1.0.0",
                currentVersion: "2.0.0",
                xStorage,
                yStorage,
            });

            const nodeDefs = [{
                output: "A",
                inputs: [],
                computor: async () => ({ type: "all_events", events: [] }),
                isDeterministic: true,
                hasSideEffects: false,
            }];

            await seedGraphScheme(xStorage, nodeDefs);
            await expect(
                runMigration(capabilities, mock.rootDatabase, nodeDefs, async () => {
                    throw new Error("intentional failure");
                })
            ).rejects.toThrow("intentional failure");

            // unification was never attempted so y namespace is still empty
            expect(mock.setCurrentReplicaPointerCalled).toBe(false);
        });

        test("callback throws: checkpointMigration attempts the pre-migration commit step before failing", async () => {
            const capabilities = await getTestCapabilities();
            const { rootDatabase, nodeDefs, nodeKey, xStorage } = await makeSimpleMigrationSetup();
            await seedNode(xStorage, nodeKey);
            const callOrder = [];
            capabilities.checkpointMigration.mockImplementation(async (_caps, _db, preMessage, postMessage, callback) => {
                callOrder.push(`checkpoint:${preMessage}`);
                await callback();
                callOrder.push(`checkpoint:${postMessage}`);
            });

            await seedGraphScheme(xStorage, nodeDefs);
            await expect(
                runMigration(capabilities, rootDatabase, nodeDefs, async () => {
                    throw new Error("intentional failure");
                })
            ).rejects.toThrow("intentional failure");

            expect(capabilities.checkpointMigration).toHaveBeenCalledTimes(1);
            expect(callOrder).toHaveLength(1);
            expect(callOrder[0]).toContain("pre-migration:");
        });

        test("finalize throws: checkpointMigration attempts the pre-migration commit step before failing", async () => {
            const capabilities = await getTestCapabilities();
            const { rootDatabase, nodeDefs, nodeKey, xStorage } = await makeSimpleMigrationSetup();
            await seedNode(xStorage, nodeKey);
            const callOrder = [];
            capabilities.checkpointMigration.mockImplementation(async (_caps, _db, preMessage, postMessage, callback) => {
                callOrder.push(`checkpoint:${preMessage}`);
                await callback();
                callOrder.push(`checkpoint:${postMessage}`);
            });

            // Callback runs but assigns no decision → finalize throws UndecidedNodesError
            await seedGraphScheme(xStorage, nodeDefs);
            await expect(
                runMigration(capabilities, rootDatabase, nodeDefs, async (_storage) => {
                    // intentionally leave the node undecided
                })
            ).rejects.toThrow();

            expect(capabilities.checkpointMigration).toHaveBeenCalledTimes(1);
            expect(callOrder).toHaveLength(1);
            expect(callOrder[0]).toContain("pre-migration:");
        });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers shared by the failure-focused describe blocks below
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Read all entries from every sublevel of a SchemaStorage and return them as a
 * plain object whose keys are "sublevel:nodeKey".  Used to assert the
 * x-namespace is byte-for-byte identical before and after a failed migration.
 */
async function captureStorageSnapshot(storage) {
    const snapshot = {};
    for await (const key of storage.values.keys()) {
        snapshot[`values:${key}`] = await storage.values.get(key);
    }
    for await (const key of storage.freshness.keys()) {
        snapshot[`freshness:${key}`] = await storage.freshness.get(key);
    }
    for await (const key of storage.valid.keys()) {
        snapshot[`valid:${key}`] = await storage.valid.get(key);
    }
    for await (const key of storage.timestamps.keys()) {
        snapshot[`timestamps:${key}`] = await storage.timestamps.get(key);
    }
    return snapshot;
}

/** Populate a fixture replica with realistic data for one node. */
async function populateNode(storage, nodeIdentifier, {
    value = { type: "all_events", events: [] },
    freshness = "up-to-date",
    timestamps = { createdAt: "2024-01-01T00:00:00.000Z", modifiedAt: "2024-01-01T00:00:00.000Z" },
} = {}) {
    await storage.values.put(nodeIdentifier, value);
    await storage.freshness.put(nodeIdentifier, freshness);
    await storage.timestamps.put(nodeIdentifier, timestamps);
    await publishFixtureOccurrence(storage, nodeIdentifier, timestamps, value);
}

/** Build a two-node graph where B depends on A (A → B). */
async function buildTwoNodeGraph(storage, nodeKeyA, nodeKeyB) {
    await seedNode(storage, nodeKeyA);

    await seedNode(storage, nodeKeyB);
    await storage.freshness.put(nodeKeyB, "potentially-outdated");
    await storage.valid.put(nodeKeyA, [nodeKeyB]);
}

/** NodeDefs for a two-node schema [A, B]. */
function makeTwoNodeDefs() {
    return ["A", "B"].map((name) => ({
        output: name,
        inputs: name === "B" ? ["A"] : [],
        computor: async () => ({ type: "all_events", events: [] }),
        isDeterministic: true,
        hasSideEffects: false,
    }));
}

/** Build a three-node fan-in graph: A → C, B → C. */
async function buildFanInGraph(storage, nkA, nkB, nkC) {
    await populateNode(storage, nkA);
    await populateNode(storage, nkB);
    await populateNode(storage, nkC);
    await storage.valid.put(nkA, [nkC]);
    await storage.valid.put(nkB, [nkC]);
}

/** NodeDefs for a fan-in schema A→C, B→C. */
function makeFanInNodeDefs() {
    return [
        { output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
        { output: "B", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
        { output: "C", inputs: ["A", "B"], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
    ];
}

// ─────────────────────────────────────────────────────────────────────────────
// Core invariant: x-namespace data is unchanged after any kind of failure
// ─────────────────────────────────────────────────────────────────────────────

describe("x-namespace state preserved on migration failure", () => {
    test("callback throws synchronously: every x-sublevel entry is identical to before", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await populateNode(xStorage, nodeKey, { freshness: "up-to-date" });
        await seedSingleAGraphScheme(xStorage);

        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });
        const snapshotBefore = await captureStorageSnapshot(xStorage);

        await expect(
            runMigration(capabilities, rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async () => { throw new Error("boom"); })
        ).rejects.toThrow("boom");

        expect(await captureStorageSnapshot(xStorage)).toEqual(snapshotBefore);
    });

    test("callback returns rejected promise: every x-sublevel entry is identical to before", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await populateNode(xStorage, nodeKey);
        await seedSingleAGraphScheme(xStorage);

        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });
        const snapshotBefore = await captureStorageSnapshot(xStorage);

        const rejection = new Error("async rejection");
        await expect(
            runMigration(capabilities, rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                () => Promise.reject(rejection))
        ).rejects.toBe(rejection);

        expect(await captureStorageSnapshot(xStorage)).toEqual(snapshotBefore);
    });

    test("UndecidedNodesError from finalize: x-namespace data unchanged", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nkA = fixtureNode("A");
        const nkB = fixtureNode("B");
        await populateNode(xStorage, nkA);
        await populateNode(xStorage, nkB, { freshness: "potentially-outdated" });
        await seedGraphScheme(xStorage, makeTwoNodeDefs());

        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "v1", currentVersion: "v2", xStorage, yStorage });
        const snapshotBefore = await captureStorageSnapshot(xStorage);

        // Callback only decides A, leaves B undecided → UndecidedNodesError
        let caughtUndecided;
        try {
            await seedGraphScheme(xStorage, makeTwoNodeDefs());
            await runMigration(capabilities, rootDatabase, makeTwoNodeDefs(), async (storage) => {
                await storage.keep(nkA);
                // B intentionally left undecided
            });
        } catch (e) { caughtUndecided = e; }
        expect(isUndecidedNodes(caughtUndecided)).toBe(true);

        expect(await captureStorageSnapshot(xStorage)).toEqual(snapshotBefore);
    });

    test("fan-in deletion from finalize migrates successfully", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const [nkA, nkB, nkC] = [fixtureNode("A"), fixtureNode("B"), fixtureNode("C")];
        await buildFanInGraph(xStorage, nkA, nkB, nkC);

        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "v1", currentVersion: "v2", xStorage, yStorage });
        await seedGraphScheme(xStorage, makeFanInNodeDefs());
        await expect(runMigration(capabilities, rootDatabase, makeFanInNodeDefs(), async (storage) => {
            await storage.delete(nkA);
            await storage.keep(nkB);
        })).resolves.toBe(rootDatabase);

        await expect(yStorage.values.get(nkA)).resolves.toBeUndefined();
        await expect(yStorage.values.get(nkB)).resolves.toBeDefined();
        await expect(yStorage.values.get(nkC)).resolves.toBeUndefined();
    });

    test("DecisionConflictError from callback: x-namespace data unchanged", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await populateNode(xStorage, nodeKey);
        await seedSingleAGraphScheme(xStorage);

        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });
        const snapshotBefore = await captureStorageSnapshot(xStorage);

        // keep then invalidate on the same node → DecisionConflictError
        let caughtConflict;
        try {
            await runMigration(capabilities, rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async (storage) => {
                    await storage.keep(nodeKey);
                    await storage.invalidate(nodeKey); // conflicts with keep
                });
        } catch (e) { caughtConflict = e; }
        expect(isDecisionConflict(caughtConflict)).toBe(true);

        expect(await captureStorageSnapshot(xStorage)).toEqual(snapshotBefore);
    });

    test("noFlushPut() throws during unification into y: x-namespace data unchanged, setCurrentReplicaPointer not called", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await populateNode(xStorage, nodeKey);
        await seedSingleAGraphScheme(xStorage);
        const snapshotBefore = await captureStorageSnapshot(xStorage);

        // Build a yStorage whose noFlushPut throws on all sublevels
        const yStorage = makeSchemaStorage();
        const writeError = new Error("write failure");
        for (const name of ['values', 'freshness', 'global', 'valid', 'timestamps']) {
            yStorage[name].noFlushPut = async () => { throw writeError; };
            yStorage[name].noFlushDel = async () => { throw writeError; };
        }

        const mock = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });

        await expect(
            runMigration(capabilities, mock.rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async (storage) => { await storage.keep(nodeKey); })
        ).rejects.toMatchObject({ cause: writeError });

        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
        expect(await captureStorageSnapshot(xStorage)).toEqual(snapshotBefore);
    });

    test("global.noFlushPut throws during version write: x-namespace data unchanged, setCurrentReplicaPointer not called", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await populateNode(xStorage, nodeKey);
        await seedSingleAGraphScheme(xStorage);
        const snapshotBefore = await captureStorageSnapshot(xStorage);

        const globalWriteError = new Error("global noFlushPut failure");
        const yStorage = makeSchemaStorage();
        // Make yStorage.global.noFlushPut throw so the version write during unification fails.
        yStorage.global.noFlushPut = async () => { throw globalWriteError; };
        yStorage.global.noFlushDel = async () => { throw globalWriteError; };

        const { rootDatabase } = makeRootDatabaseMock({
            prevVersion: "1",
            currentVersion: "2",
            xStorage,
            yStorage,
        });

        await expect(
            runMigration(capabilities, rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async (storage) => { await storage.keep(nodeKey); })
        ).rejects.toMatchObject({ cause: globalWriteError });

        expect(await captureStorageSnapshot(xStorage)).toEqual(snapshotBefore);
    });

    test("setCurrentReplicaPointer throws: error propagates and x had not been modified before the throw", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await populateNode(xStorage, nodeKey);
        await seedSingleAGraphScheme(xStorage);
        const snapshotBefore = await captureStorageSnapshot(xStorage);

        const swapError = new Error("swap failed");
        const yStorage = makeSchemaStorage();
        // Override setCurrentReplicaPointer to throw without touching xStorage
        const rootDatabase = {
            version: "2",
            async getGlobalVersion() { return "1"; },
            getSchemaStorage() { return xStorage; },
            currentReplicaName() { return 'x'; },
            otherReplicaName() { return 'y'; },
            schemaStorageForReplica(name) { return name === 'x' ? xStorage : yStorage; },
            async clearReplicaStorage(_name) {},
            async setCurrentReplicaPointer() { throw swapError; },
            async setGlobalVersion() {},
            async _rawSync() {},
            getFingerprint() { return 'testmigrfinprt'; },
            getVersion() { return this.version; },
            getLastNodeIndex() { return this._computed.lastNodeIndex; },
            advanceLastNodeIndex(value) { this._computed.lastNodeIndex = Math.max(this._computed.lastNodeIndex, value); },
            _computed: { lastNodeIndex: 0 },
        };

        await expect(
            runMigration(capabilities, rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async (storage) => { await storage.keep(nodeKey); })
        ).rejects.toBe(swapError);

        // x was never modified by migration code — only setCurrentReplicaPointer would do that
        expect(await captureStorageSnapshot(xStorage)).toEqual(snapshotBefore);
    });

    test("multi-node graph: all x-values intact after UndecidedNodesError", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nkA = fixtureNode("A");
        const nkB = fixtureNode("B");
        await buildTwoNodeGraph(xStorage, nkA, nkB);

        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "v1", currentVersion: "v2", xStorage, yStorage });
        const snapshotBefore = await captureStorageSnapshot(xStorage);

        // Only decide A; B is left undecided
        let caughtUndecided2;
        try {
            await seedGraphScheme(xStorage, makeTwoNodeDefs());
            await runMigration(capabilities, rootDatabase, makeTwoNodeDefs(), async (storage) => {
                await storage.keep(nkA);
            });
        } catch (e) { caughtUndecided2 = e; }
        expect(isUndecidedNodes(caughtUndecided2)).toBe(true);

        expect(await captureStorageSnapshot(xStorage)).toEqual(snapshotBefore);
    });

    test("multi-node graph: freshness and values preserved after callback error", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nkA = fixtureNode("A");
        const nkB = fixtureNode("B");
        await buildTwoNodeGraph(xStorage, nkA, nkB);

        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "v1", currentVersion: "v2", xStorage, yStorage });

        await seedGraphScheme(xStorage, makeTwoNodeDefs());
        await expect(
            runMigration(capabilities, rootDatabase, makeTwoNodeDefs(), async (storage) => {
                await storage.keep(nkA);
                throw new Error("halfway failure");
            })
        ).rejects.toThrow("halfway failure");

        // Verify each sublevel individually for clarity
        await expect(xStorage.freshness.get(nkA)).resolves.toBe("up-to-date");
        await expect(xStorage.freshness.get(nkB)).resolves.toBe("potentially-outdated");
    });

    test("three-node fan-in deletion removes dependent during migration", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const [nkA, nkB, nkC] = [fixtureNode("A"), fixtureNode("B"), fixtureNode("C")];
        await buildFanInGraph(xStorage, nkA, nkB, nkC);
        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "v1", currentVersion: "v2", xStorage, yStorage });

        await seedGraphScheme(xStorage, makeFanInNodeDefs());
        await expect(
            runMigration(capabilities, rootDatabase, makeFanInNodeDefs(), async (storage) => {
                await storage.delete(nkA);
                await storage.keep(nkB);
            })
        ).resolves.toBe(rootDatabase);

        await expect(yStorage.values.get(nkA)).resolves.toBeUndefined();
        await expect(yStorage.values.get(nkB)).resolves.toBeDefined();
        await expect(yStorage.values.get(nkC)).resolves.toBeUndefined();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Migration validation: assertValidFinalMergeState is called before activation
// ─────────────────────────────────────────────────────────────────────────────

describe("migration validation", () => {
    test("assertValidFinalMergeState rejects target with missing valid flag for up-to-date node", async () => {
        // A -> B
        // B is up-to-date with inputs [A]
        // valid[A] is missing B
        // This violates the invariant: every up-to-date node must have
        // valid flags for every input.
        const storage = makeSchemaStorage();
        await storage.global.put('graph_scheme', JSON.stringify({
            format: 1,
            nodes: [
                { head: "A", arity: 0, inputTemplates: [] },
                { head: "B", arity: 0, inputTemplates: [{ head: "A", args: [] }] },
            ],
        }));
        const aKey = fixtureNode("A");
        const bKey = fixtureNode("B");

        await seedNode(storage, aKey);
        await seedNode(storage, bKey);
        await storage.global.put(IDENTIFIERS_KEY, [[aKey, nodeKeyOf(aKey)], [bKey, nodeKeyOf(bKey)]]);
        // valid[A] intentionally missing B

        const identifiers = await storage.global.get(IDENTIFIERS_KEY);
        const lookup = makeIdentifierLookup(identifiers);

        await expect(
            assertValidFinalMergeState(storage, lookup)
        ).rejects.toThrow(FinalMergeStateError);
    });

    test("assertValidFinalMergeState rejects valid entry referencing unknown identifier", async () => {
        const storage = makeSchemaStorage();
        await storage.global.put('graph_scheme', JSON.stringify({
            format: 1,
            nodes: [
                { head: "A", arity: 0, inputTemplates: [] },
                { head: "B", arity: 0, inputTemplates: [{ head: "A", args: [] }] },
            ],
        }));
        const aKey = fixtureNode("A");
        const bKey = fixtureNode("B");

        await seedNode(storage, aKey);
        await storage.global.put(IDENTIFIERS_KEY, [[aKey, nodeKeyOf(aKey)]]);
        // valid references B which is not materialized
        await storage.valid.put(aKey, [bKey]);

        const identifiers = await storage.global.get(IDENTIFIERS_KEY);
        const lookup = makeIdentifierLookup(identifiers);

        await expect(
            assertValidFinalMergeState(storage, lookup)
        ).rejects.toThrow(FinalMergeStateError);
    });

    test("valid target passes assertValidFinalMergeState", async () => {
        const storage = makeSchemaStorage();
        await storage.global.put('graph_scheme', JSON.stringify({
            format: 1,
            nodes: [
                { head: "A", arity: 0, inputTemplates: [] },
                { head: "B", arity: 0, inputTemplates: [{ head: "A", args: [] }] },
            ],
        }));
        const aKey = fixtureNode("A");
        const bKey = fixtureNode("B");

        await seedNode(storage, aKey);
        await seedNode(storage, bKey);
        await storage.global.put(IDENTIFIERS_KEY, [[aKey, nodeKeyOf(aKey)], [bKey, nodeKeyOf(bKey)]]);
        await storage.valid.put(aKey, [bKey]);

        const identifiers = await storage.global.get(IDENTIFIERS_KEY);
        const lookup = makeIdentifierLookup(identifiers);

        await expect(
            assertValidFinalMergeState(storage, lookup)
        ).resolves.toBeUndefined();
    });

    test("assertValidFinalMergeState rejects materialized node without timestamps", async () => {
        const storage = makeSchemaStorage();
        await storage.global.put('graph_scheme', JSON.stringify({
            format: 1,
            nodes: [
                { head: "A", arity: 0, inputTemplates: [] },
            ],
        }));
        const aKey = fixtureNode("A");

        await seedNode(storage, aKey);
        await seedIdentifiers(storage, [[aKey, nodeKeyOf(aKey)]]);
        // Remove auto-added timestamp to test missing timestamp rejection
        await storage.timestamps.del(aKey);

        const identifiers = await storage.global.get(IDENTIFIERS_KEY);
        const lookup = makeIdentifierLookup(identifiers);

        await expect(
            assertValidFinalMergeState(storage, lookup)
        ).rejects.toThrow(FinalMergeStateError);
    });

    test("migration validates target and calls setCurrentReplicaPointer when validation passes", async () => {
        // A -> B, both up-to-date with correct valid flags
        // The migration keeps both nodes. buildDesiredValid() adds valid[A].has(B).
        // assertValidFinalMergeState will pass, and setCurrentReplicaPointer is called.
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const aKey = fixtureNode("A");
        const bKey = fixtureNode("B");

        await seedNode(xStorage, aKey);
        await seedNode(xStorage, bKey);
        // valid[A] already contains B — preserved through migration
        await xStorage.valid.put(aKey, [bKey]);

        const yStorage = makeSchemaStorage();
        const mock = makeRootDatabaseMock({
            prevVersion: "1.0.0",
            currentVersion: "2.0.0",
            xStorage,
            yStorage,
        });

        const nodeDefs = [
            { output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
            { output: "B", inputs: ["A"], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false },
        ];

        await seedGraphScheme(xStorage, nodeDefs);
        await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
            await storage.keep(aKey);
            await storage.keep(bKey);
        });

        expect(mock.setCurrentReplicaPointerCalled).toBe(true);
    });

    test("migration calls assertValidReplicaMaterializationState before activating replica; rejection blocks activation", async () => {
        // By mocking assertValidReplicaMaterializationState to throw, we prove the
        // migration path calls it before setCurrentReplicaPointer.
        assertValidReplicaMaterializationState.mockRejectedValueOnce(
            new ReplicaStateInvariantError('migration target replica', 'simulated: target state invalid', undefined)
        );

        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await seedNode(xStorage, nodeKey);
        const yStorage = makeSchemaStorage();
        const mock = makeRootDatabaseMock({
            prevVersion: "1.0.0",
            currentVersion: "2.0.0",
            xStorage,
            yStorage,
        });

        const nodeDefs = [{
            output: "A",
            inputs: [],
            computor: async () => ({ type: "all_events", events: [] }),
            isDeterministic: true,
            hasSideEffects: false,
        }];

        let caughtError;
        try {
            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });
        } catch (e) {
            caughtError = e;
        }

        expect(assertValidReplicaMaterializationState).toHaveBeenCalled();
        expect(isReplicaStateInvariantError(caughtError)).toBe(true);
        expect(mock.setCurrentReplicaPointerCalled).toBe(false);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// x.setGlobalVersion must never be called from the migration path (only on fresh DB)
// ─────────────────────────────────────────────────────────────────────────────

describe("x.setGlobalVersion not called on migration failure", () => {
    test("callback throws: x.setGlobalVersion never called", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await xStorage.values.put(nodeKey, { type: "all_events", events: [] });
        await seedSingleAGraphScheme(xStorage);

        const yStorage = makeSchemaStorage();
        const mock = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });

        await expect(
            runMigration(capabilities, mock.rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async () => { throw new Error("oops"); })
        ).rejects.toThrow();

        expect(mock.setGlobalVersionCalledWith).toBeUndefined();
    });

    test("UndecidedNodesError: x.setGlobalVersion never called", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await seedNode(xStorage, nodeKey);
        await seedSingleAGraphScheme(xStorage);

        const yStorage = makeSchemaStorage();
        const mock = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });

        let caughtUndecided3;
        try {
            await runMigration(capabilities, mock.rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async (_storage) => { /* no decision */ });
        } catch (e) { caughtUndecided3 = e; }
        expect(isUndecidedNodes(caughtUndecided3)).toBe(true);

        expect(mock.setGlobalVersionCalledWith).toBeUndefined();
    });

    test("successful fan-in deletion does not use failure-version path", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const [nkA, nkB, nkC] = [fixtureNode("A"), fixtureNode("B"), fixtureNode("C")];
        await buildFanInGraph(xStorage, nkA, nkB, nkC);

        const yStorage = makeSchemaStorage();
        const mock = makeRootDatabaseMock({ prevVersion: "v1", currentVersion: "v2", xStorage, yStorage });

        await seedGraphScheme(xStorage, makeFanInNodeDefs());
        await expect(
            runMigration(capabilities, mock.rootDatabase, makeFanInNodeDefs(), async (storage) => {
                await storage.delete(nkA);
                await storage.keep(nkB);
            })
        ).resolves.toBe(mock.rootDatabase);

        expect(mock.setGlobalVersionCalledWith).toBeUndefined();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Error identity: the exact thrown object propagates out of runMigration
// ─────────────────────────────────────────────────────────────────────────────

describe("error identity: exact thrown object propagates", () => {
    test("exact Error instance from callback propagates (same reference)", async () => {
        const capabilities = await getTestCapabilities();
        const { rootDatabase, nodeDefs, nodeKey, xStorage } = await makeSimpleMigrationSetup();
        await seedNode(xStorage, nodeKey);
        const specificError = new Error("unique error " + Math.random());
        let caught;
        try {
            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, rootDatabase, nodeDefs, async () => {
                throw specificError;
            });
        } catch (e) {
            caught = e;
        }

        expect(caught).toBe(specificError);
    });

    test("exact Error from checkpointMigration setup propagates", async () => {
        const capabilities = await getTestCapabilities();
        const checkpointError = new Error("pre-checkpoint failure");
        capabilities.checkpointMigration.mockRejectedValueOnce(checkpointError);

        const { rootDatabase, nodeDefs, nodeKey, xStorage } = await makeSimpleMigrationSetup();
        await seedNode(xStorage, nodeKey);
        let caught;
        try {
            await seedGraphScheme(xStorage, nodeDefs);
            await runMigration(capabilities, rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });
        } catch (e) {
            caught = e;
        }

        expect(caught).toBe(checkpointError);
    });

    test("UndecidedNodesError from finalize carries the undecided node keys", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nkA = fixtureNode("A");
        const nkB = fixtureNode("B");
        await populateNode(xStorage, nkA);
        await populateNode(xStorage, nkB, { freshness: "potentially-outdated" });

        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "v1", currentVersion: "v2", xStorage, yStorage });

        let caught;
        try {
            await seedGraphScheme(xStorage, makeTwoNodeDefs());
            await runMigration(capabilities, rootDatabase, makeTwoNodeDefs(), async (storage) => {
                await storage.keep(nkA);
                // B left undecided
            });
        } catch (e) {
            caught = e;
        }

        expect(isUndecidedNodes(caught)).toBe(true);
        // Access undecidedNodes property directly — isUndecidedNodes(caught) returning true
        // guarantees the property is present; we read it via bracket notation to avoid a cast.
        expect(caught["undecidedNodes"]).toContain(nkB);
    });

    test("fan-in deletion finalizes without partial fan-in error", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const [nkA, nkB, nkC] = [fixtureNode("A"), fixtureNode("B"), fixtureNode("C")];
        await buildFanInGraph(xStorage, nkA, nkB, nkC);

        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "v1", currentVersion: "v2", xStorage, yStorage });

        await seedGraphScheme(xStorage, makeFanInNodeDefs());
        await expect(runMigration(capabilities, rootDatabase, makeFanInNodeDefs(), async (storage) => {
            await storage.delete(nkA);
            await storage.keep(nkB);
        })).resolves.toBe(rootDatabase);
    });

    test("DecisionConflictError from callback carries correct node key", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await populateNode(xStorage, nodeKey);
        await seedSingleAGraphScheme(xStorage);

        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });

        let caught;
        try {
            await runMigration(capabilities, rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async (storage) => {
                    await storage.keep(nodeKey);
                    await storage.invalidate(nodeKey);
                });
        } catch (e) {
            caught = e;
        }

        expect(isDecisionConflict(caught)).toBe(true);
        // Access nodeKey property directly — isDecisionConflict(caught) returning true
        // guarantees the property is present; we read it via bracket notation to avoid a cast.
        expect(caught["nodeKey"]).toBe(nodeKey);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Infrastructure failures (getGlobalVersion, clearStorage, checkpointMigration)
// ─────────────────────────────────────────────────────────────────────────────

describe("infrastructure failures", () => {
    test("getGlobalVersion throws: error propagates before any migration work starts", async () => {
        const capabilities = await getTestCapabilities();
        const metaError = new Error("getGlobalVersion failure");
        const xStorage = makeSchemaStorage();
            const yStorage = makeSchemaStorage();
            const callOrder = [];
            const rootDatabase = {
                version: "2.0.0",
                getVersion() { return this.version; },
                async getGlobalVersion() { throw metaError; },
                getSchemaStorage() { return xStorage; },
                currentReplicaName() { return 'x'; },
                otherReplicaName() { return 'y'; },
                schemaStorageForReplica(name) { return name === 'x' ? xStorage : yStorage; },
                async clearReplicaStorage(_name) {},
                async setCurrentReplicaPointer(name) { callOrder.push(`setCurrentReplicaPointer:${name}`); },
                async setGlobalVersion(_v) {},
                async _rawSync() {},
                getFingerprint() { return 'testmigrfinprt'; },
                getLastNodeIndex() { return 0; },
                advanceLastNodeIndex(_value) {},
            };

        let caught;
        try {
            await runMigration(capabilities, rootDatabase, [], async () => {});
        } catch (e) {
            caught = e;
        }

        expect(caught).toBe(metaError);
        expect(capabilities.checkpointMigration).not.toHaveBeenCalled();
    });

    test("unification noFlushPut throws: error propagates, callback was run, setCurrentReplicaPointer not called", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await seedNode(xStorage, nodeKey);
        const unificationError = new Error("unification write failure");
        const yStorage = makeSchemaStorage();
        for (const name of ['values', 'freshness', 'global', 'valid', 'timestamps']) {
            yStorage[name].noFlushPut = async () => { throw unificationError; };
            yStorage[name].noFlushDel = async () => { throw unificationError; };
        }
        const rootDatabase = {
            version: "2",
            async getGlobalVersion() { return "1"; },
            getSchemaStorage() { return xStorage; },
            currentReplicaName() { return 'x'; },
            otherReplicaName() { return 'y'; },
            schemaStorageForReplica(name) { return name === 'x' ? xStorage : yStorage; },
            async setCurrentReplicaPointer() {},
            async setGlobalVersion() {},
            async _rawSync() {},
            getFingerprint() { return 'testmigrfinprt'; },
            getVersion() { return this.version; },
            getLastNodeIndex() { return this._computed.lastNodeIndex; },
            advanceLastNodeIndex(value) { this._computed.lastNodeIndex = Math.max(this._computed.lastNodeIndex, value); },
            _computed: { lastNodeIndex: 0 },
        };

        let callbackRan = false;
        await seedSingleAGraphScheme(xStorage);
        await expect(
            runMigration(capabilities, rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async (storage) => { callbackRan = true; await storage.keep(nodeKey); })
        ).rejects.toMatchObject({ cause: unificationError });

        // Callback ran successfully; unification threw on commit.
        expect(callbackRan).toBe(true);
    });

    test("checkpointMigration setup throws: migration does not run, setCurrentReplicaPointer not called", async () => {
        const capabilities = await getTestCapabilities();
        const checkpointError = new Error("checkpoint failure");
        capabilities.checkpointMigration.mockRejectedValueOnce(checkpointError);

        const { nodeDefs, nodeKey, xStorage } = await makeSimpleMigrationSetup();
        await seedNode(xStorage, nodeKey);        // We need a fresh mock so we can check setCurrentReplicaPointerCalled
        const freshXStorage = makeSchemaStorage();
        await seedNode(freshXStorage, nodeKey);
        const yStorage = makeSchemaStorage();
        const freshMock = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage: freshXStorage, yStorage });

        let callbackRan = false;
        await seedGraphScheme(xStorage, nodeDefs);
        await expect(
            runMigration(capabilities, freshMock.rootDatabase, nodeDefs, async (storage) => {
                callbackRan = true;
                await storage.keep(nodeKey);
            })
        ).rejects.toBe(checkpointError);

        expect(callbackRan).toBe(false);
        expect(freshMock.setCurrentReplicaPointerCalled).toBe(false);
    });

    test("checkpointMigration setup throws: x-namespace data unchanged", async () => {
        const capabilities = await getTestCapabilities();
        const checkpointError = new Error("pre-checkpoint failure");
        capabilities.checkpointMigration.mockRejectedValueOnce(checkpointError);

        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await populateNode(xStorage, nodeKey);
        await seedSingleAGraphScheme(xStorage);
        const snapshotBefore = await captureStorageSnapshot(xStorage);
        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });

        await expect(
            runMigration(capabilities, rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async (storage) => { await storage.keep(nodeKey); })
        ).rejects.toBe(checkpointError);

        expect(await captureStorageSnapshot(xStorage)).toEqual(snapshotBefore);
    });

    test("post-migration commit failure from checkpointMigration leaves the migration already applied", async () => {
        const capabilities = await getTestCapabilities();
        const postError = new Error("post-checkpoint failure");

        capabilities.checkpointMigration
            .mockImplementationOnce(async (_caps, _db, _preMessage, _postMessage, callback) => {
                await callback();
                throw postError;
            });

        const { nodeDefs, nodeKey, xStorage } = await makeSimpleMigrationSetup();
        await seedNode(xStorage, nodeKey);        // Rebuild with a mock that tracks the replica switch cutover via setCurrentReplicaPointerCalled
        const freshXStorage = makeSchemaStorage();
        await seedNode(freshXStorage, nodeKey);
        const yStorage = makeSchemaStorage();
        const freshMock = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage: freshXStorage, yStorage });

        let caught;
        try {
            await seedGraphScheme(freshXStorage, nodeDefs);
            await runMigration(capabilities, freshMock.rootDatabase, nodeDefs, async (storage) => {
                await storage.keep(nodeKey);
            });
        } catch (e) {
            caught = e;
        }

        // The error came from the post-checkpoint, but the migration DID complete
        expect(caught).toBe(postError);
        expect(freshMock.setCurrentReplicaPointerCalled).toBe(true);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Retry: after a failure, the next call with a correct callback succeeds
// ─────────────────────────────────────────────────────────────────────────────

describe("retry after failure", () => {
    test("failed migration followed by correct migration: second call applies migration and calls setCurrentReplicaPointer", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await seedNode(xStorage, nodeKey);
        await seedSingleAGraphScheme(xStorage);

        const yStorage = makeSchemaStorage();
        const mock = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });

        // First attempt fails
        await expect(
            runMigration(capabilities, mock.rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
                async () => { throw new Error("first attempt failure"); })
        ).rejects.toThrow("first attempt failure");

        expect(mock.setCurrentReplicaPointerCalled).toBe(false);

        // Second attempt succeeds
        await runMigration(capabilities, mock.rootDatabase, [{ output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false }],
            async (storage) => { await storage.keep(nodeKey); });

        expect(mock.setCurrentReplicaPointerCalled).toBe(true);
    });

    test("failed migration followed by correct migration: two pre/post checkpoint pairs are recorded", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nodeKey = fixtureNode("A");
        await seedNode(xStorage, nodeKey);
        const yStorage = makeSchemaStorage();
        const { rootDatabase } = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });

        const nodeDef = { output: "A", inputs: [], computor: async () => ({ type: "all_events", events: [] }), isDeterministic: true, hasSideEffects: false };

        await seedGraphScheme(xStorage, [nodeDef]);

        // First attempt: one checkpointMigration call, but it fails after the pre commit
        await expect(
            runMigration(capabilities, rootDatabase, [nodeDef], async () => { throw new Error("fail"); })
        ).rejects.toThrow();

        expect(capabilities.checkpointMigration).toHaveBeenCalledTimes(1);
        capabilities.checkpointMigration.mockClear();

        // Second (successful) attempt: one fresh checkpointMigration call
        await runMigration(capabilities, rootDatabase, [nodeDef], async (storage) => {
            await storage.keep(nodeKey);
        });

        expect(capabilities.checkpointMigration).toHaveBeenCalledTimes(1);
    });

    test("UndecidedNodes failure then correct callback: x-values reflect successful migration in y", async () => {
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const nkA = fixtureNode("A");
        const nkB = fixtureNode("B");
        await buildTwoNodeGraph(xStorage, nkA, nkB);

        const yStorage = makeSchemaStorage();
        const mock = makeRootDatabaseMock({ prevVersion: "v1", currentVersion: "v2", xStorage, yStorage });

        // First attempt: only decide A, B undecided → fail
        let caughtRetry;
        try {
            await seedGraphScheme(xStorage, makeTwoNodeDefs());
            await runMigration(capabilities, mock.rootDatabase, makeTwoNodeDefs(), async (storage) => {
                await storage.keep(nkA);
                // B left undecided
            });
        } catch (e) { caughtRetry = e; }
        expect(isUndecidedNodes(caughtRetry)).toBe(true);

        expect(mock.setCurrentReplicaPointerCalled).toBe(false);

        // Second attempt: correct, decides both nodes
        await seedGraphScheme(xStorage, makeTwoNodeDefs());
        await runMigration(capabilities, mock.rootDatabase, makeTwoNodeDefs(), async (storage) => {
            await storage.keep(nkA);
            await storage.keep(nkB);
        });

        expect(mock.setCurrentReplicaPointerCalled).toBe(true);
    });

    // ── Migration validity regression tests ────────────────────────────

    test('explicit invalidation preserves outgoing proofs through chain', async () => {
        // A → B → C. Explicitly invalidate A (zero-input root).
        // A has no incoming proofs to remove. valid[A].has(B) is outgoing
        // from A and is preserved (A's value unchanged). B and C are kept and
        // become stale through their stale input during replay.
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();
        const nkA = fixtureNode("A"), nkB = fixtureNode("B"), nkC = fixtureNode("C");
        await populateNode(xStorage, nkA);
        await populateNode(xStorage, nkB);
        await populateNode(xStorage, nkC);
        await xStorage.valid.put(nkA, [nkB]);
        await xStorage.valid.put(nkB, [nkC]);

        const mock = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });
        const nodeDefs = [
            { output: "A", inputs: [], computor: async () => ({ v: 1 }), isDeterministic: true, hasSideEffects: false },
            { output: "B", inputs: ["A"], computor: async () => ({ v: 2 }), isDeterministic: true, hasSideEffects: false },
            { output: "C", inputs: ["B"], computor: async () => ({ v: 3 }), isDeterministic: true, hasSideEffects: false },
        ];
        await seedGraphScheme(xStorage, nodeDefs);
        await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
            await storage.invalidate(nkA);
            await storage.keep(nkB);
            await storage.keep(nkC);
        });
        const resultStorage = mock.rootDatabase.schemaStorageForReplica('y');
        const validA = await resultStorage.valid.get(nkA) ?? [];
        const validB = await resultStorage.valid.get(nkB) ?? [];
        expect(validA.some(id => String(id) === String(nkB))).toBe(true);
        expect(validB.some(id => String(id) === String(nkC))).toBe(true);
    });

    test('non-source explicit root B loses incoming proofs, preserves outgoing proofs, C stale through B', async () => {
        // A → B → C. Explicitly invalidate B (non-zero-input root).
        // valid[A].has(B) must be removed (incoming proof of the root).
        // valid[B].has(C) must survive (outgoing proof, value unchanged).
        // A remains up-to-date (no invalidation reached it). C is kept and is
        // stale through its stale input B, not through a propagated decision.
        const capabilities = await getTestCapabilities();
        const xStorage = makeSchemaStorage();
        const yStorage = makeSchemaStorage();
        const nkA = fixtureNode("A"), nkB = fixtureNode("B"), nkC = fixtureNode("C");
        await populateNode(xStorage, nkA);
        await populateNode(xStorage, nkB);
        await populateNode(xStorage, nkC);
        await xStorage.valid.put(nkA, [nkB]);
        await xStorage.valid.put(nkB, [nkC]);

        const mock = makeRootDatabaseMock({ prevVersion: "1", currentVersion: "2", xStorage, yStorage });
        const nodeDefs = [
            { output: "A", inputs: [], computor: async () => ({ v: 1 }), isDeterministic: true, hasSideEffects: false },
            { output: "B", inputs: ["A"], computor: async () => ({ v: 2 }), isDeterministic: true, hasSideEffects: false },
            { output: "C", inputs: ["B"], computor: async () => ({ v: 3 }), isDeterministic: true, hasSideEffects: false },
        ];
        await seedGraphScheme(xStorage, nodeDefs);
        await runMigration(capabilities, mock.rootDatabase, nodeDefs, async (storage) => {
            await storage.keep(nkA);
            await storage.invalidate(nkB);
            await storage.keep(nkC);
        });
        const resultStorage = mock.rootDatabase.schemaStorageForReplica('y');
        const validA = await resultStorage.valid.get(nkA) ?? [];
        const validB = await resultStorage.valid.get(nkB) ?? [];
        expect(await resultStorage.freshness.get(nkA)).toBe('up-to-date');
        expect(await resultStorage.freshness.get(nkB)).toBe('potentially-outdated');
        expect(await resultStorage.freshness.get(nkC)).toBe('potentially-outdated');
        expect(validA.some(id => String(id) === String(nkB))).toBe(false);
        expect(validB.some(id => String(id) === String(nkC))).toBe(true);
    });

});
