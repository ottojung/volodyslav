/**
 * Two hosts synchronizing through a real Git remote, timed at several graph sizes.
 *
 * This is a benchmark, not a test: it is skipped unless `VOLODYSLAV_SYNC_BENCH` is set,
 * and `scripts/bench-journal-sync` runs it. Each size N builds a graph of N wrapped pairs
 * (about 2N nodes) on host A, lets both hosts settle, then adds three wrapped pairs (six
 * nodes) on A and times the synchronization of that change on both hosts, then does the
 * same once more. It prints one
 * JSON line per size, with wall-clock milliseconds and the Git calls each host made.
 *
 * Environment:
 * - `VOLODYSLAV_SYNC_BENCH_SIZES` — comma-separated N values, default `200,800`;
 * - `VOLODYSLAV_SYNC_BENCH_OUT` — a file to append the JSON lines to, as well as printing them.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { getRootDatabase, synchronizeNoLock } = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isSourceSnapshotIncorporated,
} = require("../src/generators/incremental_graph");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { syncJournalReceiverFromHeld, syncJournalReceiverToSource } = require("./merge_rules_helpers");

const ENABLED = process.env["VOLODYSLAV_SYNC_BENCH"] !== undefined;
const SIZES = (process.env["VOLODYSLAV_SYNC_BENCH_SIZES"] ?? "200,800").split(",").map(Number);
const OUT = process.env["VOLODYSLAV_SYNC_BENCH_OUT"] || undefined;

jest.setTimeout(6 * 3600 * 1000);

function hostCapabilities(hostname, remote) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.environment.hostname = () => hostname;
    capabilities.environment.generatorsRepository = () => remote;
    return capabilities;
}

async function graphOf(capabilities, db) {
    return await createIncrementalGraph(capabilities, db, [
        {
            output: "leaf(x)",
            inputs: [],
            computor: async (_inputs, _old, bindings) => ({ type: "entry_description", description: "leaf " + String(bindings[0]) }),
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "wrap(x)",
            inputs: ["leaf(x)"],
            computor: async (inputs) => ({ type: "entry_description", description: "wrap " + String(inputs[0]?.description) }),
            isDeterministic: true,
            hasSideEffects: false,
        },
    ]);
}

const OPTIONS = {
    journalSync: syncJournalReceiverToSource,
    journalSourceIncorporated: isSourceSnapshotIncorporated,
    journalSyncFromHeld: syncJournalReceiverFromHeld,
};

async function timed(run) {
    const start = process.hrtime.bigint();
    await run();
    return Math.round(Number(process.hrtime.bigint() - start) / 1e6);
}

/** Count the Git calls an installation makes from now on. */
function countGitCalls(capabilities) {
    const counter = { calls: 0 };
    const original = capabilities.git;
    const wrapped = Object.create(original);
    wrapped.call = (...args) => {
        counter.calls += 1;
        return original.call(...args);
    };
    wrapped.callWithInput = (...args) => {
        counter.calls += 1;
        return original.callWithInput(...args);
    };
    capabilities.git = wrapped;
    return counter;
}

/** Push an empty seed commit as each host's own branch, which a first synchronization clones. */
async function seedRemote(capabilities, remote, hostname) {
    const workTree = fs.mkdtempSync(path.join(os.tmpdir(), "bench-seed-"));
    const git = (...args) => capabilities.git.call("-C", workTree, "-c", "user.name=v", "-c", "user.email=v", ...args);
    try {
        await capabilities.git.call("init", "--quiet", "--initial-branch", hostname + "-main", "--", workTree);
        await git("commit", "--quiet", "--allow-empty", "-m", "seed");
        await git("remote", "add", "origin", "--", remote);
        await git("push", "--quiet", "origin", "HEAD:refs/heads/" + hostname + "-main");
    } finally {
        fs.rmSync(workTree, { recursive: true, force: true });
    }
}

async function pullAll(capabilities, keys) {
    const db = await getRootDatabase(capabilities);
    try {
        const graph = await graphOf(capabilities, db);
        for (const key of keys) await graph.pull("wrap", [key]);
    } finally {
        await db.close();
    }
}

(ENABLED ? describe : describe.skip)("journal synchronization benchmark", () => {
    test.each(SIZES)("N=%i", async (size) => {
        const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bench-remote-")), "remote.git");
        const hostA = hostCapabilities("host-a", remote);
        const hostB = hostCapabilities("host-b", remote);
        await hostA.git.call("init", "--bare", "--quiet", "--", remote);
        await seedRemote(hostA, remote, "host-a");
        await pullAll(hostA, Array.from({ length: size }, (_, i) => "k" + i));
        await pullAll(hostB, ["own"]);

        const row = { N: size };
        row.firstSyncA = await timed(() => synchronizeNoLock(hostA, OPTIONS));
        await seedRemote(hostB, remote, "host-b");
        row.firstSyncB = await timed(() => synchronizeNoLock(hostB, OPTIONS));
        row.secondSyncA = await timed(() => synchronizeNoLock(hostA, OPTIONS));
        row.secondSyncB = await timed(() => synchronizeNoLock(hostB, OPTIONS));

        row.openAndAddNodeMs = await timed(() => pullAll(hostA, ["n0"]));
        await pullAll(hostA, ["n1", "n2"]);
        const gitA = countGitCalls(hostA);
        row.changeSyncA = await timed(() => synchronizeNoLock(hostA, OPTIONS));
        row.gitCallsA = gitA.calls;
        const gitB = countGitCalls(hostB);
        row.changeSyncB = await timed(() => synchronizeNoLock(hostB, OPTIONS));
        row.gitCallsB = gitB.calls;
        row.openAndAddNodeAfterSyncMs = await timed(() => pullAll(hostB, ["own2"]));

        // A second change of the same size: the first held synchronization after the
        // ordinary path loads the retained state, and this one reuses it.
        await pullAll(hostA, ["n3", "n4", "n5"]);
        row.secondChangeSyncA = await timed(() => synchronizeNoLock(hostA, OPTIONS));
        row.secondChangeSyncB = await timed(() => synchronizeNoLock(hostB, OPTIONS));

        const line = JSON.stringify(row);
        if (OUT !== undefined) fs.appendFileSync(OUT, line + "\n");
        process.stdout.write(line + "\n");
        expect(row.changeSyncB).toBeGreaterThan(0);
    });
});
