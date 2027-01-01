/**
 * The Skrynia transport's protocol rules, through real databases and an in-memory grant
 * service (`docs/specs/skrynia-journal-sync.md`, `docs/specs/skrynia-failure-and-offline.md`).
 */

const {
    getRootDatabase,
    isSyncMergeAggregateError,
} = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    queryInstallationRecovery,
    isRecoveryExists,
    isRecoveryDefinitelyAbsent,
    restoreAbsentFrom,
    resetJournalReceiverToSnapshot,
    skryniaSync,
} = require("../src/generators/incremental_graph");
const skrynia = require("../src/skrynia");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld, NO_MERGE_RULES, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(120000);

const OPTIONS = skryniaSyncOptions();

function hostCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    return capabilities;
}

/** @param {Record<string, string>} world */
function nodeDefs(world) {
    return [
        {
            output: "leaf(x)", inputs: [],
            computor: async (_i, _o, b) => ({ type: "entry_description", description: "leaf " + b[0] + "=" + String(world[b[0]]) }),
            isDeterministic: false, hasSideEffects: false,
        },
        {
            output: "wrap(x)", inputs: ["leaf(x)"],
            computor: async (i) => ({ type: "entry_description", description: "wrap " + String(i[0]?.description) }),
            isDeterministic: true, hasSideEffects: false,
        },
    ];
}

/**
 * @param {*} host
 * @param {(graph: *, db: *) => Promise<unknown>} fn
 */
async function withGraph(host, fn) {
    const db = await getRootDatabase(host.capabilities);
    try { return await fn(await createIncrementalGraph(host.capabilities, db, nodeDefs(host.world)), db); } finally { await db.close(); }
}

/** @param {*} host */
async function sync(host) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(host.capabilities, OPTIONS);
}

/** @param {*} host @param {string} node @param {string} arg */
async function valueOf(host, node, arg) {
    return await withGraph(host, async (g) => (await g.pull(node, [arg]))?.description);
}

/**
 * @param {*} world
 * @param {string} name
 */
async function makeHost(world, name) {
    const capabilities = hostCapabilities();
    const { device } = await joinHost(capabilities, world, name);
    return { name, capabilities, device, world: { a: name + "-a", b: name + "-b" } };
}

/** @param {*} world @param {*} host */
function stateOf(world, host) {
    const bytes = world.store.peek(skrynia.stateKey(world.install.root, host.device));
    return bytes === undefined ? undefined : skrynia.parseDeviceState(bytes);
}

