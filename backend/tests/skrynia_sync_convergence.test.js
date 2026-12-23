/**
 * Skrynia transport check: seeded random schedules of pulls, world changes with
 * invalidation and synchronizations across three devices through real databases and one
 * shared in-memory grant service.
 *
 * Rules:
 * - `incremental-graph-journal-locking.md` §Fundamental publication invariant: after every
 *   committed operation the persisted graph equals project(retained Journal).
 * - `$id-4464408832385718` (convergence): once every device has observed every other
 *   device's history, all devices hold the same retained Journal records and the same
 *   projection.
 * - `docs/specs/skrynia-journal-sync.md`: a synchronization publishes the device's
 *   committed cut into its own folder, pins every other device's state and imports what
 *   it is missing through the held Journal synchronization.
 *
 * This is `journal_spec_real_sync_convergence.test.js` with the Git remote replaced by the
 * grant store, so the two transports are held to the same law. CONVERGE_SEEDS and
 * CONVERGE_STEPS widen a local run; JOURNAL_SPEC_DEBUG=1 prints each schedule.
 */
const fs = require("fs");
const path = require("path");
const {
    getRootDatabase,
    GRAPH_SCHEME_KEY,
    parseGraphScheme,
    deriveInputPositions,
    nodeIdentifierToString,
    nodeKeyStringToString,
} = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isSourceSnapshotIncorporated,
    skryniaSync,
    syncJournalReceiverFromHeld,
} = require("../src/generators/incremental_graph");
const { joinHost, makeSkryniaWorld } = require("./skrynia_helpers");
const {
    encodeJournalRecord,
    journalAuthorToString,
    journalRecordIdToString,
    makeJournalAuthor,
} = require("../src/generators/incremental_graph/journal");
const { readCommittedWriterState, readRetainedJournal } = require("../src/generators/incremental_graph/journal_store");
const { verifyTargetReplica } = require("../src/generators/incremental_graph/migration_verification");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(600000);

const HOSTS = ["host-a", "host-b", "host-c"];
const ARGS = ["a", "b", "c"];
const FAMILIES = ["leaf", "wrap", "pair"];
const SEEDS = (process.env.CONVERGE_SEEDS ?? "1,2,3").split(",").map(Number);
const STEPS = Number(process.env.CONVERGE_STEPS ?? 22);
const MAX_SETTLE_ROUNDS = 8;

const OPTIONS = () => ({
    journalSourceIncorporated: isSourceSnapshotIncorporated,
    journalSyncFromHeld: syncJournalReceiverFromHeld,
});

/**
 * A small linear congruential generator, so every schedule is reproducible from its seed.
 * @param {number} seed
 * @returns {() => number}
 */
function seeded(seed) {
    let s = seed;
    return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
}

/**
 * @template T
 * @param {() => number} random
 * @param {ReadonlyArray<T>} items
 * @returns {T}
 */
function pick(random, items) {
    return items[Math.floor(random() * items.length)];
}

/**
 * @param {string} hostname
 */
function hostCapabilities(hostname) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.environment.hostname = () => hostname;
    return capabilities;
}

/**
 * @param {*} capabilities
 * @param {*} db
 * @param {Record<string, string>} world
 */
async function graphOf(capabilities, db, world) {
    return await createIncrementalGraph(capabilities, db, [
        {
            output: "leaf(x)",
            inputs: [],
            computor: async (_i, _o, b) => ({ type: "entry_description", description: "leaf " + b[0] + "=" + String(world[b[0]]) }),
            isDeterministic: false,
            hasSideEffects: false,
        },
        {
            output: "wrap(x)",
            inputs: ["leaf(x)"],
            computor: async (i) => ({ type: "entry_description", description: "wrap " + String(i[0]?.description) }),
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "pair(x)",
            inputs: ["wrap(x)", "leaf(x)"],
            computor: async (i) => ({ type: "entry_description", description: "pair " + String(i[0]?.description) + "/" + String(i[1]?.description) }),
            isDeterministic: true,
            hasSideEffects: false,
        },
    ]);
}

/**
 * @param {*} host
 * @param {(graph: *) => Promise<unknown>} fn
 */
async function withGraph(host, fn) {
    const db = await getRootDatabase(host.capabilities);
    try { return await fn(await graphOf(host.capabilities, db, host.world)); } finally { await db.close(); }
}

/**
 * @param {*} host
 */
async function sync(host) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(host.capabilities, OPTIONS());
}

