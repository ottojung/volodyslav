/**
 * A cold start of the retained replay state keeps head headers, not head payloads.
 *
 * The state is rebuilt from its node shards on every cold start. Each head is read
 * once and hash-checked, but only its header stays in memory
 * (`journal_retained/head_header.js`), and the ordinary commit path afterwards
 * reads no head record at all. Nothing stored changes: the shards a cold state
 * writes back are the bytes on disk, and a later cold read equals a full rebuild.
 */

const {
    getRootDatabase,
    GRAPH_SCHEME_KEY,
    parseGraphScheme,
} = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph } = require("../src/generators/incremental_graph");
const { makeJournalAuthor, makeReplicaSource } = require("../src/generators/incremental_graph/journal");
const {
    appendRetainedStateOp,
    makeJournalRecordKey,
    peekRetainedState,
    persistedShardIntegrity,
    readCommittedWriterState,
    readRetainedJournalSource,
    retainedStateScope,
    serializeWriterState,
    takeRetainedState,
    keepRetainedState,
} = require("../src/generators/incremental_graph/journal_store");
const {
    forkRetainedReplayState,
    loadRetainedHeadRecords,
    serializeRetainedReplayState,
} = require("../src/generators/incremental_graph/journal_retained");
const { makeCurrentInputKeysOfNode } = require("../src/generators/incremental_graph/journal_bootstrap_startup");
const { readRetainedJournal } = require("./retained_journal_helper");
const { buildRetainedReplayState, readRetainedReplayState } = require("./merge_rules_helpers");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(120000);

const LARGE = "z".repeat(120000);
const SHARD_PREFIX = "retained_state|node|";

/** @param {Record<string, string>} world */
function definitions(world) {
    return [
        {
            output: "leaf(x)", inputs: [], isDeterministic: false, hasSideEffects: false,
            computor: async (/** @type {*} */ _i, /** @type {*} */ _o, /** @type {*} */ b) =>
                ({ type: "entry_description", description: "leaf " + b[0] + "=" + world[b[0]] + LARGE }),
        },
        {
            output: "wrap(x)", inputs: ["leaf(x)"], isDeterministic: true, hasSideEffects: false,
            computor: async (/** @type {*} */ i) =>
                ({ type: "entry_description", description: "wrap " + String(i[0]?.description) }),
        },
    ];
}

/**
 * A database whose heads hold large payloads, and what reading it needs.
 * @param {(host: *) => Promise<void>} fn
 */
async function withHost(fn) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    const db = await getRootDatabase(capabilities);
    try {
        const world = { a: "1", b: "1" };
        const graph = await createIncrementalGraph(capabilities, db, definitions(world));
        await graph.pull("wrap", ["a"]);
        await graph.pull("wrap", ["b"]);
        const storage = db.getSchemaStorage();
        const template = makeCurrentInputKeysOfNode(parseGraphScheme(await storage.global.get(GRAPH_SCHEME_KEY)));
        const request = {
            localWriter: makeJournalAuthor(db.getFingerprint()),
            currentInputKeysOfNode: (/** @type {string} */ key) => template(key) ?? [],
        };
        await fn({ db, graph, world, storage, journal: storage.journal, request });
    } finally {
        await db.close();
    }
}

/** @param {*} host */
async function coldRead(host) {
    const state = await readRetainedReplayState(host.journal, host.request);
    if (state === undefined || state instanceof Error) throw new Error("no cold state: " + String(state));
    return state;
}

/** The registry key of the database's committed cut. @param {*} host */
async function registryKey(host) {
    const fingerprint = host.db.getFingerprint();
    const committed = await readCommittedWriterState(host.journal, fingerprint, true);
    if (committed instanceof Error) throw committed;
    return {
        committed,
        key: [
            fingerprint, host.db.currentReplicaName(),
            retainedStateScope(await host.storage.global.get("version"), await host.storage.global.get(GRAPH_SCHEME_KEY)),
            JSON.stringify(serializeWriterState(committed)),
        ],
    };
}

/** A state's text with every map's entries in key order. @param {*} state */
function canonical(state) {
    const sorted = (/** @type {*} */ value) => {
        if (!Array.isArray(value)) {
            if (value === null || typeof value !== "object") return value;
            return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sorted(v)]));
        }
        const items = value.map(sorted);
        const entries = items.every((item) => Array.isArray(item) && typeof item[0] === "string");
        return entries ? items.sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0) : items;
    };
    return sorted(JSON.parse(serializeRetainedReplayState(state)));
}

