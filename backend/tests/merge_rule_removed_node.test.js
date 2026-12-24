/**
 * A release which drops a merge node's rule, or the node's whole family, still
 * migrates and replays the Journal it carries (`incremental-graph-journal-migrations.md`
 * §20, `incremental-graph-journal-replay.md` §Merge nodes).
 *
 * The source schema has the test-only tally merge node (`merge_rule_toy_rules.js`)
 * and a node that doubles it, and the tally receives merges. Then:
 *
 * - the target schema has neither: the migration deletes them, and the target's
 *   Journal, which still carries the tally's merge records, replays as its graph;
 * - the target schema keeps the tally without a merge rule: keeping its value is
 *   refused, since replay would give the tally's whole-value payload rather than
 *   what its merges made, and replacing its value migrates and replays.
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const {
    getRootDatabase,
    GRAPH_SCHEME_KEY,
    parseGraphScheme,
} = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, makeUnchanged, mergeOfNodeDefs } = require("../src/generators/incremental_graph");
const { makeJournalAuthor } = require("../src/generators/incremental_graph/journal");
const { verifyTargetReplica } = require("../src/generators/incremental_graph/migration_verification");
const { runMigration } = require("../src/generators/incremental_graph/migration_runner");
const { makeJournalFormatCodec } = require("../src/generators/incremental_graph/migration_codec");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { tallyRule } = require("./merge_rule_toy_rules");

jest.setTimeout(120000);

const tally = {
    output: "tally",
    inputs: [],
    computor: async (/** @type {*} */ _inputs, /** @type {*} */ oldValue) =>
        (oldValue === undefined ? tallyRule.valueOf(undefined) : makeUnchanged()),
    merge: tallyRule,
    isDeterministic: false,
    hasSideEffects: false,
};
const doubled = {
    output: "doubled",
    inputs: ["tally"],
    computor: async (/** @type {*} */ [input]) => ({ type: "events_count", count: 2 * input.count }),
    isDeterministic: true,
    hasSideEffects: false,
};
const unrelated = {
    output: "unrelated",
    inputs: [],
    computor: async () => ({ type: "events_count", count: 1 }),
    isDeterministic: true,
    hasSideEffects: false,
};
const tallyWithoutRule = { ...tally, merge: undefined };

const SOURCE = [tally, doubled, unrelated];

function makeCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "merge-rule-removed-")), "remote.git");
    capabilities.environment.generatorsRepository = () => remote;
    return capabilities;
}

/**
 * @param {*} capabilities
 * @param {Array<*>} nodeDefs
 * @param {(graph: *) => Promise<*>} fn
 */
async function withGraph(capabilities, nodeDefs, fn) {
    const db = await getRootDatabase(capabilities);
    try {
        return await fn(await createIncrementalGraph(capabilities, db, nodeDefs));
    } finally {
        await db.close();
    }
}

/**
 * The tally holds 2 + 3 through two merges, its dependent and an unrelated node are
 * pulled, and the stored version is marked older.
 * @param {*} capabilities
 */
async function seed(capabilities) {
    await withGraph(capabilities, SOURCE, async (graph) => {
        await graph.merge("tally", 2);
        await graph.merge("tally", 3);
        await graph.pull("doubled");
        await graph.pull("unrelated");
    });
    const db = await getRootDatabase(capabilities);
    try {
        await db.getSchemaStorage().global.put("version", "1");
    } finally {
        await db.close();
    }
}

/**
 * @param {*} capabilities
 * @param {Array<*>} nodeDefs
 * @param {(storage: *, identifier: *, key: *) => Promise<void>} decide
 * @param {*} [codec]
 */
async function migrate(capabilities, nodeDefs, decide, codec) {
    const db = await getRootDatabase(capabilities);
    try {
        await runMigration(capabilities, db, nodeDefs, async (storage) => {
            for await (const identifier of storage.listMaterializedNodes()) {
                await decide(storage, identifier, await storage.resolveNodeKey(identifier));
            }
        }, codec);
    } finally {
        await db.close();
    }
}

/**
 * Check that the active replica's graph is the replay of its Journal under the
 * rules of `nodeDefs`.
 * @param {*} capabilities
 * @param {Array<*>} nodeDefs
 */
async function replayCheck(capabilities, nodeDefs) {
    const db = await getRootDatabase(capabilities);
    try {
        const author = makeJournalAuthor(db.getFingerprint());
        if (author instanceof Error) throw author;
        const graphScheme = parseGraphScheme(await db.getSchemaStorage().global.get(GRAPH_SCHEME_KEY));
        await verifyTargetReplica(
            db.getSchemaStorage(), db.getActiveIdentifierLookup(), graphScheme, author, "active", mergeOfNodeDefs(nodeDefs)
        );
    } finally {
        await db.close();
    }
}