/**
 * Every node the active replica's graph materializes, keyed by canonical semantic node key,
 * with the facts a projection determines apart from the device-allocated NodeIdentifier:
 * payload, timestamps, freshness and which current inputs it is valid against.
 * @param {*} storage
 * @param {*} lookup
 * @param {*} graphScheme
 * @returns {Promise<Map<string, string>>}
 */
async function readGraphContent(storage, lookup, graphScheme) {
    const content = new Map();
    for (const [nodeIdentifier, nodeKeyString] of lookup.serialized) {
        const [timestamps, value, freshness] = await Promise.all([
            storage.timestamps.get(nodeIdentifier),
            storage.values.get(nodeIdentifier),
            storage.freshness.get(nodeIdentifier),
        ]);
        const validInputs = [];
        for (const inputKey of deriveInputPositions(graphScheme, nodeKeyString)) {
            const inputIdentifier = lookup.keyToId.get(nodeKeyStringToString(inputKey));
            if (inputIdentifier === undefined) continue;
            const dependents = await storage.valid.get(inputIdentifier) ?? [];
            if (dependents.some((id) => nodeIdentifierToString(id) === nodeIdentifierToString(nodeIdentifier))) {
                validInputs.push(nodeKeyStringToString(inputKey));
            }
        }
        content.set(nodeKeyStringToString(nodeKeyString), JSON.stringify({
            value,
            createdAt: timestamps?.createdAt,
            modifiedAt: timestamps?.modifiedAt,
            freshness,
            validInputs: validInputs.sort(),
        }));
    }
    return content;
}

/**
 * The host's active replica: whether it replays to its graph, its retained records and its
 * graph content by semantic key.
 * @param {*} host
 * @returns {Promise<{check: string | undefined, records: Map<string, string>, graph: Map<string, string>, signature: string, writer: string}>}
 */
async function stateOf(host) {
    const db = await getRootDatabase(host.capabilities);
    try {
        const author = makeJournalAuthor(db.getFingerprint());
        if (author instanceof Error) throw author;
        const storage = db.getSchemaStorage();
        const lookup = db.getActiveIdentifierLookup();
        const graphScheme = parseGraphScheme(await storage.global.get(GRAPH_SCHEME_KEY));
        let check;
        try {
            await verifyTargetReplica(storage, lookup, graphScheme, author, "active");
        } catch (error) {
            check = String(error && error.message ? error.message : error);
        }
        const committed = await readCommittedWriterState(storage.journal, journalAuthorToString(author));
        if (committed instanceof Error) throw committed;
        const retained = await readRetainedJournal(storage.journal, committed);
        if (retained instanceof Error) throw retained;
        const records = new Map();
        for (const [, stream] of retained) {
            for (const record of stream) records.set(journalRecordIdToString(record.id), encodeJournalRecord(record));
        }
        const graph = await readGraphContent(storage, lookup, graphScheme);
        const signature = JSON.stringify([[...records].sort(), [...graph].sort()]);
        return { check, records, graph, signature, writer: db.getFingerprint() };
    } finally {
        await db.close();
    }
}

/**
 * The first few differences between two maps, for a readable failure.
 * @param {Map<string, string>} a
 * @param {Map<string, string>} b
 * @returns {string[]}
 */
function mapDifferences(a, b) {
    const out = [];
    for (const [k, v] of a) {
        if (!b.has(k)) out.push("only first has " + k);
        else if (b.get(k) !== v) out.push(k + ": " + v + " vs " + b.get(k));
    }
    for (const k of b.keys()) if (!a.has(k)) out.push("only second has " + k);
    return out.slice(0, 6);
}

/**
 * Three devices on one grant store. Each in turn joins through an invitation link,
 * materializes one leaf and synchronizes, so each has published and has seen the devices
 * set up before it.
 */
async function buildWorld() {
    const store = await makeSkryniaWorld();
    const hosts = HOSTS.map((name, index) => {
        const capabilities = hostCapabilities(name);
        capabilities.datetime.advanceByDuration(fromMinutes(index));
        return { name, capabilities, world: Object.fromEntries(ARGS.map((a) => [a, name + "0"])), changes: 0 };
    });
    for (const host of hosts) {
        await joinHost(host.capabilities, store, host.name);
        await withGraph(host, (g) => g.pull("leaf", [host.name]));
        await sync(host);
    }
    return { store, hosts };
}

/**
 * Run one seeded schedule and return the log of steps and every failure found.
 * @param {number} seed
 * @param {number} steps
 */
