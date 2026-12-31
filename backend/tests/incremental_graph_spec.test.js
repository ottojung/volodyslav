/**
 * These are tests generated purely from the spec alone.
 * They do not depend on any particular implementation details,
 * only on the public API of the incremental graph module.
 */

const {
    createIncrementalGraph,
    isIncrementalGraph,
    makeUnchanged,
    isUnchanged,
} = require("../src/generators/incremental_graph");
const {
    makeEmptyIdentifierLookup,
    cloneIdentifierLookup,
    nodeIdToKeyFromLookup,
    nodeKeyToIdFromLookup,
    makeNodeIdentifier,
    nodeIdentifierToString,
} = require("../src/generators/incremental_graph/database");
const { makeSemanticStorage } = require("./test_database_helper");
const { numberComputedValue, textComputedValue } = require("./computed_value_fixture");
const { toJsonKey } = require("./test_json_key_helper");
const { getMockedRootCapabilities } = require("./spies");

function expectOneOfNames(err, names) {
    expect(err).toBeTruthy();
    const n = err.name || err.code;
    expect(names).toContain(n);
}

function expectHasOwn(err, prop) {
    expect(Object.prototype.hasOwnProperty.call(err, prop)).toBe(true);
}

/**
 * Minimal in-memory Database that matches the RootDatabase interface.
 * We implement the sublevel structure in memory.
 */
const DEFAULT_SCHEMA_KEY = '__default__';
class InMemoryDatabase {
    constructor() {
        /** @type {Map<string, Map<string, any>>} */
        this.schemas = new Map();
        /** @type {Map<string, any>} */
        this.root = new Map();
        /** @type {boolean} */
        this.closed = false;
        /** @type {Array<any>} */
        this.batchLog = [];
        /** @type {Array<any>} */
        this.putLog = [];
        /** @type {Array<any>} */
        this.getValueLog = [];
        /** @type {string} */
        this.version = 'test-version';
        this._identifierLookup = makeEmptyIdentifierLookup();
        this._identifierCounter = 0;
        /** @type {Map<string, string>} */
        this._pendingAllocations = new Map();
        this._computed = { lastNodeIndex: 0, fingerprint: 'testspecfingerprint' };
    }

    currentReplicaName() { return 'x'; }

    cloneActiveIdentifierLookup() {
        return cloneIdentifierLookup(this._identifierLookup);
    }

    getActiveIdentifierLookup() {
        return this._identifierLookup;
    }

    replaceActiveIdentifierLookup(lookup) {
        this._identifierLookup = lookup;
    }

    nodeIdToKey(nodeIdentifier) {
        return nodeIdToKeyFromLookup(this._identifierLookup, nodeIdentifier);
    }

    nodeKeyToId(nodeKey) {
        return nodeKeyToIdFromLookup(this._identifierLookup, nodeKey);
    }

    generateNodeIdentifier() {
        this._identifierCounter++;
        return makeNodeIdentifier(this.getFingerprint(), this._identifierCounter);
    }

    getCurrentAllocationWatermark() {
        return this._identifierCounter;
    }

    getFingerprint() {
        return 'testspecfingerprint';
    }

    getVersion() { return this.version; }

    getLastNodeIndex() { return this._computed.lastNodeIndex; }

    advanceLastNodeIndex(value) { this._computed.lastNodeIndex = Math.max(this._computed.lastNodeIndex, value); }

    _allocateKeyIdentifier(keyString, makeIdentifier, committedLookup) {
        if (this._pendingAllocations.has(keyString)) {
            throw new Error(`BUG: pending allocation for key ${keyString} found during allocation under telescope lock`);
        }
        const candidate = makeIdentifier();
        const candidateStr = nodeIdentifierToString(candidate);
        if (committedLookup.idToKey.get(candidateStr) !== undefined) {
            throw new Error(`BUG: identifier collision with committed lookup: ${candidateStr}`);
        }
        for (const idStr of this._pendingAllocations.values()) {
            if (idStr === candidateStr) {
                throw new Error(`BUG: identifier collision with pending allocation: ${candidateStr}`);
            }
        }
        this._pendingAllocations.set(keyString, candidateStr);
        return candidate;
    }

    releaseIdentifierReservations(ownedKeys) {
        for (const keyString of ownedKeys) {
            this._pendingAllocations.delete(keyString);
        }
    }

    getSchemaStorage() {
        const key = DEFAULT_SCHEMA_KEY;
        if (!this.schemas.has(key)) {
            this.schemas.set(key, new Map());
        }
        const schemaMap = this.schemas.get(key);

        // Don't capture logs in closure - use arrow functions to preserve 'this' context
        const createSublevel = (name) => {
            const prefix = `${name}:`;
            const sublevel = {
                get: async (key) => {
                    const fullKey = prefix + key;
                    // Track get calls for values sublevel
                    if (name === 'values') {
                        this.getValueLog.push({ key });
                    }
                    const v = schemaMap.get(fullKey);
                    return v === undefined ? undefined : deepClone(v);
                },
                put: async (key, value) => {
                    const fullKey = prefix + key;
                    schemaMap.set(fullKey, deepClone(value));
                },
                del: async (key) => {
                    const fullKey = prefix + key;
                    schemaMap.delete(fullKey);
                },
                // Every value is stored inline here, so no row is a dropped stub.
                droppedStub: async () => undefined,
                putOp: (key, value) => {
                    return { type: 'put', sublevel, key, value };
                },
                delOp: (key) => {
                    return { type: 'del', sublevel, key };
                },
                keys: async function* () {
                    for (const k of schemaMap.keys()) {
                        if (k.startsWith(prefix)) {
                            yield k.substring(prefix.length);
                        }
                    }
                },
                // Range reads, as the real sublevel serves them (used by the
                // Journal's range-stub lookups).
                entries: async function* (options = {}) {
                    const inside = (k) =>
                        (options.gte === undefined || k >= options.gte) &&
                        (options.gt === undefined || k > options.gt) &&
                        (options.lte === undefined || k <= options.lte) &&
                        (options.lt === undefined || k < options.lt);
                    const found = [...schemaMap.keys()]
                        .filter((k) => k.startsWith(prefix))
                        .map((k) => k.substring(prefix.length))
                        .filter(inside)
                        .sort();
                    if (options.reverse === true) found.reverse();
                    const limit = options.limit === undefined || options.limit < 0 ? found.length : options.limit;
                    for (const k of found.slice(0, limit)) {
                        yield [k, schemaMap.get(prefix + k)];
                    }
                },
                clear: async () => {
                    const toDelete = [];
                    for (const k of schemaMap.keys()) {
                        if (k.startsWith(prefix)) {
                            toDelete.push(k);
                        }
                    }
                    for (const k of toDelete) {
                        schemaMap.delete(k);
                    }
                },
            };
            return sublevel;
        };

        const values = createSublevel('values');
        const freshness = createSublevel('freshness');
        const valid = createSublevel('valid');
        const timestamps = createSublevel('timestamps');
        const global = createSublevel('global');
        const journal = createSublevel('journal');

        return {
            values,
            freshness,
            valid,
            timestamps,
            global,
            journal,
            batch: async (operations) => {
                // Track batch calls - use this to access current array
                this.batchLog.push({ ops: deepClone(operations.map(op => ({
                    type: op.type,
                    key: op.key,
                    value: op.value
                }))) });

                // Atomic application of batch operations
                for (const op of operations) {
                    if (op.type === 'put') {
                        await op.sublevel.put(op.key, op.value);
                    } else if (op.type === 'del') {
                        await op.sublevel.del(op.key);
                    }
                }
            },
        };
    }

    async *listSchemas() {
        for (const key of this.schemas.keys()) {
            yield key;
        }
    }

