/**
 * A Node database never drops a row, so neither its saves nor its Journal reads seek
 * for range stubs (`docs/specs/skrynia-local-storage-limit.md`, "Every head has a row or
 * a header stub"; `journal_store/dropped_rows.js`). A browser database's readers still do.
 */
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph } = require("../src/generators/incremental_graph");
const { resolvedRecordRows } = require("../src/generators/incremental_graph/journal_store");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

let tick = 0;
const NODE_DEFS = [
    { output: "leaf", inputs: [], computor: async () => ({ type: "entry_description", description: "leaf " + (tick += 1) }), isDeterministic: false, hasSideEffects: false },
    { output: "wrap", inputs: ["leaf"], computor: async (/** @type {any[]} */ i) => ({ type: "entry_description", description: "wrap " + String(i[0]?.description) }), isDeterministic: true, hasSideEffects: false },
];

/** A Node host whose range reads that reach for range stubs are counted. */
function makeHost() {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    const seeks = { count: 0 };
    const initialize = capabilities.levelDatabase.initialize;
    capabilities.levelDatabase.initialize = (/** @type {string} */ databasePath) => {
        const level = initialize(databasePath);
        const iterator = level.iterator.bind(level);
        level.iterator = (/** @type {any} */ options, /** @type {any[]} */ ...rest) => {
            const bounds = options === undefined ? [] : [options.gte, options.gt, options.lte, options.lt];
            if (bounds.some((bound) => String(bound).includes("dropped|"))) seeks.count += 1;
            return iterator(options, ...rest);
        };
        return level;
    };
    return { capabilities, seeks };
}

test("a Node database's saves and Journal reads make no seek for range stubs", async () => {
    const { capabilities, seeks } = makeHost();
    const db = await getRootDatabase(capabilities);
    try {
        const graph = await createIncrementalGraph(capabilities, db, NODE_DEFS);
        await graph.pull("wrap");
        for (let i = 0; i < 5; i += 1) {
            await graph.invalidate("leaf");
            await graph.pull("wrap");
        }
        expect(seeks.count).toBe(0);

        const journal = db.replicaJournalSublevel(db.currentReplicaName());
        expect(journal.keepsEveryRow).toBe(true);
        /** @type {Set<string>} */
        const authors = new Set();
        for await (const key of journal.keys()) {
            const text = String(key);
            if (text.startsWith("record|")) authors.add(text.split("|")[1] ?? "");
        }
        expect(authors.size).toBeGreaterThan(0);
        /** @type {Array<string>} */
        const read = [];
        for (const author of authors) {
            for await (const [key] of resolvedRecordRows(journal, author, BigInt(0), BigInt(1000), undefined)) read.push(String(key));
        }
        expect(read.length).toBeGreaterThan(0);
        expect(seeks.count).toBe(0);

        // The counter does see the seeks a Journal that may hold dropped rows makes.
        const browserShaped = { iterator: (/** @type {any} */ options) => journal.iterator(options) };
        for (const author of authors) {
            for await (const row of resolvedRecordRows(browserShaped, author, BigInt(0), BigInt(1000), undefined)) expect(row).toBeDefined();
        }
        expect(seeks.count).toBeGreaterThan(0);
    } finally {
        await db.close();
    }
});