async function runSchedule(seed, steps) {
    const random = seeded(seed * 7919 + 17);
    const { hosts } = await buildWorld();
    const log = [];
    const failures = [];
    try {
        for (const host of hosts) {
            const s = await stateOf(host);
            if (s.check !== undefined) failures.push("setup, " + host.name + ": " + s.check);
        }

        for (let step = 0; step < steps; step += 1) {
            for (const host of hosts) host.capabilities.datetime.advanceByDuration(fromMinutes(1 + Math.floor(random() * 3)));
            const host = pick(random, hosts);
            const roll = random();
            let action;
            if (roll < 0.45) {
                const family = pick(random, FAMILIES);
                const arg = pick(random, ARGS);
                action = "pull " + family + "(" + arg + ")";
                await withGraph(host, (g) => g.pull(family, [arg]));
            } else if (roll < 0.7) {
                const arg = pick(random, ARGS);
                host.changes += 1;
                host.world[arg] = host.name + "-" + String(host.changes);
                action = "change " + arg + " and invalidate leaf(" + arg + ")";
                await withGraph(host, (g) => g.invalidate("leaf", [arg]));
            } else {
                action = "sync";
                try {
                    await sync(host);
                } catch (error) {
                    action += " (error: " + String(error && error.message ? error.message : error) + ")";
                    failures.push("step " + step + ", " + host.name + " " + action);
                }
            }
            log.push(step + ": " + host.name + " " + action);
            const s = await stateOf(host);
            if (s.check !== undefined) failures.push("step " + step + ", " + host.name + " after " + action + ": " + s.check);
        }

        // Settle: round-robin synchronizations until two whole rounds in a row change
        // nothing. One quiet round is not enough: a synchronization pushes its host's
        // branch before it merges, so a host's pushed branch can still lag what it merged
        // during a round that changed no host locally.
        let previous = await Promise.all(hosts.map(stateOf));
        let settled = false;
        let quietRounds = 0;
        let rounds = 0;
        while (!settled && rounds < MAX_SETTLE_ROUNDS) {
            rounds += 1;
            for (const host of hosts) {
                try {
                    await sync(host);
                } catch (error) {
                    failures.push("settle round " + rounds + ", " + host.name + " sync: " + String(error && error.message ? error.message : error));
                }
            }
            const current = await Promise.all(hosts.map(stateOf));
            const quiet = current.every((s, i) => s.signature === previous[i].signature);
            quietRounds = quiet ? quietRounds + 1 : 0;
            settled = quietRounds >= 2;
            log.push("settle round " + rounds + ": " + current.map((c, i) => hosts[i].name + " (writer " + c.writer + ") gained " +
                ([...c.records.keys()].filter((k) => !previous[i].records.has(k)).join(",") || "nothing")).join(" | "));
            previous = current;
        }
        log.push("settled after " + rounds + " rounds: " + settled);
        if (!settled) failures.push("no quiescent round within " + MAX_SETTLE_ROUNDS + " rounds");

        for (let i = 0; i < hosts.length; i += 1) {
            if (previous[i].check !== undefined) failures.push("final, " + hosts[i].name + ": " + previous[i].check);
        }
        for (let i = 1; i < hosts.length; i += 1) {
            const records = mapDifferences(previous[0].records, previous[i].records);
            if (records.length > 0) failures.push("records " + hosts[0].name + " vs " + hosts[i].name + ": " + records.join("; "));
            const graph = mapDifferences(previous[0].graph, previous[i].graph);
            if (graph.length > 0) failures.push("graph " + hosts[0].name + " vs " + hosts[i].name + ": " + graph.join("; "));
        }
        return { log, failures, records: previous[0].records.size, graph: previous[0].graph, rounds };
    } finally {
        for (const host of hosts) {
            fs.rmSync(path.dirname(path.dirname(host.capabilities.environment.workingDirectory())), { recursive: true, force: true });
        }
    }
}

describe("Skrynia transport: randomized convergence through real databases and the grant store", () => {
    test.each(SEEDS)("seed %i: every step replays, and the settled hosts hold the same records and graph", async (seed) => {
        const result = await runSchedule(seed, STEPS);
        if (process.env.JOURNAL_SPEC_DEBUG) {
            console.log(["seed " + seed, ...result.log, "records " + result.records, ...[...result.graph].sort().map(([k, v]) => k + " " + v)].join("\n"));
        }
        expect({ failures: result.failures, log: result.failures.length > 0 ? result.log : [] })
            .toEqual({ failures: [], log: [] });
        // Not vacuous: every host's own setup leaf reached the settled graph through the store.
        const keys = [...result.graph.keys()].join("\n");
        for (const host of HOSTS) expect(keys).toContain('"head":"leaf","args":["' + host + '"]');
    });
});
