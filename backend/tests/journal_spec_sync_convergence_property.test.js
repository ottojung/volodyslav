/**
 * Journal spec check: a randomized model-based check of `$id-4464408832385718`
 * (convergence) and `$id-5631842079463518` (host-count settling bound), stronger than
 * `journal_sync_convergence.test.js` in three ways:
 *
 * - histories are produced by a random schedule of local writes and pairwise syncs, so
 *   writers observe each other (cross-writer contexts and validation bases), the same
 *   node is materialized by several writers and re-materialized, and sync normalization
 *   (Delete/Invalidate reason "sync") actually happens;
 * - convergence is checked as the intent states it: equal writer frontiers and identical
 *   records at every retained coordinate, not only equivalent projections;
 * - the settling schedule is checked from every random quiescent state, together with
 *   "the broadcast authors no normalization" and "a further round is a no-op".
 *
 * This runs at the oracle level (`synchronizeRetainedJournal`), not through the staged
 * LevelDB publication.
 */

const {
    journalAuthorToString,
    makeAuthorityTime,
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeReplicaSource,
    makeValidateEvent,
    makeValueEvent,
    makeValidationBasisEntry,
    nodeKeyToCanonicalString,
    encodeJournalRecord,
} = require("../src/generators/incremental_graph/journal");
const { withCollectedRecords } = require("./journal_record_growth_helper");
const { SnapshotIdentityClass, synchronizeRetainedJournal } = require("../src/generators/incremental_graph/journal_sync");
const { projectRetainedReplay } = require("../src/generators/incremental_graph/journal_retained");
const { buildRetainedReplayState } = require("./merge_rules_helpers");

jest.setTimeout(240000);

const NODES = [1, 2, 3, 4].map((id) => ({ head: "event", args: [{ id }] }));
const KEYS = NODES.map((n) => nodeKeyToCanonicalString(n));
// 1 -> 2 -> 3, and 4 reads 1 and 3 (a diamond).
const INPUTS = new Map([[KEYS[1], [KEYS[0]]], [KEYS[2], [KEYS[1]]], [KEYS[3], [KEYS[0], KEYS[2]]]]);
const inputsOf = (k) => INPUTS.get(k) ?? [];
const NOW = "2020-01-01T00:00:00.000Z";

function made(value) {
    if (value instanceof Error) throw new Error("fixture: " + value.message);
    return value;
}
function seeded(seed) {
    let s = seed;
    return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
}
const name = (r) => journalAuthorToString(r.id.author);
const seq = (r) => Number(String(r.id.sequence.__value ?? r.id.sequence));

function replicaOf(records) {
    const by = new Map();
    for (const r of records) { const s = by.get(name(r)) ?? []; s.push(r); by.set(name(r), s); }
    for (const s of by.values()) s.sort((a, b) => seq(a) - seq(b));
    return makeJournalReplica([...by.entries()]);
}
function frontierOf(records) {
    const f = new Map();
    for (const r of records) f.set(name(r), Math.max(f.get(name(r)) ?? 0, seq(r)));
    return f;
}
async function stateOf(records, writer) {
    const built = await buildRetainedReplayState({
        source: makeReplicaSource(replicaOf(records)), localWriter: makeJournalAuthor(writer), currentInputKeysOfNode: inputsOf,
    });
    if ("error" in built) throw built.error;
    return built.state;
}
async function projectionOf(records, writer) {
    const p = projectRetainedReplay(await stateOf(records, writer));
    if ("error" in p) throw p.error;
    return p;
}

