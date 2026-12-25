/**
 * A real host with a small graph and a long history, whose durable writes can be watched
 * and made to fail. Not a test file. The using test replaces `checkpointMigration`.
 */
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph } = require("../src/generators/incremental_graph");
const { runMigration } = require("../src/generators/incremental_graph/migration_runner");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

/** @param {string} suffix */
function nodeDefs(suffix = "") {
    const description = (/** @type {any} */ value) => String(value?.description);
    return [
        { output: "leaf" + suffix, inputs: [], computor: async () => ({ type: "entry_description", description: "leaf " + (tick += 1) }), isDeterministic: false, hasSideEffects: false },
        { output: "wrap" + suffix, inputs: ["leaf" + suffix], computor: async (/** @type {any[]} */ i) => ({ type: "entry_description", description: "wrap " + description(i[0]) }), isDeterministic: true, hasSideEffects: false },
        { output: "pair" + suffix, inputs: ["wrap" + suffix, "leaf" + suffix], computor: async (/** @type {any[]} */ i) => ({ type: "entry_description", description: "pair " + description(i[0]) + "/" + description(i[1]) }), isDeterministic: true, hasSideEffects: false },
    ];
}
let tick = 0;

/** @param {{key: unknown}} entry */
const isRecordEntry = ({ key }) => /(^|!)record\|/.test(String(key));

/** A host whose writes can be counted, observed and made to fail from the Nth on. */
function makeHost() {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    const control = {
        counting: false, count: 0, crashAt: Infinity, largestBatch: 0,
        recordsRead: 0, recordsReadBeforeWriting: -1,
    };
    const initialize = capabilities.levelDatabase.initialize;
    capabilities.levelDatabase.initialize = (/** @type {string} */ databasePath) => {
        const level = initialize(databasePath);
        for (const method of ["batch", "put", "del", "clear"]) {
            const original = level[method].bind(level);
            level[method] = (/** @type {any[]} */ ...args) => {
                if (control.counting) {
                    control.count += 1;
                    if (method === "batch") {
                        control.largestBatch = Math.max(control.largestBatch, args[0].length);
                        if (control.recordsReadBeforeWriting < 0 && args[0].some(isRecordEntry)) {
                            control.recordsReadBeforeWriting = control.recordsRead;
                        }
                    }
                    if (control.count === control.crashAt && method === "clear") {
                        // LevelDB clears a range in pieces, in the order the options ask for.
                        return original({ ...args[0], limit: 3 }).then(() => { throw new Error("injected crash"); });
                    }
                    if (control.count >= control.crashAt) return Promise.reject(new Error("injected crash"));
                }
                return original(...args);
            };
        }
        const iterator = level.iterator.bind(level);
        level.iterator = (/** @type {any[]} */ ...args) => {
            const reading = iterator(...args);
            const next = reading.next.bind(reading);
            reading.next = async () => {
                const entry = await next();
                if (control.counting && entry !== undefined && isRecordEntry({ key: entry[0] })) control.recordsRead += 1;
                return entry;
            };
            return reading;
        };
        return level;
    };
    return { capabilities, control, directory: capabilities.environment.workingDirectory() };
}

/** @param {any} host @param {(db: any) => Promise<any>} action */
async function withDatabase(host, action) {
    const db = await getRootDatabase(host.capabilities);
    try {
        return await action(db);
    } finally {
        await db.close();
    }
}

/** Publish a history of at least `records` records, stored by an older version. */
async function publishHistory(host, records) {
    await withDatabase(host, async (db) => {
        const graph = await createIncrementalGraph(host.capabilities, db, nodeDefs());
        await graph.pull("pair");
        for (;;) {
            const state = JSON.parse(String(await db.getSchemaStorage().journal.get("state")));
            if (Number(state.writerHead) >= records) break;
            await graph.invalidate("leaf");
            await graph.pull("pair");
        }
        await db.getSchemaStorage().global.put("version", "1");
    });
}

const keepEverything = async (/** @type {any} */ storage) => {
    for await (const identifier of storage.listMaterializedNodes()) await storage.keep(identifier);
};
/** `pair` is replaced and `wrap` invalidated, so M1, M2 and M3 each author something. */
const changeSomething = async (/** @type {any} */ storage) => {
    for await (const identifier of storage.listMaterializedNodes()) {
        const key = await storage.resolveNodeKey(identifier);
        const head = String(key.head);
        if (head.startsWith("pair")) await storage.replace(identifier, async () => ({ type: "entry_description", description: "replaced" }));
        else if (head.startsWith("wrap")) await storage.invalidate(identifier);
        else await storage.keep(identifier);
    }
};

/** @param {any} host */
async function migrate(host, callback = changeSomething, codec = undefined, suffix = "") {
    await withDatabase(host, (db) => runMigration(host.capabilities, db, nodeDefs(suffix), callback, codec));
}

/** Every key and value of both replicas, and which one is active. */
async function contentsOf(host) {
    return await withDatabase(host, async (db) => {
        const read = async (/** @type {string} */ replica) => {
            const contents = new Map();
            for await (const [key, value] of db.db.sublevel(replica, { valueEncoding: "utf8" }).iterator()) {
                contents.set(String(key), String(value));
            }
            return contents;
        };
        return { name: db.currentReplicaName(), active: await read(db.currentReplicaName()), inactive: await read(db.otherReplicaName()) };
    });
}

/** @param {Map<string, string>} left @param {Map<string, string>} right */
function differences(left, right) {
    return [...new Set([...left.keys(), ...right.keys()])].filter((key) => left.get(key) !== right.get(key)).slice(0, 5);
}

/** @param {Map<string, string>} contents */
function recordsOf(contents) {
    return [...contents].filter(([key]) => key.startsWith("!journal!record|")).map(([, text]) => text);
}

module.exports = {
    contentsOf, differences, keepEverything, makeHost, migrate, publishHistory, recordsOf, withDatabase,
};