describe("a cold start of the retained replay state", () => {
    test("keeps no head payload, and the shards it writes back are the bytes on disk", async () => {
        await withHost(async (host) => {
            /** @type {Map<string, string>} */
            const stored = new Map();
            for await (const key of host.journal.keys({ gte: SHARD_PREFIX, lt: "retained_state|node}" })) {
                if (String(key).startsWith(SHARD_PREFIX)) stored.set(String(key), String(await host.journal.get(key)));
            }
            const metadata = String(await host.journal.get("retained_state"));
            const state = await coldRead(host);
            expect(state.headRecords).toBeUndefined();
            expect(state.heads.size).toBeGreaterThan(3);
            let largest = 0;
            for (const head of state.heads.values()) {
                expect(Object.keys(head.winner)).not.toContain("payload");
                expect(JSON.stringify(head.winner).length).toBeLessThan(4096);
                const row = await host.journal.get(makeJournalRecordKey(head.winner.id.author, head.winner.id.sequence));
                largest = Math.max(largest, String(row).length);
            }
            expect(largest).toBeGreaterThan(LARGE.length);

            const operations = [];
            expect(await appendRetainedStateOp(host.journal, operations, state)).toBeUndefined();
            const written = new Map(operations.filter((op) => op.type === "put").map((op) => [String(op.key), String(op.value)]));
            expect(operations.filter((op) => op.type !== "put")).toEqual([]);
            expect(written.get("retained_state")).toBe(metadata);
            written.delete("retained_state");
            expect(written).toEqual(stored);
        });
    });

    test("is followed by commits that read no head record, and a cold read then equals a rebuild", async () => {
        await withHost(async (host) => {
            const before = await registryKey(host);
            const integrity = await persistedShardIntegrity(host.journal);
            const [fingerprint, replica, scope, committedText] = before.key;
            expect(takeRetainedState(fingerprint, replica, scope, committedText, integrity)).toBeDefined();
            const cold = await coldRead(host);
            keepRetainedState(fingerprint, replica, scope, committedText, cold);

            /** @type {string[]} */
            const recordReads = [];
            const journal = host.journal;
            const get = journal.get.bind(journal);
            const entries = journal.entries.bind(journal);
            journal.get = async (/** @type {*} */ key) => {
                if (String(key).startsWith("record|")) recordReads.push(String(key));
                return get(key);
            };
            journal.entries = (/** @type {*} */ options) => {
                const from = String(options?.gte ?? options?.lte ?? "");
                if (from.startsWith("record|")) recordReads.push(from);
                return entries(options);
            };
            try {
                host.world.a = "2";
                await host.graph.invalidate("leaf", ["a"]);
                await host.graph.pull("wrap", ["a"]);
            } finally {
                journal.get = get;
                journal.entries = entries;
            }
            expect(recordReads).toEqual([]);
            const after = await registryKey(host);
            const [, afterReplica, afterScope, afterText] = after.key;
            expect(peekRetainedState(
                fingerprint, afterReplica, afterScope, afterText, await persistedShardIntegrity(host.journal)
            )).toBe(cold);
            expect(cold.headRecords).toBeUndefined();

            const again = await coldRead(host);
            const history = await readRetainedJournal(host.journal, after.committed);
            if (history instanceof Error) throw history;
            const rebuilt = await buildRetainedReplayState({ source: makeReplicaSource(history), ...host.request });
            if ("error" in rebuilt) throw rebuilt.error;
            expect(canonical(again)).toEqual(canonical(rebuilt.state));
            expect(canonical(cold)).toEqual(canonical(rebuilt.state));
        });
    });

    test("refuses to load a head record altered after the cold start", async () => {
        await withHost(async (host) => {
            const state = await coldRead(host);
            const { committed } = await registryKey(host);
            const fork = forkRetainedReplayState(state);
            const intact = await readRetainedJournalSource(host.journal, committed);
            if (intact instanceof Error) throw intact;
            expect(await loadRetainedHeadRecords(fork, intact)).toBeUndefined();
            expect(fork.headRecords?.size).toBe(state.heads.size);

            const head = [...state.heads.values()].find((selection) => selection.winner.kind === "value");
            if (head === undefined) throw new Error("no value head");
            const key = makeJournalRecordKey(head.winner.id.author, head.winner.id.sequence);
            const record = JSON.parse(String(await host.journal.get(key)));
            record.payload = { type: "entry_description", description: "forged" };
            await host.journal.put(key, JSON.stringify(record));
            const altered = await readRetainedJournalSource(host.journal, committed);
            if (altered instanceof Error) throw altered;
            const refused = await loadRetainedHeadRecords(forkRetainedReplayState(state), altered);
            expect(refused).toBeInstanceOf(Error);
            expect(String(refused?.message)).toMatch(/differs from the committed shard hash/);
        });
    });
});