    // Backward compatibility for tests that access root level
    async put(key, value) {
        if (this.closed) throw new Error("DatabaseClosed");
        this.putLog.push({ key, value });
        this.root.set(key, deepClone(value));
    }

    async get(key) {
        if (this.closed) throw new Error("DatabaseClosed");
        const v = this.root.get(key);
        return v === undefined ? undefined : deepClone(v);
    }

    async keys(prefix) {
        if (this.closed) throw new Error("DatabaseClosed");
        const res = [];
        for (const k of this.root.keys()) {
            if (!prefix || k.startsWith(prefix)) res.push(k);
        }
        return res;
    }

    async batch(ops) {
        if (this.closed) throw new Error("DatabaseClosed");
        this.batchLog.push({ ops: deepClone(ops) });

        // atomic apply
        for (const op of ops) {
            if (op.type === "put") {
                this.root.set(op.key, deepClone(op.value));
            } else if (op.type === "del") {
                this.root.delete(op.key);
            } else throw new Error(`UnknownBatchOp:${String(op.type)}`);
        }
    }

    async close() {
        this.closed = true;
    }

    resetLogs() {
        this.batchLog = [];
        this.putLog = [];
        this.getValueLog = [];
    }

    /**
     * Helper to corrupt database by deleting a value from all schemas (for testing).
     * This simulates database corruption where the value is deleted but freshness remains.
     * @param {string} key - The key to delete (will be converted to JSON format)
     */
    async corruptByDeletingValue(key) {
        const jsonKey = toJsonKey(key);

        // Delete from all schemas
        for (const schemaMap of this.schemas.values()) {
            schemaMap.delete('values:' + jsonKey);
        }
    }

    /**
     * Helper to seed a schema storage directly (for testing seeded databases).
     * This bypasses normal indexing to simulate partially-seeded databases.
     * @param {string} sublevel - The sublevel name ('values', 'freshness', 'valid')
     * @param {string} key - The key
     * @param {any} value - The value
     */
    async seedSchemaStorage(sublevel, key, value) {
        const schemaKey = DEFAULT_SCHEMA_KEY;
        if (!this.schemas.has(schemaKey)) {
            this.schemas.set(schemaKey, new Map());
        }
        const schemaMap = this.schemas.get(schemaKey);
        const fullKey = `${sublevel}:${key}`;
        schemaMap.set(fullKey, deepClone(value));
    }
}

function deepClone(x) {
    // Good enough for JSON-like DatabaseValue.
    return x === undefined ? undefined : JSON.parse(JSON.stringify(x));
}

const testCapabilities = getMockedRootCapabilities();

/** Helper to build a graph and assert it "looks like" a IncrementalGraph. */
async function buildGraph(db, nodeDefs) {
    const g = await createIncrementalGraph(testCapabilities, db, nodeDefs);
    expect(isIncrementalGraph(g)).toBe(true);
    expect(typeof g.pull).toBe("function");
    expect(typeof g.invalidate).toBe("function");
    return g;
}

/** Helper to create a computor with a call counter. */
function countedComputor(name, fn) {
    const counter = { name, calls: 0, args: [] };
    const computor = async (inputs, oldValue, bindings) => {
        counter.calls += 1;
        counter.args.push({
            inputs: deepClone(inputs),
            oldValue: deepClone(oldValue),
            bindings: deepClone(bindings),
        });
        return fn(inputs, oldValue, bindings);
    };
    return { computor, counter };
}

describe("IncrementalGraph Conformance: module surface", () => {
    test("exports required symbols", () => {
        expect(typeof createIncrementalGraph).toBe("function");
        expect(typeof isIncrementalGraph).toBe("function");
        expect(typeof makeUnchanged).toBe("function");
        expect(typeof isUnchanged).toBe("function");
    });

    test("Unchanged sentinel round-trip via isUnchanged", () => {
        const u = makeUnchanged();
        expect(isUnchanged(u)).toBe(true);
        expect(isUnchanged(undefined)).toBe(false);
        expect(isUnchanged(null)).toBe(false);
        expect(isUnchanged(0)).toBe(false);
        expect(isUnchanged("Unchanged")).toBe(false);
        expect(isUnchanged({})).toBe(false);
    });
});