function makeWorld(hostCount, random) {
    let clock = 10;
    const tick = () => { clock += 1; return clock; };
    const hosts = [...Array(hostCount).keys()].map((i) => ({ writer: String.fromCharCode(97 + i).repeat(9), records: [] }));

    async function localWrite(host) {
        const projection = await projectionOf(host.records, host.writer);
        const present = new Map(projection.occurrences.map((o) => [o.nodeKeyString, o]));
        const ready = NODES.filter((n, i) => inputsOf(KEYS[i]).every((k) => present.has(k)));
        if (ready.length === 0) return;
        const node = ready[Math.floor(random() * ready.length)];
        const key = nodeKeyToCanonicalString(node);
        const front = frontierOf(host.records);
        const own = front.get(host.writer) ?? 0;
        const ctx = (ownPrefix) => made(makeJournalFrontierFromText(
            [...front.entries()].filter(([w]) => w !== host.writer).map(([w, q]) => [w, String(q)])
                .concat(ownPrefix > 0 ? [[host.writer, String(ownPrefix)]] : [])
        ));
        const valueId = host.writer + ":" + String(own + 1);
        const value = made(makeValueEvent({ id: valueId, context: ctx(own), authorityTime: makeAuthorityTime(tick(), "0"), node },
            String(node.args[0].id) + "-" + host.writer, { type: "entry_description", description: host.writer + tick() }, NOW, NOW, "compute"));
        const basis = inputsOf(key).map((k) => makeValidationBasisEntry(NODES[KEYS.indexOf(k)], present.get(k).valueId));
        const validate = made(makeValidateEvent({ id: host.writer + ":" + String(own + 2), context: ctx(own + 1),
            authorityTime: makeAuthorityTime(tick(), "0"), node }, valueId, basis, "compute"));
        host.records = [...host.records, value, validate];
    }

    async function sync(receiver, source) {
        const own = receiver.records.filter((r) => name(r) === receiver.writer);
        const last = own[own.length - 1];
        const high = tick();
        const identity = new SnapshotIdentityClass("v1", "scheme");
        const result = await withCollectedRecords(await synchronizeRetainedJournal({
            receiver: makeReplicaSource(replicaOf(receiver.records)),
            source: makeReplicaSource(replicaOf(source.records)),
            localWriter: makeJournalAuthor(receiver.writer),
            committed: {
                localWriter: makeJournalAuthor(receiver.writer),
                writerHead: last === undefined ? { __value: "0" } : last.id.sequence,
                committedFrontier: made(makeJournalFrontierFromText(last === undefined ? [] : [[receiver.writer, String(seq(last))]])),
                authorityHighWater: makeAuthorityTime(high, "0"),
                allocatorWatermark: 0,
            },
            observedHighWater: makeAuthorityTime(high, "0"),
            publicationInstant: tick(),
            currentInputKeysOfNode: inputsOf,
            receiverIdentity: identity,
            sourceIdentity: identity,
            retainedState: await stateOf(receiver.records, receiver.writer),
        }));
        if (!("outcome" in result)) throw new Error("sync failed: " + result.error.name + ": " + result.error.message);
        clock += 10;
        const outcome = result.outcome;
        const authored = outcome.publication.records.length;
        if (outcome.stateAdvancing) receiver.records = [...receiver.records, ...outcome.records];
        return { advancing: outcome.stateAdvancing, authored };
    }
    return { hosts, localWrite, sync };
}

function copyHosts(hosts) { return hosts.map((h) => ({ writer: h.writer, records: [...h.records] })); }
const recordSet = (records) => new Set(records.map((r) => name(r) + ":" + seq(r) + "=" + encodeJournalRecord(r)));
async function signature(host) {
    const p = await projectionOf(host.records, host.writer);
    return JSON.stringify(p.occurrences.map((o) => [o.nodeKeyString, o.valueId, o.fresh]).sort());
}

describe("Journal spec: randomized convergence and settling", () => {
    const cases = [];
    for (const hostCount of [2, 3, 4]) for (let seed = 1; seed <= 25; seed += 1) cases.push([hostCount, seed]);
    let normalizations = 0;

    test.each(cases)("H=%i seed=%i: settles within 2(H-1), converges with identical records, then no-op", async (hostCount, seed) => {
        const random = seeded(seed * 7919 + hostCount);
        const world = makeWorld(hostCount, random);
        const { hosts } = world;
        for (let step = 0; step < 40; step += 1) {
            const a = hosts[Math.floor(random() * hostCount)];
            if (random() < 0.55) await world.localWrite(a);
            else {
                const b = hosts[Math.floor(random() * hostCount)];
                if (a !== b) normalizations += (await world.sync(a, b)).authored;
            }
        }

        // Settling schedule from the quiescent state, on a copy.
        const settled = copyHosts(hosts);
        const settleWorld = { ...world };
        let advancing = 0;
        let broadcastAuthored = 0;
        for (let i = 1; i < hostCount; i += 1) if ((await world.sync(settled[0], settled[i])).advancing) advancing += 1;
        for (let i = 1; i < hostCount; i += 1) {
            const r = await world.sync(settled[i], settled[0]);
            if (r.advancing) advancing += 1;
            broadcastAuthored += r.authored;
        }
        void settleWorld;
        expect(advancing).toBeLessThanOrEqual(2 * (hostCount - 1));
        expect(broadcastAuthored).toBe(0);
        const settledSets = settled.map((h) => [...recordSet(h.records)].sort().join("\n"));
        for (const s of settledSets) expect(s).toBe(settledSets[0]);
        const settledSigs = await Promise.all(settled.map(signature));
        for (const s of settledSigs) expect(s).toBe(settledSigs[0]);
        const redundant = [];
        for (const r of settled) for (const s of settled) if (r !== s) redundant.push((await world.sync(r, s)).advancing);
        expect(redundant.every((advancing) => advancing === false)).toBe(true);

        // Fair round-robin convergence from the same quiescent state.
        let changed = true;
        let rounds = 0;
        while (changed && rounds < 20) {
            changed = false; rounds += 1;
            for (const r of hosts) for (const s of hosts) if (r !== s && (await world.sync(r, s)).advancing) changed = true;
        }
        global.__journalSpecRecords = (global.__journalSpecRecords ?? 0) + hosts[0].records.length;
        expect(changed).toBe(false);
        const sets = hosts.map((h) => [...recordSet(h.records)].sort().join("\n"));
        for (const s of sets) expect(s).toBe(sets[0]);
        const sigs = await Promise.all(hosts.map(signature));
        for (const s of sigs) expect(s).toBe(sigs[0]);
    });

    test("the random schedules exercised sync normalization at least once", () => {
        if (process.env.JOURNAL_SPEC_DEBUG) console.log("normalizations", normalizations, "records", global.__journalSpecRecords);
        expect(normalizations).toBeGreaterThan(0);
    });
});
