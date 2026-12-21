/**
 * Journal spec check. `incremental-graph-journal-migrations.md` §11a.2:
 * "If a planned-present source node K requires a concrete direct target input D
 * which is target-absent: if K has no explicit decision, assign propagated
 * delete(K); ... if K has explicit keep, invalidate, or replace, fail
 * DecisionConflictError."
 *
 * The delete fixed point in `migration_storage_dependencies.js` is seeded only
 * from explicit deletes, and `deriveInputEdges` throws when an input was never
 * materialized. So a target-schema edge addition whose input does not exist in
 * S (and is not created) fails the whole migration with
 * InvalidMigrationDecisionError instead of propagating delete to an undecided
 * dependent, and reports the wrong category for an explicit keep.
 */
const { makeMigrationStorage: makeMigrationStorageBase } = require("../src/generators/incremental_graph/migration_storage");
const { compileNodeDef } = require("../src/generators/incremental_graph/compiled_node");
const { IDENTIFIERS_KEY, makeIdentifierLookup } = require("../src/generators/incremental_graph/database");
const { makeHistoryRewriter } = require("../src/generators/incremental_graph/journal_rewrite");
const { makeIdentityJournalFormatCodec } = require("../src/generators/incremental_graph/migration_codec");
const { makeTargetKeyView } = require("../src/generators/incremental_graph/migration_target_keys");
const { isDecisionConflict } = require("../src/generators/incremental_graph/migration_errors");
const { toJsonKey } = require("./test_json_key_helper");

function makeInMemoryDb() {
    const store = new Map();
    return {
        store,
        async get(key) { return store.get(key); },
        async put(key, value) { store.set(key, value); },
        async del(key) { store.delete(key); },
        putOp(key, value) { return { type: "put", sublevel: null, key, value }; },
        delOp(key) { return { type: "del", sublevel: null, key }; },
        async *keys() { for (const k of store.keys()) yield k; },
        async clear() { store.clear(); },
    };
}

function makeStorage() {
    return {
        values: makeInMemoryDb(), freshness: makeInMemoryDb(), valid: makeInMemoryDb(),
        timestamps: makeInMemoryDb(), global: makeInMemoryDb(), async batch(_ops) {},
    };
}

function headIndexOf(names) {
    const index = new Map();
    for (const name of names) {
        const compiled = compileNodeDef({
            output: name, inputs: [], computor: async () => ({ type: "all_events", events: [] }),
            isDeterministic: true, hasSideEffects: false,
        });
        index.set(compiled.head, compiled);
    }
    return index;
}

const B = toJsonKey("B");
const OLD = { format: 1, nodes: [{ head: "A", arity: 0, inputTemplates: [] }, { head: "B", arity: 0, inputTemplates: [] }] };
const NEW = { format: 1, nodes: [{ head: "A", arity: 0, inputTemplates: [] }, { head: "B", arity: 0, inputTemplates: [{ head: "A", args: [] }] }] };

/** Only B is materialized; the target schema adds the edge A -> B. */
async function storageWithOnlyB() {
    const storage = makeStorage();
    await storage.values.put(B, { type: "all_events", events: [] });
    await storage.freshness.put(B, "up-to-date");
    await storage.timestamps.put(B, { createdAt: "2024-01-01T00:00:00.000Z", modifiedAt: "2024-01-01T00:00:00.000Z" });
    const lookup = makeIdentifierLookup([[B, B]]);
    storage.global.store.set(IDENTIFIERS_KEY, [...lookup.idToKey.entries()]);
    const rewriter = makeHistoryRewriter(makeIdentityJournalFormatCodec());
    return makeMigrationStorageBase(storage, headIndexOf(["A", "B"]), [B], "testfingerprint", 0, OLD, NEW, lookup, makeTargetKeyView(lookup, rewriter));
}

describe("Journal spec: §11a.2 target-absent required input that was never materialized", () => {
    test("an undecided dependent is assigned a propagated delete", async () => {
        const ms = await storageWithOnlyB();
        const decisions = await ms.finalize();
        expect(decisions.get(B)?.kind).toBe("delete");
    });

    // KNOWN DEPARTURE, pending a spec decision: `keep` across a target-schema edge
    // change is refused earlier with SchemaCompatibilityError
    // (`migration_storage_schema.js` assertKeepInputPositionsCompatible), while §11a.1
    // asks only for functor/arity compatibility and §11a.4 describes what such a keep
    // means. Declared `test.failing` until the spec settles which rule holds; change it
    // to `test` then.
    test.failing("an explicitly kept dependent fails DecisionConflictError (not SchemaCompatibilityError)", async () => {
        const ms = await storageWithOnlyB();
        const error = await (async () => { await ms.keep(B); await ms.finalize(); })().catch((e) => e);
        expect(isDecisionConflict(error)).toBe(true);
    });
});