describe("a release which drops a merge node or its rule", () => {
    test("a removed merge family's history migrates and replays", async () => {
        const capabilities = makeCapabilities();
        await seed(capabilities);
        const TARGET = [unrelated];
        await migrate(capabilities, TARGET, async (storage, identifier, key) => {
            if (String(key.head) === "unrelated") {
                await storage.keep(identifier);
            } else {
                await storage.delete(identifier);
            }
        });
        await replayCheck(capabilities, TARGET);
        await withGraph(capabilities, TARGET, async (graph) => {
            expect(await graph.pull("unrelated")).toEqual({ type: "events_count", count: 1 });
        });
        await replayCheck(capabilities, TARGET);
    });

    test("keeping a node whose merges decide its value is refused once its rule is gone", async () => {
        const capabilities = makeCapabilities();
        await seed(capabilities);
        const TARGET = [tallyWithoutRule, doubled, unrelated];
        await expect(migrate(capabilities, TARGET, async (storage, identifier) => {
            await storage.keep(identifier);
        })).rejects.toThrow(/no merge rule/);
        // The source stays selected.
        const db = await getRootDatabase(capabilities);
        try {
            expect(await db.getSchemaStorage().global.get("version")).toBe("1");
        } finally {
            await db.close();
        }
    });

    test("replacing that node's value migrates and replays", async () => {
        const capabilities = makeCapabilities();
        await seed(capabilities);
        const TARGET = [tallyWithoutRule, doubled, unrelated];
        await migrate(capabilities, TARGET, async (storage, identifier, key) => {
            if (String(key.head) === "tally") {
                await storage.replace(identifier, async () => ({ type: "events_count", count: 5 }));
            } else {
                await storage.keep(identifier);
            }
        });
        await replayCheck(capabilities, TARGET);
        await withGraph(capabilities, TARGET, async (graph) => {
            expect(await graph.pull("tally")).toEqual({ type: "events_count", count: 5 });
            expect(await graph.pull("doubled")).toEqual({ type: "events_count", count: 10 });
        });
        await replayCheck(capabilities, TARGET);
    });

    test("a codec which rewrites a merge node's values: M1's restatement brings the node to the rewritten value", async () => {
        // The whole-history rewrite copies merge changes as they are (the Journal does
        // not read them) and rewrites ValueEvent payloads. M1 then restates every
        // target-present merge node toward its rewritten value, so replay gives it.
        const capabilities = makeCapabilities();
        await seed(capabilities);
        const codec = makeJournalFormatCodec({
            rewriteComputedValue: (/** @type {*} */ key, /** @type {*} */ payload) =>
                (String(key.head) === "tally" ? { type: "events_count", count: 10 * payload.count } : payload),
        });
        if (codec instanceof Error) throw codec;
        await migrate(capabilities, SOURCE, async (storage, identifier, key) => {
            if (String(key.head) === "doubled") {
                await storage.invalidate(identifier);
            } else {
                await storage.keep(identifier);
            }
        }, codec);
        await replayCheck(capabilities, SOURCE);
        await withGraph(capabilities, SOURCE, async (graph) => {
            expect(await graph.pull("tally")).toEqual({ type: "events_count", count: 50 });
            await graph.merge("tally", 1);
            expect(await graph.pull("doubled")).toEqual({ type: "events_count", count: 102 });
        });
        await replayCheck(capabilities, SOURCE);
    });

    test("a node which gains a merge rule keeps its whole value, whatever the rule", async () => {
        // Before the release the tally is an ordinary node holding 5 as a whole
        // value; the release gives it the tally rule. The migration's merge records
        // restate that value on top of the head's own payload, which replay restates
        // too, so the rule must not count it twice.
        const capabilities = makeCapabilities();
        const whole = { ...tallyWithoutRule, computor: async () => ({ type: "events_count", count: 5 }) };
        await withGraph(capabilities, [whole, doubled, unrelated], async (graph) => {
            await graph.pull("doubled");
        });
        const db = await getRootDatabase(capabilities);
        try {
            await db.getSchemaStorage().global.put("version", "1");
        } finally {
            await db.close();
        }
        await migrate(capabilities, SOURCE, async (storage, identifier) => {
            await storage.keep(identifier);
        });
        await replayCheck(capabilities, SOURCE);
        await withGraph(capabilities, SOURCE, async (graph) => {
            expect(await graph.pull("tally")).toEqual({ type: "events_count", count: 5 });
            await graph.merge("tally", 1);
            expect(await graph.pull("tally")).toEqual({ type: "events_count", count: 6 });
        });
        await replayCheck(capabilities, SOURCE);
    });
});
