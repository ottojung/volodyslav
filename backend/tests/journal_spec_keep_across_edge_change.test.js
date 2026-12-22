/**
 * Journal spec check. `incremental-graph-journal-migrations.md` §11a.1: `keep`,
 * `invalidate` and `replace` require only a target-schema node with the same functor
 * and arity. §11a.4 then says what a kept node means when the target schema changed
 * its input edges: a kept occurrence carries forward only the proof edges that still
 * name the same input occurrence, an added edge has no proof, and the node is stale
 * until it is recomputed. A removed edge simply drops its old proof.
 *
 * Each case runs a real Journal-aware migration over a materialized graph, checks the
 * migrated replica against replay of its own Journal, and checks the freshness and
 * value the kept or replaced node has afterwards.
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const {
    getRootDatabase,
    GRAPH_SCHEME_KEY,
    parseGraphScheme,
} = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph } = require("../src/generators/incremental_graph");
const { makeJournalAuthor } = require("../src/generators/incremental_graph/journal");
const { verifyTargetReplica } = require("../src/generators/incremental_graph/migration_verification");
const { runMigration } = require("../src/generators/incremental_graph/migration_runner");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(120000);

const leaf = { output: "leaf(x)", inputs: [], computor: async (_i, _o, b) => ({ type: "entry_description", description: "leaf " + b[0] }), isDeterministic: true, hasSideEffects: false };
const other = { output: "other(x)", inputs: [], computor: async (_i, _o, b) => ({ type: "entry_description", description: "other " + b[0] }), isDeterministic: true, hasSideEffects: false };
const wrapOld = { output: "wrap(x)", inputs: ["leaf(x)"], computor: async (i) => ({ type: "entry_description", description: "wrap " + String(i[0]?.description) }), isDeterministic: true, hasSideEffects: false };
const wrapAdded = { output: "wrap(x)", inputs: ["leaf(x)", "other(x)"], computor: async (i) => ({ type: "entry_description", description: "wrap2 " + String(i[0]?.description) + "+" + String(i[1]?.description) }), isDeterministic: true, hasSideEffects: false };
const wrapRemoved = { output: "wrap(x)", inputs: [], computor: async (_i, _o, b) => ({ type: "entry_description", description: "wrap0 " + b[0] }), isDeterministic: true, hasSideEffects: false };

const OLD = [leaf, other, wrapOld];

function makeCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "keep-edge-")), "remote.git");
    capabilities.environment.generatorsRepository = () => remote;
    return capabilities;
}

async function withGraph(capabilities, nodeDefs, fn) {
    const db = await getRootDatabase(capabilities);
    try { return await fn(await createIncrementalGraph(capabilities, db, nodeDefs)); } finally { await db.close(); }
}

/** Materialize leaf(a), other(a) and wrap(a), all fresh, then mark the version older. */
async function seed(capabilities) {
    await withGraph(capabilities, OLD, async (g) => {
        await g.pull("wrap", ["a"]);
        await g.pull("other", ["a"]);
    });
    const db = await getRootDatabase(capabilities);
    try { await db.getSchemaStorage().global.put("version", "1"); } finally { await db.close(); }
}

/**
 * @param {*} capabilities
 * @param {Array<*>} nodeDefs
 * @param {(storage: *, identifier: *, key: *) => Promise<void>} decide
 */
async function migrate(capabilities, nodeDefs, decide) {
    const db = await getRootDatabase(capabilities);
    try {
        await runMigration(capabilities, db, nodeDefs, async (storage) => {
            for await (const identifier of storage.listMaterializedNodes()) {
                const key = await storage.resolveNodeKey(identifier);
                await decide(storage, identifier, key);
            }
        });
    } finally { await db.close(); }
}

/** The replay check of the active replica: undefined when graph equals project(Journal). */
async function replayCheck(capabilities) {
    const db = await getRootDatabase(capabilities);
    try {
        const author = makeJournalAuthor(db.getFingerprint());
        if (author instanceof Error) throw author;
        const graphScheme = parseGraphScheme(await db.getSchemaStorage().global.get(GRAPH_SCHEME_KEY));
        await verifyTargetReplica(db.getSchemaStorage(), db.getActiveIdentifierLookup(), graphScheme, author, "active");
        return undefined;
    } catch (error) {
        return String(error && error.message ? error.message : error);
    } finally {
        await db.close();
    }
}

const keepAll = async (storage, identifier) => { await storage.keep(identifier); };

describe("Journal spec: §11a keep across a target-schema input change", () => {
    test("a kept node that gains an input edge migrates and is stale until recomputed", async () => {
        const capabilities = makeCapabilities();
        await seed(capabilities);
        const NEW = [leaf, other, wrapAdded];
        await migrate(capabilities, NEW, keepAll);
        expect(await replayCheck(capabilities)).toBeUndefined();
        await withGraph(capabilities, NEW, async (g) => {
            expect(await g.getFreshness("wrap", ["a"])).toBe("potentially-outdated");
            expect(await g.getFreshness("leaf", ["a"])).toBe("up-to-date");
            const value = await g.pull("wrap", ["a"]);
            expect(value.description).toBe("wrap2 leaf a+other a");
            expect(await g.getFreshness("wrap", ["a"])).toBe("up-to-date");
        });
        expect(await replayCheck(capabilities)).toBeUndefined();
    });

    test("a kept node that loses its input edge keeps its value and stays fresh", async () => {
        const capabilities = makeCapabilities();
        await seed(capabilities);
        const NEW = [leaf, other, wrapRemoved];
        await migrate(capabilities, NEW, keepAll);
        expect(await replayCheck(capabilities)).toBeUndefined();
        await withGraph(capabilities, NEW, async (g) => {
            expect(await g.getFreshness("wrap", ["a"])).toBe("up-to-date");
            const value = await g.pull("wrap", ["a"]);
            expect(value.description).toBe("wrap leaf a");
        });
    });

    test("a replaced node that gains an input edge is fresh against its target inputs", async () => {
        const capabilities = makeCapabilities();
        await seed(capabilities);
        const NEW = [leaf, other, wrapAdded];
        await migrate(capabilities, NEW, async (storage, identifier, key) => {
            if (key.head === "wrap") {
                await storage.replace(identifier, async () => ({ type: "entry_description", description: "replaced" }));
            } else {
                await storage.keep(identifier);
            }
        });
        expect(await replayCheck(capabilities)).toBeUndefined();
        await withGraph(capabilities, NEW, async (g) => {
            expect(await g.getFreshness("wrap", ["a"])).toBe("up-to-date");
            const value = await g.pull("wrap", ["a"]);
            expect(value.description).toBe("replaced");
        });
    });
});