describe("Skrynia synchronization", () => {
    test("a device imports another device's records, and a repeated sync publishes nothing new", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        const b = await makeHost(world, "b");
        await valueOf(a, "wrap", "a");
        await sync(a);
        await valueOf(b, "leaf", "b");
        await sync(b);
        // b imported a's records, so b's graph holds a's value of leaf(a) without computing it.
        expect(await valueOf(b, "leaf", "a")).toBe("leaf a=a-a");
        // The next sync republishes a's records in b's folder; after that nothing is new.
        await sync(b);
        const counter = stateOf(world, b)?.counter;
        await sync(b);
        expect(stateOf(world, b)?.counter).toBe(counter);
        await sync(a);
        expect(await valueOf(a, "leaf", "b")).toBe("leaf b=b-b");
    });

    test("a lost acknowledgement of the state swap is settled by reading the state", async () => {
        let lose = 0;
        const world = await makeSkryniaWorld({
            faults: ({ op, key }) => (op === "modify" && key?.endsWith("/state") && lose-- > 0 ? "lose-reply-after-commit" : undefined),
        });
        const a = await makeHost(world, "a");
        await valueOf(a, "leaf", "a");
        await sync(a);
        await valueOf(a, "leaf", "b");
        lose = 1;
        await sync(a);
        expect(stateOf(world, a)?.counter).toBe(2);
        await sync(a);
        expect(stateOf(world, a)?.counter).toBe(2);
    });

    test("lost replies before commit and busy refusals are retried safely", async () => {
        let faults = 0;
        const world = await makeSkryniaWorld({
            faults: ({ op }) => {
                if (faults <= 0 || (op !== "create" && op !== "modify")) return undefined;
                faults -= 1;
                return faults % 2 === 0 ? "busy" : "lose-reply-before-commit";
            },
        });
        const a = await makeHost(world, "a");
        const b = await makeHost(world, "b");
        await valueOf(a, "wrap", "a");
        await valueOf(b, "leaf", "b");
        faults = 6;
        for (let i = 0; i < 4; i += 1) {
            try { await sync(a); break; } catch (error) { if (i === 3) throw error; }
        }
        await sync(b);
        expect(await valueOf(b, "leaf", "a")).toBe("leaf a=a-a");
    });

    test("a device whose folder another installation wrote stops publishing", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        await valueOf(a, "leaf", "a");
        await sync(a);
        const key = skrynia.stateKey(world.install.root, a.device);
        const state = skrynia.parseDeviceState(world.store.peek(key));
        world.store.poke(key, skrynia.fromUtf8(skrynia.serializeDeviceState({ ...state, counter: state.counter + 5 })));
        await valueOf(a, "leaf", "b");
        await expect(sync(a)).rejects.toThrow(/used by another installation/);
    });

    test("a folder restored from an older backup is noticed by its own device and by peers", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        const b = await makeHost(world, "b");
        await valueOf(a, "leaf", "a");
        await valueOf(b, "leaf", "b");
        await sync(a);
        const key = skrynia.stateKey(world.install.root, a.device);
        const backup = world.store.peek(key);
        await valueOf(a, "leaf", "b");
        await sync(a);
        await sync(b);
        // Only a's folder goes back: b's own folder stays as it is.
        world.store.poke(key, skrynia.fromUtf8(backup));
        await expect(sync(b)).rejects.toThrow(/went from 2 to 1/);
        await valueOf(a, "wrap", "a");
        await expect(sync(a)).rejects.toThrow(/older than its confirmed/);
    });

    test("a database that lost a record it already published refuses to publish", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        await valueOf(a, "leaf", "a");
        await sync(a);
        const state = stateOf(world, a);
        const [author, coverage] = Object.entries(state.authors)[0];
        await withGraph(a, async (_g, db) => {
            const journal = db.replicaJournalSublevel(db.currentReplicaName());
            for await (const [key] of journal.iterator({ reverse: true, limit: 1, lt: "record|" + author + "|zzz" })) {
                await journal.del(key);
            }
        });
        expect(coverage.end).not.toBe("0");
        await expect(sync(a)).rejects.toThrow(/lost record|behind its own published/);
    });

    test("one device cannot write another device's folder", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        const b = await makeHost(world, "b");
        const transport = await skryniaSync.openJoinedTransport(a.capabilities);
        try {
            await expect(transport.client.create(transport.settings.tokens.own,
                skrynia.stateKey(world.install.root, b.device), skrynia.utf8("{}"))).rejects.toThrow(/location_not_authorized/);
        } finally {
            await transport.store.close();
        }
    });

    test("one failing peer does not stop the others", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        const b = await makeHost(world, "b");
        const c = await makeHost(world, "c");
        await valueOf(a, "leaf", "a");
        await sync(a);
        await valueOf(b, "leaf", "b");
        await sync(b);
        const key = skrynia.stateKey(world.install.root, b.device);
        world.store.poke(key, "not a state");
        await valueOf(c, "leaf", "b");
        const failure = await sync(c).catch((error) => error);
        expect(isSyncMergeAggregateError(failure)).toBe(true);
        expect(await valueOf(c, "leaf", "a")).toBe("leaf a=a-a");
    });

    test("a re-issued device continues its writer in a new folder, and its link works once", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        await valueOf(a, "wrap", "a");
        await sync(a);
        const writer = await withGraph(a, async (_g, db) => db.getFingerprint());

        const restore = await world.invite("a again", { restoreFrom: a.device });
        const first = hostCapabilities();
        first.grantTransport = world.store.transport;
        first.mediaLibrary = a.capabilities.mediaLibrary;
        await skryniaSync.joinWithInvitationLink(first, restore.link);
        const answer = await queryInstallationRecovery(skryniaSync.skryniaInstallationRecoverySource(first, NO_MERGE_RULES));
        expect(isRecoveryExists(answer)).toBe(true);
        await restoreAbsentFrom(first, answer.snapshot, NO_MERGE_RULES);
        const restored = { name: "a2", capabilities: first, device: restore.device, world: a.world };
        expect(await withGraph(restored, async (_g, db) => db.getFingerprint())).toBe(writer);
        await valueOf(restored, "leaf", "b");
        await sync(restored);
        expect(stateOf(world, restored)?.fingerprint).toBe(writer);

        const second = hostCapabilities();
        second.grantTransport = world.store.transport;
        await expect(skryniaSync.joinWithInvitationLink(second, restore.link)).rejects.toThrow(/already used/);

        // The restore disconnected the old device (and revoked its tokens): it says so
        // and writes nothing.
        await valueOf(a, "leaf", "b");
        const before = world.store.peek(skrynia.stateKey(world.install.root, a.device));
        await expect(sync(a)).rejects.toThrow(/this device is disconnected/);
        expect(world.store.peek(skrynia.stateKey(world.install.root, a.device))).toEqual(before);
    });

    test("a new device whose invitation names no folder to continue is created fresh", async () => {
        const world = await makeSkryniaWorld();
        const capabilities = hostCapabilities();
        await joinHost(capabilities, world, "fresh");
        const answer = await queryInstallationRecovery(skryniaSync.skryniaInstallationRecoverySource(capabilities, NO_MERGE_RULES));
        expect(isRecoveryDefinitelyAbsent(answer)).toBe(true);
    });

    test("a reset projects the target device from its records and keeps the receiver's identity", async () => {
        const world = await makeSkryniaWorld();
        const a = await makeHost(world, "a");
        const b = await makeHost(world, "b");
        await valueOf(a, "wrap", "a");
        await sync(a);
        await valueOf(b, "wrap", "b");
        await sync(b);
        const writer = await withGraph(b, async (_g, db) => db.getFingerprint());
        await skryniaSync.resetSkryniaNoLock(b.capabilities, { target: "a", journalReset: (request) => resetJournalReceiverToSnapshot({ ...request, mergeOf: NO_MERGE_RULES }), mergeOf: NO_MERGE_RULES });
        expect(await withGraph(b, async (_g, db) => db.getFingerprint())).toBe(writer);
        expect(await valueOf(b, "wrap", "a")).toBe("wrap leaf a=a-a");
        await sync(b);
        await sync(a);
    });
});