describe("Schema validation (construction-time errors)", () => {
    test("throws InvalidExpressionError for invalid schema expression syntax", async () => {
        const db = new InMemoryDatabase();
        await expect(
            createIncrementalGraph(testCapabilities, db, [
                {
                    output: "bad(",
                    inputs: [],
                    computor: async () => textComputedValue("ok"),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ])
        ).rejects.toThrow();
        try {
            await createIncrementalGraph(testCapabilities, db, [
                {
                    output: "bad(",
                    inputs: [],
                    computor: async () => textComputedValue("ok"),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ]);
        } catch (e) {
            expectOneOfNames(e, ["InvalidExpressionError"]);
            expectHasOwn(e, "expression");
        }
    });

    test("throws InvalidSchemaError for duplicate variable names in output", async () => {
        const db = new InMemoryDatabase();
        let error;
        try {
            await createIncrementalGraph(testCapabilities, db, [
                {
                    output: "event(a, b, c, b, d)",
                    inputs: [],
                    computor: async () => textComputedValue("ok"),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ]);
        } catch (e) {
            error = e;
        }
        expect(error).toBeTruthy();
        expectOneOfNames(error, ["InvalidSchemaError"]);
        expect(error.message).toMatch(/Duplicate variable 'b'/);
    });

    test("throws InvalidSchemaError for duplicate variable names in input", async () => {
        const db = new InMemoryDatabase();
        let error;
        try {
            await createIncrementalGraph(testCapabilities, db, [
                {
                    output: "derived(x, y)",
                    inputs: ["source(x, z, x)"],
                    computor: async () => textComputedValue("ok"),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ]);
        } catch (e) {
            error = e;
        }
        expect(error).toBeTruthy();
        expectOneOfNames(error, ["InvalidSchemaError"]);
        expect(error.message).toMatch(/Duplicate variable 'x'/);
    });

    test("throws InvalidSchemaError when output variables do not cover input variables", async () => {
        const db = new InMemoryDatabase();
        await expect(
            createIncrementalGraph(testCapabilities, db, [
                {
                    output: "derived_event()",
                    inputs: ["event_context(e)"],
                    computor: async () => textComputedValue("ok"),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ])
        ).rejects.toThrow();
        try {
            await createIncrementalGraph(testCapabilities, db, [
                {
                    output: "derived_event()",
                    inputs: ["event_context(e)"],
                    computor: async () => textComputedValue("ok"),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ]);
        } catch (e) {
            expectOneOfNames(e, ["InvalidSchemaError"]);
            expectHasOwn(e, "schemaPattern");
        }
    });

    test("throws SchemaOverlapError for trivially overlapping patterns node(x) vs node(y)", async () => {
        const db = new InMemoryDatabase();
        let error;
        try {
            await createIncrementalGraph(testCapabilities, db, [
                {
                    output: "node(x)",
                    inputs: [],
                    computor: async () => numberComputedValue(1),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
                {
                    output: "node(y)",
                    inputs: [],
                    computor: async () => numberComputedValue(2),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ]);
        } catch (e) {
            error = e;
        }
        expect(error).toBeDefined();
        expectOneOfNames(error, ["SchemaOverlapError"]);
        expectHasOwn(error, "patterns");
        expect(Array.isArray(error.patterns)).toBe(true);
    });

    test("throws SchemaCycleError for a <-> b cycle", async () => {
        const db = new InMemoryDatabase();
        await expect(
            createIncrementalGraph(testCapabilities, db, [
                {
                    output: "a",
                    inputs: ["b"],
                    computor: async ([_b]) => textComputedValue("aFrom"),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
                {
                    output: "b",
                    inputs: ["a"],
                    computor: async ([_a]) => textComputedValue("bFrom"),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ])
        ).rejects.toThrow();
        try {
            await createIncrementalGraph(testCapabilities, db, [
                {
                    output: "a",
                    inputs: ["b"],
                    computor: async ([_b]) => textComputedValue("aFrom"),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
                {
                    output: "b",
                    inputs: ["a"],
                    computor: async ([_a]) => textComputedValue("bFrom"),
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ]);
        } catch (e) {
            expectOneOfNames(e, ["SchemaCycleError"]);
            expectHasOwn(e, "cycle");
        }
    });

    test("throws SchemaCycleError for parameterized cycle f(x)->g(x)->f(x)", async () => {
        const db = new InMemoryDatabase();
        await expect(
            createIncrementalGraph(testCapabilities, db, [
                {
                    output: "f(x)",
                    inputs: ["g(x)"],
                    computor: async ([g]) => g,
                    isDeterministic: true,
                    hasSideEffects: false,
                },
                {
                    output: "g(x)",
                    inputs: ["f(x)"],
                    computor: async ([f]) => f,
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ])
        ).rejects.toThrow();
        try {
            await createIncrementalGraph(testCapabilities, db, [
                {
                    output: "f(x)",
                    inputs: ["g(x)"],
                    computor: async ([g]) => g,
                    isDeterministic: true,
                    hasSideEffects: false,
                },
                {
                    output: "g(x)",
                    inputs: ["f(x)"],
                    computor: async ([f]) => f,
                    isDeterministic: true,
                    hasSideEffects: false,
                },
            ]);
        } catch (e) {
            expectOneOfNames(e, ["SchemaCycleError"]);
        }
    });

    test("throws InvalidSchemaError for bad arity", async () => {
        const db = new InMemoryDatabase();

        function unoptimizedComputor(name) {
            return countedComputor(name, async ([x]) => {
                if (x === undefined) {
                    return textComputedValue(name + "()");
                } else {
                    return textComputedValue(name + "(" + x.description + ")");
                }
            });
        }
        const aC = unoptimizedComputor("a");
        const bC = unoptimizedComputor("b");

        // Should throw because b(x) expects one argument but a(x) provides none.
        await expect(buildGraph(db, [
            { output: "a(x)", inputs: [], computor: aC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "b(x)", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
        ])).rejects.toThrow(/arguments/);
    });
});

describe("Expression parsing & canonicalization at API boundaries", () => {
    test("rejects compound expressions", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            {
                output: "id(n)",
                inputs: [],
                computor: async (_i, _o, b) => textComputedValue(String(b[0])),
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        await expect(g.pull("id(1,2)")).rejects.toMatchObject({
            name: "InvalidNodeNameError",
        });
    });

    test("rejects abstract expressions", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            {
                output: "id(n)",
                inputs: [],
                computor: async (_i, _o, b) => textComputedValue(String(b[0])),
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        await expect(g.pull("id(x)")).rejects.toMatchObject({
            name: "SchemaPatternNotAllowedError",
        });
    });

    test("rejects bracketed atoms", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            {
                output: "id()",
                inputs: [],
                computor: async (_i, _o, b) => textComputedValue(String(b[0])),
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        await expect(g.pull("id()")).rejects.toMatchObject({
            name: "SchemaPatternNotAllowedError",
        });
    });
});

describe("pull/set concrete-ness & node existence errors", () => {
    test("pull rejects non-concrete nodeName (free variables) with NonConcreteNodeError", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            {
                output: "event_context(e)",
                inputs: [],
                computor: async () => textComputedValue("ok"),
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        // In the new API, "event_context(e)" is a schema pattern with variables
        // The public API rejects schema patterns, throwing SchemaPatternNotAllowedError
        await expect(g.pull("event_context(e)")).rejects.toMatchObject({
            name: "SchemaPatternNotAllowedError",
        });
    });

    test("invalidate rejects non-concrete nodeName (free variables) with NonConcreteNodeError", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            {
                output: "event_context(e)",
                inputs: [],
                computor: async () => textComputedValue("ok"),
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        // In the new API, "event_context(e)" is a schema pattern with variables
        // The public API rejects schema patterns, throwing SchemaPatternNotAllowedError
        await expect(g.invalidate("event_context(e)")).rejects.toMatchObject(
            {
                name: "SchemaPatternNotAllowedError",
            }
        );
    });

    test("pull rejects invalid node names with InvalidNodeNameError", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            { output: "a", inputs: [], computor: async () => numberComputedValue(1), isDeterministic: true, hasSideEffects: false },
        ]);

        await expect(g.pull("invalid-name")).rejects.toMatchObject({
            name: "InvalidNodeNameError",
        });
    });

    test("invalidate rejects invalid node names with InvalidNodeNameError", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            { output: "a", inputs: [], computor: async () => numberComputedValue(1), isDeterministic: true, hasSideEffects: false },
        ]);

        await expect(g.invalidate("invalid-name")).rejects.toMatchObject({
            name: "InvalidNodeNameError",
        });
    });

    test("pull unknown concrete node throws InvalidNodeError", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            { output: "a", inputs: [], computor: async () => numberComputedValue(1), isDeterministic: true, hasSideEffects: false },
        ]);

        await expect(g.pull("does_not_exist")).rejects.toMatchObject({
            name: "InvalidNodeError",
        });
    });

    test("invalidate unknown concrete node throws InvalidNodeError", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            { output: "a", inputs: [], computor: async () => numberComputedValue(1), isDeterministic: true, hasSideEffects: false },
        ]);

        await expect(g.invalidate("does_not_exist")).rejects.toMatchObject({
            name: "InvalidNodeError",
        });
    });

    test("invalidate on non-source node works correctly", async () => {
        const db = new InMemoryDatabase();
        
        const aCell = { value: numberComputedValue(0) };
        
        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            {
                output: "b",
                inputs: ["a"],
                computor: async ([a]) => (numberComputedValue(a.value + 1)),
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        // First, materialize the nodes
        aCell.value = numberComputedValue(5);
        await g.invalidate("a");
        const b1 = await g.pull("b");
        expect(b1).toEqual({ type: "calories", value: 6 });
        
        // Verify b is up-to-date
        await expect(g.getFreshness("b")).resolves.toBe("up-to-date");
        
        // Now invalidate b directly (non-source node)
        await g.invalidate("b");
        
        // b should now be potentially-outdated
        await expect(g.getFreshness("b")).resolves.toBe("potentially-outdated");
        
        // Pulling b should recompute it
        const b2 = await g.pull("b");
        expect(b2).toEqual({ type: "calories", value: 6 });
    });
});

describe("Basic operational semantics: invalidate/pull, caching, invalidation", () => {
    test("linear chain A->B->C computes correctly", async () => {
        const db = new InMemoryDatabase();

        const bC = countedComputor("b", async ([a]) => (numberComputedValue(a.value + 1)));
        const cC = countedComputor("c", async ([b]) => (numberComputedValue(b.value + 1)));

        // External state cell for source node "a"
        const aCell = { value: numberComputedValue(0) };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c", inputs: ["b"], computor: cC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        aCell.value = numberComputedValue(10);
        await g.invalidate("a");
        const c = await g.pull("c");
        expect(c).toEqual({ type: "calories", value: 12 });
        expect(bC.counter.calls).toBe(1);
        expect(cC.counter.calls).toBe(1);
    });

    test("second pull of same node is cached (no recomputation when up-to-date)", async () => {
        const db = new InMemoryDatabase();

        const bC = countedComputor("b", async ([a]) => (numberComputedValue(a.value + 1)));

        // External state cell for source node "a"
        const aCell = { value: numberComputedValue(0) };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        aCell.value = numberComputedValue(1);
        await g.invalidate("a");
        const b1 = await g.pull("b");
        const b2 = await g.pull("b");
        expect(b1).toEqual({ type: "calories", value: 2 });
        expect(b2).toEqual({ type: "calories", value: 2 });

        // Must not recompute b on second pull (expected efficiency behavior; also implied by freshness caching)
        expect(bC.counter.calls).toBe(1);
    });

    test("invalidate invalidates dependents so next pull recomputes", async () => {
        const db = new InMemoryDatabase();

        const bC = countedComputor("b", async ([a]) => (numberComputedValue(a.value + 1)));

        // External state cell for source node "a"
        const aCell = { value: numberComputedValue(0) };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        aCell.value = numberComputedValue(1);
        await g.invalidate("a");
        await g.pull("b");
        expect(bC.counter.calls).toBe(1);

        aCell.value = numberComputedValue(5);
        await g.invalidate("a");
        const b2 = await g.pull("b");
        expect(b2).toEqual({ type: "calories", value: 6 });
        expect(bC.counter.calls).toBe(2);
    });

    test("invalidate uses a single atomic database.batch()", async () => {
        const db = new InMemoryDatabase();

        // External state cell for source node "a"
        const aCell = { value: numberComputedValue(0) };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        aCell.value = numberComputedValue(123);
        await g.pull("a");
        db.resetLogs();
        await g.invalidate("a");
        expect(db.batchLog.length).toBe(1);
    });

    test("order preservation", async () => {
        const db = new InMemoryDatabase();

        const bC = countedComputor("b", async ([a]) => textComputedValue("b(" + a.description + ")"));
        const cC = countedComputor("c", async ([b]) => textComputedValue("c(" + b.description + ")"));

        // External state cell for source node "a"
        const aCell = { value: textComputedValue("a()") };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c", inputs: ["b"], computor: cC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        aCell.value = textComputedValue("a()");
        await g.invalidate("a");
        const c = await g.pull("c");
        expect(c).toEqual({ type: "entry_description", description: "c(b(a()))" });
        expect(bC.counter.calls).toBe(1);
        expect(cC.counter.calls).toBe(1);
    });

    test("outdated propagation", async () => {
        const db = new InMemoryDatabase();

        const bC = countedComputor("b", async ([a]) => textComputedValue("b(" + a.description + ")"));
        const cC = countedComputor("c", async ([b]) => textComputedValue("c(" + b.description + ")"));

        // External state cell for source node "a"
        const aCell = { value: textComputedValue("a()") };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c", inputs: ["b"], computor: cC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        await expect(g.getFreshness("a")).resolves.toBeUndefined();
        await expect(g.getFreshness("b")).resolves.toBeUndefined();
        await expect(g.getFreshness("c")).resolves.toBeUndefined();

        aCell.value = textComputedValue("a()");
        await g.pull("a");
        await g.invalidate("a");

        await expect(g.getFreshness("a")).resolves.toBe("potentially-outdated");
        await expect(g.getFreshness("b")).resolves.toBeUndefined();
        await expect(g.getFreshness("c")).resolves.toBeUndefined();

        const c = await g.pull("c");
        expect(c).toEqual({ type: "entry_description", description: "c(b(a()))" });
        expect(bC.counter.calls).toBe(1);
        expect(cC.counter.calls).toBe(1);

        await expect(g.getFreshness("a")).resolves.toBe("up-to-date");
        await expect(g.getFreshness("b")).resolves.toBe("up-to-date");
        await expect(g.getFreshness("c")).resolves.toBe("up-to-date");

        aCell.value = textComputedValue("a()");
        await g.invalidate("a");

        await expect(g.getFreshness("a")).resolves.toBe("potentially-outdated");
        await expect(g.getFreshness("b")).resolves.toBe(
            "potentially-outdated"
        );
        await expect(g.getFreshness("c")).resolves.toBe(
            "potentially-outdated"
        );

        const b = await g.pull("b");
        expect(b).toEqual({ type: "entry_description", description: "b(a())" });
        expect(bC.counter.calls).toBe(2); // one recompute
        expect(cC.counter.calls).toBe(1); // no recompute yet

        await expect(g.getFreshness("a")).resolves.toBe("up-to-date");
        await expect(g.getFreshness("b")).resolves.toBe("up-to-date");
        // Must still be potentially-outdated because c not recomputed yet.
        await expect(g.getFreshness("c")).resolves.toBe(
            "potentially-outdated"
        );
    });

    test("unchanged optimization", async () => {
        // Note that the only difference vs the "outdated propagation" test above
        // is that b's computor returns makeUnchanged() if a did not change.
        // But the freshness propagation behavior must be the same.
        const db = new InMemoryDatabase();

        const bC = countedComputor("b", async ([a], oldValue) => {
            if (oldValue) {
                return makeUnchanged();
            } else {
                return textComputedValue("b(" + a.description + ")");
            }
        });
        const cC = countedComputor("c", async ([b]) =>
            textComputedValue("c(" + b.description + ")"));

        // External state cell for source node "a"
        const aCell = { value: textComputedValue("a()") };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c", inputs: ["b"], computor: cC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        await expect(g.getFreshness("a")).resolves.toBeUndefined();
        await expect(g.getFreshness("b")).resolves.toBeUndefined();
        await expect(g.getFreshness("c")).resolves.toBeUndefined();

        aCell.value = textComputedValue("a()");
        await g.pull("a");
        await g.invalidate("a");

        await expect(g.getFreshness("a")).resolves.toBe("potentially-outdated");
        await expect(g.getFreshness("b")).resolves.toBeUndefined();
        await expect(g.getFreshness("c")).resolves.toBeUndefined();

        const c = await g.pull("c");
        expect(c).toEqual({ type: "entry_description", description: "c(b(a()))" });
        expect(bC.counter.calls).toBe(1);
        expect(cC.counter.calls).toBe(1);

        await expect(g.getFreshness("a")).resolves.toBe("up-to-date");
        await expect(g.getFreshness("b")).resolves.toBe("up-to-date");
        await expect(g.getFreshness("c")).resolves.toBe("up-to-date");

        aCell.value = textComputedValue("a()");
        await g.invalidate("a");
        await g.pull("a");

        await expect(g.getFreshness("a")).resolves.toBe("up-to-date");
        await expect(g.getFreshness("b")).resolves.toBe(
            "potentially-outdated"
        );
        await expect(g.getFreshness("c")).resolves.toBe(
            "potentially-outdated"
        );

        const b = await g.pull("b");
        expect(b).toEqual({ type: "entry_description", description: "b(a())" });
        expect(bC.counter.calls).toBe(2); // one recompute
        expect(cC.counter.calls).toBe(1); // no recompute yet

        await expect(g.getFreshness("a")).resolves.toBe("up-to-date");
        await expect(g.getFreshness("b")).resolves.toBe("up-to-date");
        // Must still be potentially-outdated because c not recomputed yet.
        await expect(g.getFreshness("c")).resolves.toBe(
            "potentially-outdated"
        );
    });

    test("unchanged optimization long", async () => {
        const db = new InMemoryDatabase();

        function unoptimizedComputor(name) {
            return countedComputor(name, async ([x]) =>
                textComputedValue(name + "(" + x.description + ")"));
        }
        function optimizedComputor(name) {
            return countedComputor(name, async ([x], oldValue) => {
                const ret = textComputedValue(name + "(" + x.description + ")");
                if (JSON.stringify(oldValue) === JSON.stringify(ret)) {
                    return makeUnchanged();
                } else {
                    return ret;
                }
            });
        }

        function nc(fun) {
            return fun.counter.calls;
        }

        async function fr(nodeName) {
            return g.getFreshness(nodeName);
        }

        const aC = unoptimizedComputor("a");
        const bC = unoptimizedComputor("b");
        const cC = optimizedComputor("c");
        const dC = unoptimizedComputor("d");
        const eC = unoptimizedComputor("e");

        const aCell = { value: textComputedValue("a()") };

        const g = await buildGraph(db, [
            { output: "a", inputs: [], computor: async () => aCell.value, isDeterministic: true, hasSideEffects: false },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c", inputs: ["b"], computor: cC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "d", inputs: ["c"], computor: dC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "e", inputs: ["d"], computor: eC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        expect(nc(aC)).toBe(0);
        expect(nc(bC)).toBe(0);
        expect(nc(cC)).toBe(0);
        expect(nc(dC)).toBe(0);
        expect(nc(eC)).toBe(0);

        await expect(fr("a")).resolves.toBeUndefined();
        await expect(fr("b")).resolves.toBeUndefined();
        await expect(fr("c")).resolves.toBeUndefined();
        await expect(fr("d")).resolves.toBeUndefined();
        await expect(fr("e")).resolves.toBeUndefined();

        aCell.value = textComputedValue("a()");
        await g.invalidate("a");
        await g.pull("a");

        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBeUndefined();
        await expect(fr("c")).resolves.toBeUndefined();
        await expect(fr("d")).resolves.toBeUndefined();
        await expect(fr("e")).resolves.toBeUndefined();

        const c = await g.pull("c");
        expect(c).toEqual({ type: "entry_description", description: "c(b(a()))" });

        expect(nc(aC)).toBe(0);
        expect(nc(bC)).toBe(1);
        expect(nc(cC)).toBe(1);
        expect(nc(dC)).toBe(0);
        expect(nc(eC)).toBe(0);

        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBe("up-to-date");
        await expect(fr("c")).resolves.toBe("up-to-date");
        await expect(fr("d")).resolves.toBeUndefined();
        await expect(fr("e")).resolves.toBeUndefined();

        aCell.value = textComputedValue("a()");
        await g.invalidate("a");

        await g.pull("a");
        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBe("potentially-outdated");
        await expect(fr("c")).resolves.toBe("potentially-outdated");
        await expect(fr("d")).resolves.toBeUndefined();
        await expect(fr("e")).resolves.toBeUndefined();

        const b = await g.pull("b");
        expect(b).toEqual({ type: "entry_description", description: "b(a())" });

        expect(nc(aC)).toBe(0);
        expect(nc(bC)).toBe(2); // one recompute
        expect(nc(cC)).toBe(1); // no recompute yet
        expect(nc(dC)).toBe(0);
        expect(nc(eC)).toBe(0);

        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBe("up-to-date");
        await expect(fr("c")).resolves.toBe("potentially-outdated");
        await expect(fr("d")).resolves.toBeUndefined();
        await expect(fr("e")).resolves.toBeUndefined();
    });

    test("unchanged optimization long with skips", async () => {
        const db = new InMemoryDatabase();

        function unoptimizedComputor(name) {
            return countedComputor(name, async ([x]) =>
                textComputedValue(name + "(" + x.description + ")"));
        }
        function optimizedComputor(name) {
            return countedComputor(name, async ([x], oldValue) => {
                const ret = textComputedValue(name + "(" + x.description + ")");
                if (JSON.stringify(oldValue) === JSON.stringify(ret)) {
                    return makeUnchanged();
                } else {
                    return ret;
                }
            });
        }

        function nc(fun) {
            return fun.counter.calls;
        }

        async function fr(nodeName) {
            return g.getFreshness(nodeName);
        }

        const aC = unoptimizedComputor("a");
        const bC = unoptimizedComputor("b");
        const cC = optimizedComputor("c");
        const dC = unoptimizedComputor("d");
        const eC = unoptimizedComputor("e");

        const aCell = { value: textComputedValue("a()") };

        const g = await buildGraph(db, [
            { output: "a", inputs: [], computor: async () => aCell.value, isDeterministic: true, hasSideEffects: false },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c", inputs: ["b"], computor: cC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "d", inputs: ["c"], computor: dC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "e", inputs: ["d"], computor: eC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        expect(nc(aC)).toBe(0);
        expect(nc(bC)).toBe(0);
        expect(nc(cC)).toBe(0);
        expect(nc(dC)).toBe(0);
        expect(nc(eC)).toBe(0);

        await expect(fr("a")).resolves.toBeUndefined();
        await expect(fr("b")).resolves.toBeUndefined();
        await expect(fr("c")).resolves.toBeUndefined();
        await expect(fr("d")).resolves.toBeUndefined();
        await expect(fr("e")).resolves.toBeUndefined();

        aCell.value = textComputedValue("a()");
        await g.invalidate("a");
        await g.pull("a");

        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBeUndefined();
        await expect(fr("c")).resolves.toBeUndefined();
        await expect(fr("d")).resolves.toBeUndefined();
        await expect(fr("e")).resolves.toBeUndefined();

        const c = await g.pull("c");
        expect(c).toEqual({ type: "entry_description", description: "c(b(a()))" });

        expect(nc(aC)).toBe(0);
        expect(nc(bC)).toBe(1);
        expect(nc(cC)).toBe(1);
        expect(nc(dC)).toBe(0);
        expect(nc(eC)).toBe(0);

        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBe("up-to-date");
        await expect(fr("c")).resolves.toBe("up-to-date");
        await expect(fr("d")).resolves.toBeUndefined();
        await expect(fr("e")).resolves.toBeUndefined();

        aCell.value = textComputedValue("a()");
        await g.invalidate("a");
        await g.pull("a");

        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBe("potentially-outdated");
        await expect(fr("c")).resolves.toBe("potentially-outdated");
        await expect(fr("d")).resolves.toBeUndefined();
        await expect(fr("e")).resolves.toBeUndefined();

        const b = await g.pull("b");
        expect(b).toEqual({ type: "entry_description", description: "b(a())" });

        expect(nc(aC)).toBe(0);
        expect(nc(bC)).toBe(2); // one recompute
        expect(nc(cC)).toBe(1); // no recompute yet
        expect(nc(dC)).toBe(0);
        expect(nc(eC)).toBe(0);

        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBe("up-to-date");
        await expect(fr("c")).resolves.toBe("potentially-outdated");
        await expect(fr("d")).resolves.toBeUndefined();
        await expect(fr("e")).resolves.toBeUndefined();

        const e1 = await g.pull("e");
        expect(e1).toEqual({ type: "entry_description", description: "e(d(c(b(a()))))" });

        expect(nc(aC)).toBe(0);
        expect(nc(bC)).toBe(2); // one recompute
        expect(nc(cC)).toBe(2); // no recompute yet
        expect(nc(dC)).toBe(1);
        expect(nc(eC)).toBe(1);

        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBe("up-to-date");
        await expect(fr("c")).resolves.toBe("up-to-date");
        await expect(fr("d")).resolves.toBe("up-to-date");
        await expect(fr("e")).resolves.toBe("up-to-date");

        aCell.value = textComputedValue("a()");
        await g.invalidate("a");

        await g.pull("a");
        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBe("potentially-outdated");
        await expect(fr("c")).resolves.toBe("potentially-outdated");
        await expect(fr("d")).resolves.toBe("potentially-outdated");
        await expect(fr("e")).resolves.toBe("potentially-outdated");

        const e2 = await g.pull("e");
        expect(e2).toEqual({ type: "entry_description", description: "e(d(c(b(a()))))" });

        expect(nc(aC)).toBe(0);
        expect(nc(bC)).toBe(3); // one recompute
        expect(nc(cC)).toBe(3); // one recompute
        expect(nc(dC)).toBe(1); // no recompute because c unchanged
        expect(nc(eC)).toBe(1); // no recompute because d unchanged

        await expect(fr("a")).resolves.toBe("up-to-date");
        await expect(fr("b")).resolves.toBe("up-to-date");
        await expect(fr("c")).resolves.toBe("up-to-date");
        await expect(fr("d")).resolves.toBe("up-to-date");
        await expect(fr("e")).resolves.toBe("up-to-date");
    });
});

describe("P3: computor invoked at most once per node per top-level pull (diamond graph)", () => {
    test("diamond A -> (B,C) -> D calls each computor once", async () => {
        const db = new InMemoryDatabase();

        const bC = countedComputor("b", async ([a]) => (numberComputedValue(a.value + 1)));
        const cC = countedComputor("c", async ([a]) => numberComputedValue(a.value + 2));
        const dC = countedComputor("d", async ([b, c]) => numberComputedValue(b.value + c.value));

        const aCell = { value: numberComputedValue(0) };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c", inputs: ["a"], computor: cC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "d", inputs: ["b", "c"], computor: dC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        aCell.value = numberComputedValue(10);
        await g.invalidate("a");
        const out = await g.pull("d");
        expect(out).toEqual({ type: "calories", value: 10 + 1 + (10 + 2) });

        expect(bC.counter.calls).toBe(1);
        expect(cC.counter.calls).toBe(1);
        expect(dC.counter.calls).toBe(1);
    });

    test("same node required twice in inputs still must not cause double computor invocation (if implementation dedupes)", async () => {
        const db = new InMemoryDatabase();

        const bC = countedComputor("b", async ([a]) => (numberComputedValue(a.value + 1)));
        const dC = countedComputor("d", async ([b1, b2]) =>
            numberComputedValue(b1.value + b2.value));

        const aCell = { value: numberComputedValue(0) };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
            // duplicate dependency path: inputs list literally repeats "b"
            { output: "d", inputs: ["b", "b"], computor: dC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        aCell.value = numberComputedValue(10);
        await g.invalidate("a");
        const out = await g.pull("d");
        expect(out).toEqual({ type: "calories", value: 10 + 1 + (10 + 1) });

        // P3: "A node's computor MUST be invoked at most once per pull operation,
        // even if the node appears in multiple dependency paths."
        expect(bC.counter.calls).toBe(1);
        expect(dC.counter.calls).toBe(1);
    });
});

describe("Unchanged semantics (observable storage behavior)", () => {
    test("when computor returns Unchanged, stored value is not overwritten", async () => {
        const db = new InMemoryDatabase();

        const bC = countedComputor("b", async (_inputs, oldValue) => {
            if (!oldValue) return numberComputedValue(1);
            return makeUnchanged();
        });

        const aCell = { value: numberComputedValue(0) };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "b", inputs: ["a"], computor: bC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        aCell.value = numberComputedValue(0);
        await g.invalidate("a");

        db.resetLogs();
        const v1 = await g.pull("b");
        expect(v1).toEqual({ type: "calories", value: 1 });

        // pull again: computor returns Unchanged, value must remain {v:1} and no put to value key "b" should occur.
        db.resetLogs();
        const v2 = await g.pull("b");
        expect(v2).toEqual({ type: "calories", value: 1 });

        // Search logs for a write to key "b" on second pull
        const wroteB =
            db.putLog.some((p) => p.key === "b") ||
            db.batchLog.some((b) =>
                b.ops.some((op) => op.type === "put" && op.key === "b")
            );
        expect(wroteB).toBe(false);
    });

    test("Unchanged does not leak as return value (pull returns DatabaseValue, not sentinel)", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            {
                output: "x",
                inputs: [],
                computor: async (_i, old) =>
                    old ? makeUnchanged() : textComputedValue("ok"),
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        const a = await g.pull("x");
        expect(a).toEqual({ type: "entry_description", description: "ok" });

        const b = await g.pull("x");
        expect(isUnchanged(b)).toBe(false);
        expect(b).toEqual({ type: "entry_description", description: "ok" });
    });
});

describe("Inspection interface", () => {
    test("getFreshness and listMaterializedNodes behave correctly", async () => {
        const db = new InMemoryDatabase();

        const aCell = { value: numberComputedValue(0) };

        const g = await buildGraph(db, [
            {
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            {
                output: "b",
                inputs: ["a"],
                computor: async ([a]) => (numberComputedValue(a.value + 1)),
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        // missing before materialization
        const f0 = await g.getFreshness("b");
        expect([undefined, "up-to-date", "potentially-outdated"]).toContain(f0);

        aCell.value = numberComputedValue(1);
        await g.invalidate("a");
        await g.pull("b");

        const list = await g.listMaterializedNodes();
        expect(Array.isArray(list)).toBe(true);
        expect(list).toContainEqual(["a", []]);
        expect(list).toContainEqual(["b", []]);

        const fb = await g.getFreshness("b");
        expect(fb).toBe("up-to-date");
    });

    test("pull() on source node materializes it and invalidate() preserves materialization", async () => {
        const db = new InMemoryDatabase();
        const sourceCell = { value: numberComputedValue(0) };
        const g = await buildGraph(db, [
            {
                output: "source",
                inputs: [],
                computor: async () => sourceCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        // Initially empty
        const list0 = await g.listMaterializedNodes();
        expect(list0).not.toContainEqual(["source", []]);

        // Pull materializes source.
        sourceCell.value = numberComputedValue(42);
        await g.pull("source");

        const list1 = await g.listMaterializedNodes();
        expect(list1).toContainEqual(["source", []]);

        // Invalidate must only change freshness, not materialization.
        await g.invalidate("source");

        const list2 = await g.listMaterializedNodes();
        expect(list2).toContainEqual(["source", []]);

        // Also verify that the node is persisted in storage (value survives invalidation)
        // This is important for restart resilience
        const storage = makeSemanticStorage(g);
        let storedValue;
        await storage.withBatch(async (batch) => {
            storedValue = await batch.values.get(toJsonKey("source"));
        });
        expect(storedValue).toEqual({ type: "calories", value: 42 });
    });

    test("pull() on leaf node (inputs=[]) must include it in listMaterializedNodes", async () => {
        const db = new InMemoryDatabase();
        const g = await buildGraph(db, [
            {
                output: "leaf",
                inputs: [],
                computor: async (_i, old) => old || numberComputedValue(0),
                isDeterministic: true,
                hasSideEffects: false,
            },
        ]);

        // Initially empty
        const list0 = await g.listMaterializedNodes();
        expect(list0).not.toContainEqual(["leaf", []]);

        // After pull, leaf must be materialized
        const value = await g.pull("leaf");
        expect(value).toEqual({ type: "calories", value: 0 });

        const list1 = await g.listMaterializedNodes();
        expect(list1).toContainEqual(["leaf", []]);

        // Also verify that the node is persisted in storage
        // This is important for restart resilience
        const storage = makeSemanticStorage(g);
        let freshnessValue;
        await storage.withBatch(async (batch) => {
            freshnessValue = await batch.freshness.get(toJsonKey("leaf"));
        });
        expect(freshnessValue).toBe("up-to-date");
    });
});

// ============================================================================
// EXTENDED CONFORMANCE TEST FAMILIES
// ============================================================================

describe("1. Deep linear chains: freshness should prevent reevaluation", () => {
    test.each([{ k: 3 }, { k: 5 }, { k: 10 }, { k: 30 }])(
        "chain of depth $k: A -> N1 -> ... -> Nk",
        async ({ k }) => {
            const db = new InMemoryDatabase();

            // Build chain A -> N1 -> N2 -> ... -> Nk
            const callCounts = {};
            const nodeDefs = [];

            // Source node A
            const aCell = { value: numberComputedValue(0) };
            nodeDefs.push({
                output: "a",
                inputs: [],
                computor: async () => aCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            });

            // Chain nodes N1 to Nk
            for (let i = 1; i <= k; i++) {
                const prevNode = i === 1 ? "a" : `n${i - 1}`;
                const nodeName = `n${i}`;

                const { computor, counter } = countedComputor(
                    nodeName,
                    async ([prev]) => numberComputedValue(prev.value + 1)
                );

                callCounts[nodeName] = counter;
                nodeDefs.push({
                    output: nodeName,
                    inputs: [prevNode],
                    computor,
                    isDeterministic: true,
                    hasSideEffects: false,
                });
            }

            const g = await buildGraph(db, nodeDefs);

            // First pull: should compute each node exactly once
            aCell.value = numberComputedValue(0);
            await g.invalidate("a");
            const tail = `n${k}`;
            const v1 = await g.pull(tail);
            expect(v1).toEqual({ type: "calories", value: k });

            // Check each node computed once
            for (let i = 1; i <= k; i++) {
                expect(callCounts[`n${i}`].calls).toBe(1);
            }

            // Second pull: should trigger NO recomputation (freshness caching)
            const v2 = await g.pull(tail);
            expect(v2).toEqual({ type: "calories", value: k });

            for (let i = 1; i <= k; i++) {
                expect(callCounts[`n${i}`].calls).toBe(1); // still 1
            }

            // Third pull: should trigger NO recomputation (freshness caching)
            const v3 = await g.pull(tail);
            expect(v3).toEqual({ type: "calories", value: k });

            for (let i = 1; i <= k; i++) {
                expect(callCounts[`n${i}`].calls).toBe(1); // still 1
            }

            // After set(A), pull(tail) should recompute each downstream node exactly once
            aCell.value = numberComputedValue(100);
            await g.invalidate("a");
            const v4 = await g.pull(tail);
            expect(v4).toEqual({ type: "calories", value: 100 + k });

            for (let i = 1; i <= k; i++) {
                expect(callCounts[`n${i}`].calls).toBe(2); // now 2
            }
        }
    );
});

describe("2. Deep reconvergent DAGs: dedupe across multiple levels", () => {
    test("ladder reconvergence: many nodes depend on shared subnode several levels down", async () => {
        const db = new InMemoryDatabase();

        // Structure:
        //   shared -> (b1, b2, b3) -> (c1, c2) -> top
        // where c1 depends on [b1, b2], c2 depends on [b2, b3], top depends on [c1, c2]
        // shared is reached through multiple paths

        const sharedCell = { value: numberComputedValue(1) };
        const sharedC = countedComputor(
            "shared",
            async () => sharedCell.value
        );
        const b1C = countedComputor("b1", async ([s]) => (numberComputedValue(s.value + 1)));
        const b2C = countedComputor("b2", async ([s]) => (numberComputedValue(s.value + 2)));
        const b3C = countedComputor("b3", async ([s]) => (numberComputedValue(s.value + 3)));
        const c1C = countedComputor("c1", async ([b1, b2]) => numberComputedValue(b1.value + b2.value));
        const c2C = countedComputor("c2", async ([b2, b3]) => numberComputedValue(b2.value + b3.value));
        const topC = countedComputor("top", async ([c1, c2]) => numberComputedValue(c1.value + c2.value));

        const g = await buildGraph(db, [
            { output: "shared", inputs: [], computor: sharedC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "b1", inputs: ["shared"], computor: b1C.computor, isDeterministic: true, hasSideEffects: false },
            { output: "b2", inputs: ["shared"], computor: b2C.computor, isDeterministic: true, hasSideEffects: false },
            { output: "b3", inputs: ["shared"], computor: b3C.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c1", inputs: ["b1", "b2"], computor: c1C.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c2", inputs: ["b2", "b3"], computor: c2C.computor, isDeterministic: true, hasSideEffects: false },
            { output: "top", inputs: ["c1", "c2"], computor: topC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        sharedCell.value = numberComputedValue(1);
        await g.invalidate("shared");

        // First pull: each node computed at most once (P3)
        const result = await g.pull("top");
        expect(result).toBeDefined();

        // Note: sharedC.counter.calls is 1 because invalidate() + pull causes computor to execute and read from cell
        expect(sharedC.counter.calls).toBe(1);
        expect(b1C.counter.calls).toBe(1);
        expect(b2C.counter.calls).toBe(1);
        expect(b3C.counter.calls).toBe(1);
        expect(c1C.counter.calls).toBe(1);
        expect(c2C.counter.calls).toBe(1);
        expect(topC.counter.calls).toBe(1);

        // Second pull: no recomputation (warm cache)
        await g.pull("top");
        expect(sharedC.counter.calls).toBe(1);
        expect(b1C.counter.calls).toBe(1);
        expect(b2C.counter.calls).toBe(1);
        expect(b3C.counter.calls).toBe(1);
        expect(c1C.counter.calls).toBe(1);
        expect(c2C.counter.calls).toBe(1);
        expect(topC.counter.calls).toBe(1);
    });

    test("multi-diamond: A -> (B1,B2,B3) -> (C1,C2) -> D with shared intermediates", async () => {
        const db = new InMemoryDatabase();

        // Structure:
        //   a -> [b1, b2, b3]
        //   b1 -> c1, b2 -> [c1, c2], b3 -> c2
        //   [c1, c2] -> d

        const aCell = { value: numberComputedValue(0) };
        const aC = countedComputor("a", async () => aCell.value);
        const b1C = countedComputor("b1", async ([a]) => (numberComputedValue(a.value + 1)));
        const b2C = countedComputor("b2", async ([a]) => (numberComputedValue(a.value + 2)));
        const b3C = countedComputor("b3", async ([a]) => (numberComputedValue(a.value + 3)));
        const c1C = countedComputor("c1", async ([b1, b2]) => numberComputedValue(b1.value + b2.value));
        const c2C = countedComputor("c2", async ([b2, b3]) => numberComputedValue(b2.value + b3.value));
        const dC = countedComputor("d", async ([c1, c2]) => numberComputedValue(c1.value + c2.value));

        const g = await buildGraph(db, [
            { output: "a", inputs: [], computor: aC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "b1", inputs: ["a"], computor: b1C.computor, isDeterministic: true, hasSideEffects: false },
            { output: "b2", inputs: ["a"], computor: b2C.computor, isDeterministic: true, hasSideEffects: false },
            { output: "b3", inputs: ["a"], computor: b3C.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c1", inputs: ["b1", "b2"], computor: c1C.computor, isDeterministic: true, hasSideEffects: false },
            { output: "c2", inputs: ["b2", "b3"], computor: c2C.computor, isDeterministic: true, hasSideEffects: false },
            { output: "d", inputs: ["c1", "c2"], computor: dC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        aCell.value = numberComputedValue(10);
        await g.invalidate("a");
        await g.pull("d");

        // Each node computed at most once
        // Note: aC.counter.calls is 1 because invalidate() + pull causes computor to execute and read from cell
        expect(aC.counter.calls).toBe(1);
        expect(b1C.counter.calls).toBe(1);
        expect(b2C.counter.calls).toBe(1);
        expect(b3C.counter.calls).toBe(1);
        expect(c1C.counter.calls).toBe(1);
        expect(c2C.counter.calls).toBe(1);
        expect(dC.counter.calls).toBe(1);
    });
});

describe("3. Duplicate dependencies beyond trivial ['b','b'] case", () => {
    test("structural duplicates: D depends on X and Y; both depend on Z; Z depends on W", async () => {
        const db = new InMemoryDatabase();

        const wCell = { value: numberComputedValue(1) };
        const wC = countedComputor("w", async () => wCell.value);
        const zC = countedComputor("z", async ([w]) => (numberComputedValue(w.value + 1)));
        const xC = countedComputor("x", async ([z]) => (numberComputedValue(z.value + 10)));
        const yC = countedComputor("y", async ([z]) => (numberComputedValue(z.value + 20)));
        const dC = countedComputor("d", async ([x, y]) => (numberComputedValue(x.value + y.value)));

        const g = await buildGraph(db, [
            { output: "w", inputs: [], computor: wC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "z", inputs: ["w"], computor: zC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "x", inputs: ["z"], computor: xC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "y", inputs: ["z"], computor: yC.computor, isDeterministic: true, hasSideEffects: false },
            { output: "d", inputs: ["x", "y"], computor: dC.computor, isDeterministic: true, hasSideEffects: false },
        ]);

        wCell.value = numberComputedValue(1);
        await g.invalidate("w");
        await g.pull("d");

        // Z (and W) should be computed once despite being reached through different routes
        // Note: wC.counter.calls is 1 because invalidate() + pull causes computor to execute and read from cell
        expect(wC.counter.calls).toBe(1);
        expect(zC.counter.calls).toBe(1);
        expect(xC.counter.calls).toBe(1);
        expect(yC.counter.calls).toBe(1);
        expect(dC.counter.calls).toBe(1);
    });
});


describe("6. oldValue plumbing: correct previous-value visibility", () => {
    test("first materialization: oldValue === undefined", async () => {
        const db = new InMemoryDatabase();

        const { computor, counter } = countedComputor(
            "node",
            async (_inputs, oldValue) => {
                if (oldValue === undefined) {
                    return numberComputedValue(1);
                }
                return numberComputedValue(oldValue.value + 1);
            }
        );

        const sourceCell = { value: numberComputedValue(0) };
        const g = await buildGraph(db, [
            {
                output: "source",
                inputs: [],
                computor: async () => sourceCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "node", inputs: ["source"], computor, isDeterministic: true, hasSideEffects: false },
        ]);

        sourceCell.value = numberComputedValue(0);
        await g.invalidate("source");
        const v1 = await g.pull("node");
        expect(v1).toEqual({ type: "calories", value: 1 });
        expect(counter.calls).toBe(1);
        expect(counter.args[0].oldValue).toBeUndefined();
    });

    test("on recomputation after invalidation, oldValue equals previously stored value", async () => {
        const db = new InMemoryDatabase();

        const { computor, counter } = countedComputor(
            "node",
            async ([source], oldValue) => {
                if (oldValue === undefined) {
                    return numberComputedValue(source.value);
                }
                return numberComputedValue(oldValue.value + source.value);
            }
        );

        const sourceCell = { value: numberComputedValue(0) };
        const g = await buildGraph(db, [
            {
                output: "source",
                inputs: [],
                computor: async () => sourceCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "node", inputs: ["source"], computor, isDeterministic: true, hasSideEffects: false },
        ]);

        sourceCell.value = numberComputedValue(10);
        await g.invalidate("source");
        const v1 = await g.pull("node");
        expect(v1).toEqual({ type: "calories", value: 10 });

        sourceCell.value = numberComputedValue(5);
        await g.invalidate("source");
        const v2 = await g.pull("node");
        expect(v2).toEqual({ type: "calories", value: 15 }); // oldValue.v=10 + source.n=5

        expect(counter.calls).toBe(2);
        expect(counter.args[1].oldValue).toEqual({ type: "calories", value: 10 });
    });

    test("when computor returns Unchanged, oldValue on next invocation matches preserved value", async () => {
        const db = new InMemoryDatabase();

        const { computor, counter } = countedComputor(
            "node",
            async ([source], oldValue) => {
                if (oldValue === undefined) {
                    return numberComputedValue(1);
                }
                if (source.description === "unchanged") {
                    return makeUnchanged();
                }
                return numberComputedValue(oldValue.value + 1);
            }
        );

        const sourceCell = { value: textComputedValue("init") };
        const g = await buildGraph(db, [
            {
                output: "source",
                inputs: [],
                computor: async () => sourceCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
            { output: "node", inputs: ["source"], computor, isDeterministic: true, hasSideEffects: false },
        ]);

        sourceCell.value = textComputedValue("init");
        await g.invalidate("source");
        const v1 = await g.pull("node");
        expect(v1).toEqual({ type: "calories", value: 1 });

        // Set source to trigger recomputation, but computor returns Unchanged
        sourceCell.value = textComputedValue("unchanged");
        await g.invalidate("source");
        const v2 = await g.pull("node");
        expect(v2).toEqual({ type: "calories", value: 1 }); // preserved

        // Set source again to trigger another recomputation
        sourceCell.value = textComputedValue("change");
        await g.invalidate("source");
        const v3 = await g.pull("node");
        expect(v3).toEqual({ type: "calories", value: 2 }); // oldValue.v=1 + 1

        expect(counter.calls).toBe(3);
        expect(counter.args[2].oldValue).toEqual({ type: "calories", value: 1 }); // preserved from Unchanged
    });
});

describe("11. set() batching remains single atomic batch with invalidation fanout", () => {
    test("source with many materialized dependents uses single batch", async () => {
        const db = new InMemoryDatabase();

        // Build a graph where source has many direct and transitive dependents
        const callCounts = {};
        const sourceCell = { value: numberComputedValue(0) };
        const nodeDefs = [
            {
                output: "source",
                inputs: [],
                computor: async () => sourceCell.value,
                isDeterministic: true,
                hasSideEffects: false,
            },
        ];

        const numDirect = 10;
        for (let i = 1; i <= numDirect; i++) {
            const { computor, counter } = countedComputor(
                `d${i}`,
                async ([s]) => (numberComputedValue(s.value + i))
            );
            callCounts[`d${i}`] = counter;
            nodeDefs.push({ output: `d${i}`, inputs: ["source"], computor, isDeterministic: true, hasSideEffects: false });
        }

        // Add transitive dependents
        for (let i = 1; i <= numDirect; i++) {
            const { computor, counter } = countedComputor(
                `t${i}`,
                async ([d]) => (numberComputedValue(d.value * 2))
            );
            callCounts[`t${i}`] = counter;
            nodeDefs.push({ output: `t${i}`, inputs: [`d${i}`], computor, isDeterministic: true, hasSideEffects: false });
        }

        const g = await buildGraph(db, nodeDefs);

        sourceCell.value = numberComputedValue(1);
        await g.invalidate("source");

        // Materialize all dependents
        for (let i = 1; i <= numDirect; i++) {
            await g.pull(`t${i}`);
        }

        db.resetLogs();

        // Now invalidate(source) again, which should invalidate all materialized dependents
        sourceCell.value = numberComputedValue(10);
        await g.invalidate("source");

        // Should use exactly one batch
        expect(db.batchLog.length).toBe(1);

        // Should have no non-batched put calls during set
        expect(db.putLog.length).toBe(0);
    });
});

describe("12. (Optional) Concurrent pulls of the same node", () => {
    test("concurrent pulls of same node each return correct results", async () => {
            const db = new InMemoryDatabase();

            let resolveBarrier;
            const barrier = new Promise((resolve) => {
                resolveBarrier = resolve;
            });

            const { computor, counter } = countedComputor(
                "node",
                async ([source]) => {
                    await barrier;
                    return numberComputedValue(source.value + 1);
                }
            );

            const sourceCell = { value: numberComputedValue(0) };
            const g = await buildGraph(db, [
                {
                    output: "source",
                    inputs: [],
                    computor: async () => sourceCell.value,
                    isDeterministic: true,
                    hasSideEffects: false,
                },
                { output: "node", inputs: ["source"], computor, isDeterministic: true, hasSideEffects: false },
            ]);

            sourceCell.value = numberComputedValue(10);
        await g.invalidate("source");

            // Issue two concurrent pulls
            const pull1 = g.pull("node");
            const pull2 = g.pull("node");

            // Wait a bit to ensure both pulls are in-flight
            await new Promise((resolve) => setTimeout(resolve, 10));

            resolveBarrier();

            const [result1, result2] = await Promise.all([pull1, pull2]);

            // Both should get the same value
            expect(result1).toEqual({ type: "calories", value: 11 });
            expect(result2).toEqual({ type: "calories", value: 11 });

            // The telescope mutex serializes same-node pulls: only the first pull
            // computes; the second pull sees "up-to-date" and hits the cache.
            expect(counter.calls).toBe(1);
        });
});
