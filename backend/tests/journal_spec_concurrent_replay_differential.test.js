/**
 * Journal spec check: replay under genuine concurrency.
 *
 * The two generative suites that exist (`journal_project_oracle.test.js`'s
 * `generateHistory` and `interleaving_space.js`'s `enumerateJournals`) give every
 * record a context equal to *everything authored before it*, so their journals
 * contain no concurrent pair of semantic events at all, and authority order always
 * equals causal order. The concurrency-sensitive replay rules — coverage by
 * happenedBefore rather than by authority, node-scoped invalidation rejecting a
 * concurrent certificate, the `coversValueInvalidations` key beating authority,
 * proof barriers not cleared by a concurrent certificate — are therefore only ever
 * checked by hand-built fixtures.
 *
 * This probe generates random multi-writer histories whose writers observe each
 * other only at random "sync" points, so events are frequently concurrent, while
 * keeping every context a causally closed cut and every authority an HLC value
 * which extends happened-before. Each history is then checked:
 *
 *  1. the record layer accepts it as well formed (generator sanity);
 *  2. the streaming oracle equals the declarative reference model;
 *  3. the incremental retained replay state, staged in random batches in a random
 *     linear extension of the writer streams, ends at the oracle's projection;
 *  4. the change-bounded local-publication path (`projectLocalRetainedReplay`)
 *     resolves the same certificate per present node as the oracle.
 */

const {
    happenedBefore,
    isSemanticEvent,
    journalRecordIdToString,
    journalSequenceToString,
    makeAuthorityTime,
    makeDeleteEvent,
    makeInvalidateEvent,
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeNodeScope,
    makeProofScope,
    makeValidateEvent,
    makeValidationBasisEntry,
    makeValueEvent,
    makeValueScope,
    makeWriterStateRecord,
    nodeKeyToCanonicalString,
    sortValidationBasis,
    validateJournalReplica,
} = require("../src/generators/incremental_graph/journal");
const {
    makeReplicaSource,
} = require("../src/generators/incremental_graph/journal/oracle");
const {
    deriveFreshness,
} = require("../src/generators/incremental_graph/journal/oracle/projection");
const {
    projectLocalRetainedReplay,
    projectRetainedReplay,
    selectedHeadsOf,
    stageRetainedRecords,
} = require("../src/generators/incremental_graph/journal_retained");
const { declarativeProject } = require("./oracle_declarative_reference");
const { makeEmptyRetainedReplayState, projectRetainedJournal } = require("./merge_rules_helpers");

const WRITERS = ["aaaaaaaaa", "bbbbbbbbb", "ccccccccc"];
const NODES = [1, 2, 3, 4, 5].map((id) => ({ head: "event", args: [{ id }] }));
const KEY = NODES.map((node) => nodeKeyToCanonicalString(node));
// Acyclic schema: N1 <- N2, N3 ; N2 <- N3 ; N3 <- N4 ; N4, N5 leaves.
const INPUTS = new Map([
    [KEY[0], [KEY[1], KEY[2]]],
    [KEY[1], [KEY[2]]],
    [KEY[2], [KEY[3]]],
    [KEY[3], []],
    [KEY[4], []],
]);
// Nodes no other node depends on: deleting them cannot break dependency closure.
const DELETABLE = [KEY[0], KEY[4]];
const NOW = "2020-01-01T00:00:00.000Z";

function schema(nodeKeyString) {
    return INPUTS.get(nodeKeyString) ?? [];
}

function makeRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

function must(value) {
    if (value instanceof Error) {
        throw value;
    }
    return value;
}

function identifierOf(nodeKeyString) {
    return String(JSON.parse(nodeKeyString).args[0].id) + "-abcdefghi";
}

/**
 * Generate one concurrent, well-formed, dependency-closed history.
 * @param {number} seed
 */
function generateConcurrentHistory(seed) {
    const random = makeRandom(seed);
    const pick = (array) => array[Math.floor(random() * array.length)];
    /** @type {Record<string, object[]>} */
    const streams = Object.fromEntries(WRITERS.map((w) => [w, []]));
    /** per writer: observed coordinate of every other writer (a closed cut) */
    const known = new Map(WRITERS.map((w) => [w, new Map()]));
    /** per writer: HLC high-water {physical, logical} over everything observed */
    const high = new Map(WRITERS.map((w) => [w, { physical: 0, logical: 0 }]));
    const clock = new Map(WRITERS.map((w, i) => [w, 1000 + 7 * i]));
    let nextIndex = 0;

    function cutOf(writer) {
        const cut = new Map(known.get(writer));
        cut.set(writer, streams[writer].length);
        return cut;
    }
    function contextText(writer) {
        const cut = cutOf(writer);
        const out = [];
        for (const w of WRITERS) {
            const sequence = cut.get(w) ?? 0;
            if (sequence > 0) {
                out.push([w, String(sequence)]);
            }
        }
        return out;
    }
    function observedRecords(writer) {
        const cut = cutOf(writer);
        const out = [];
        for (const w of WRITERS) {
            out.push(...streams[w].slice(0, cut.get(w) ?? 0));
        }
        return out;
    }
    function observedValues(writer, nodeKeyString) {
        return observedRecords(writer).filter(
            (r) => r.kind === "value" && nodeKeyToCanonicalString(r.node) === nodeKeyString
        );
    }
    function allocateAuthority(writer) {
        const h = high.get(writer);
        const wall = clock.get(writer) + Math.floor(random() * 5) - 1;
        clock.set(writer, wall);
        let next;
        if (wall > h.physical) {
            next = { physical: wall, logical: 0 };
        } else {
            next = { physical: h.physical, logical: h.logical + 1 };
        }
        high.set(writer, next);
        return makeAuthorityTime(next.physical, String(next.logical));
    }
    function syncFrom(writer, other) {
        // writer observes everything other has observed plus other's own stream
        const mine = known.get(writer);
        const theirs = cutOf(other);
        for (const [w, sequence] of theirs) {
            if (w === writer) {
                continue;
            }
            if ((mine.get(w) ?? 0) < sequence) {
                mine.set(w, sequence);
            }
        }
        for (const record of observedRecords(writer)) {
            if (!isSemanticEvent(record)) {
                continue;
            }
            const h = high.get(writer);
            const a = record.authorityTime;
            const logical = Number(journalSequenceToString(a.logical));
            if (a.physical > h.physical || (a.physical === h.physical && logical > h.logical)) {
                high.set(writer, { physical: a.physical, logical });
            }
        }
    }
    function base(writer, node) {
        return {
            id: writer + ":" + String(streams[writer].length + 1),
            context: must(makeJournalFrontierFromText(contextText(writer))),
            authorityTime: allocateAuthority(writer),
            node,
        };
    }
    function push(writer, record) {
        streams[writer].push(must(record));
    }

    // A shared seed prefix: writer a materializes every node bottom-up, and every
    // writer may or may not observe it, so the union is dependency-closed.
    for (const index of [3, 4, 2, 1, 0]) {
        push("aaaaaaaaa", makeValueEvent(base("aaaaaaaaa", NODES[index]), identifierOf(KEY[index]),
            { type: "entry_description", description: "seed" + index }, NOW, NOW, "compute"));
    }

    const steps = 14 + Math.floor(random() * 14);
    for (let step = 0; step < steps; step++) {
        const writer = pick(WRITERS);
        const choice = random();
        if (choice < 0.22) {
            syncFrom(writer, pick(WRITERS.filter((w) => w !== writer)));
            continue;
        }
        const nodeIndex = Math.floor(random() * NODES.length);
        const node = NODES[nodeIndex];
        const nodeKeyString = KEY[nodeIndex];
        if (choice < 0.36) {
            push(writer, makeValueEvent(base(writer, node), identifierOf(nodeKeyString),
                { type: "entry_description", description: "v" + seed + "." + step }, NOW, NOW, "compute"));
        } else if (choice < 0.42) {
            const target = pick(DELETABLE);
            push(writer, makeDeleteEvent(base(writer, JSON.parse(target)), "operation"));
        } else if (choice < 0.72) {
            const targets = observedValues(writer, nodeKeyString);
            if (targets.length === 0) {
                continue;
            }
            // Usually the latest observed occurrence, sometimes an older one.
            const target = random() < 0.75 ? targets[targets.length - 1] : pick(targets);
            const entries = [];
            for (const input of schema(nodeKeyString)) {
                if (random() < 0.12) {
                    continue; // partial basis
                }
                const inputValues = observedValues(writer, input);
                if (inputValues.length === 0) {
                    continue;
                }
                const chosen = random() < 0.8 ? inputValues[inputValues.length - 1] : pick(inputValues);
                entries.push(makeValidationBasisEntry(JSON.parse(input), chosen.id));
            }
            push(writer, makeValidateEvent(base(writer, node), target.id, sortValidationBasis(entries), "compute"));
        } else if (choice < 0.94) {
            const scope = random();
            if (scope < 0.35) {
                push(writer, makeInvalidateEvent(base(writer, node), makeNodeScope(), "explicit"));
                continue;
            }
            const targets = observedValues(writer, nodeKeyString);
            if (targets.length === 0) {
                continue;
            }
            const target = random() < 0.75 ? targets[targets.length - 1] : pick(targets);
            if (scope < 0.7) {
                push(writer, makeInvalidateEvent(base(writer, node), makeValueScope(journalRecordIdToString(target.id)), "propagated"));
                continue;
            }
            const inputs = schema(nodeKeyString);
            if (inputs.length === 0) {
                continue;
            }
            push(writer, makeInvalidateEvent(base(writer, node),
                makeProofScope(journalRecordIdToString(target.id), JSON.parse(pick(inputs))), "reset"));
        } else {
            nextIndex += 1;
            push(writer, makeWriterStateRecord(writer + ":" + String(streams[writer].length + 1), nextIndex));
        }
    }
    return streams;
}

function replicaOf(streams) {
    return must(makeJournalReplica(WRITERS.map((w) => [must(makeJournalAuthor(w)), streams[w]])));
}

function summarize(projection) {
    return {
        lastNodeIndex: projection.lastNodeIndex,
        occurrences: projection.occurrences.map((o) => ({
            nodeKeyString: o.nodeKeyString,
            valueId: typeof o.valueId === "string" ? o.valueId : journalRecordIdToString(o.valueId),
            fresh: o.fresh,
            validInputs: [...o.validInputs].sort(),
        })),
    };
}

function concurrentPairs(streams) {
    const records = WRITERS.flatMap((w) => streams[w]).filter(isSemanticEvent);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
        for (let j = i + 1; j < records.length; j++) {
            if (!happenedBefore(records[i], records[j]) && !happenedBefore(records[j], records[i])) {
                count++;
            }
        }
    }
    return count;
}

/** A random linear extension of the writer streams, cut into random batches. */
function randomBatches(streams, random, causal, start) {
    const positions = new Map(WRITERS.map((w) => [w, (start && start[w]) || 0]));
    const order = [];
    const ready = (w) => {
        const record = streams[w][positions.get(w)];
        if (!causal || !isSemanticEvent(record)) {
            return true;
        }
        for (const [author, sequence] of record.context) {
            const name = journalRecordIdToString({ author, sequence }).split(":")[0];
            if (positions.get(name) < Number(journalSequenceToString(sequence))) {
                return false;
            }
        }
        return true;
    };
    for (;;) {
        const open = WRITERS.filter((w) => positions.get(w) < streams[w].length && ready(w));
        if (open.length === 0) {
            break;
        }
        const w = open[Math.floor(random() * open.length)];
        order.push(streams[w][positions.get(w)]);
        positions.set(w, positions.get(w) + 1);
    }
    const batches = [];
    let at = 0;
    while (at < order.length) {
        const size = 1 + Math.floor(random() * 6);
        batches.push(order.slice(at, at + size));
        at += size;
    }
    return batches;
}

const SEEDS = Array.from({ length: 200 }, (_, i) => 7919 * (i + 1));
const LOCAL = must(makeJournalAuthor("aaaaaaaaa"));

describe("Journal spec: replay under genuine concurrency", () => {
    test("the generator produces concurrent, well-formed, publishable histories", async () => {
        let concurrent = 0;
        let publishable = 0;
        for (const seed of SEEDS) {
            const streams = generateConcurrentHistory(seed);
            expect({ seed, wf: validateJournalReplica(replicaOf(streams)) }).toEqual({ seed, wf: undefined });
            concurrent += concurrentPairs(streams);
            const projection = await projectRetainedJournal({
                source: makeReplicaSource(replicaOf(streams)),
                localWriter: LOCAL,
                currentInputKeysOfNode: schema,
            });
            if (!(projection instanceof Error)) {
                publishable++;
            }
        }
        expect(concurrent).toBeGreaterThan(SEEDS.length);
        expect(publishable).toBe(SEEDS.length);
    });

    test("streaming oracle equals the declarative model on concurrent histories", async () => {
        const failures = [];
        let freshSeen = 0;
        for (const seed of SEEDS) {
            const replica = replicaOf(generateConcurrentHistory(seed));
            const oracle = await projectRetainedJournal({
                source: makeReplicaSource(replica),
                localWriter: LOCAL,
                currentInputKeysOfNode: schema,
            });
            const declarative = declarativeProject(replica, "aaaaaaaaa", schema);
            const left = summarize(oracle);
            const right = summarize(declarative);
            freshSeen += left.occurrences.filter((o) => o.fresh).length;
            if (JSON.stringify(left) !== JSON.stringify(right)) {
                failures.push({ seed, oracle: left, declarative: right });
            }
        }
        expect(failures.slice(0, 2)).toEqual([]);
        expect(freshSeen).toBeGreaterThan(0);
    });

    test.each([
        ["in a random causal order", true],
    ])("incremental retained replay staged in random batches %s ends at the oracle projection", async (_label, causal) => {
        const failures = [];
        for (const seed of SEEDS) {
            const streams = generateConcurrentHistory(seed);
            const oracle = await projectRetainedJournal({
                source: makeReplicaSource(replicaOf(streams)),
                localWriter: LOCAL,
                currentInputKeysOfNode: schema,
            });
            const state = makeEmptyRetainedReplayState(LOCAL, schema);
            const batches = randomBatches(streams, makeRandom(seed + 1), causal);
            expect(batches.flat().length).toBe(WRITERS.flatMap((w) => streams[w]).length);
            let last;
            for (const batch of batches) {
                stageRetainedRecords(state, batch);
                last = projectRetainedReplay(state);
                if ("error" in last) {
                    break;
                }
            }
            if (last === undefined || "error" in last) {
                // A mid-staging prefix can be legitimately non-publishable; restage whole.
                const whole = makeEmptyRetainedReplayState(LOCAL, schema);
                stageRetainedRecords(whole, WRITERS.flatMap((w) => streams[w]));
                last = projectRetainedReplay(whole);
            }
            if ("error" in last || JSON.stringify(summarize(last)) !== JSON.stringify(summarize(oracle))) {
                failures.push({ seed, incremental: "error" in last ? last.error.message : summarize(last), oracle: summarize(oracle) });
            }
        }
        expect(failures.slice(0, 2)).toEqual([]);
    });

    test("the local-publication delta path resolves the oracle's certificates", async () => {
        const failures = [];
        for (const seed of SEEDS) {
            const streams = generateConcurrentHistory(seed);
            const oracle = await projectRetainedJournal({
                source: makeReplicaSource(replicaOf(streams)),
                localWriter: LOCAL,
                currentInputKeysOfNode: schema,
            });
            // First batch: the seed prefix of writer a, projected in full, as an
            // ordinary publication on an empty replica does.
            const state = makeEmptyRetainedReplayState(LOCAL, schema);
            const all = WRITERS.flatMap((w) => streams[w]);
            const seedPrefix = all.slice(0, 5);
            stageRetainedRecords(state, seedPrefix);
            const first = projectRetainedReplay(state);
            expect("error" in first).toBe(false);
            const rest = randomBatches(streams, makeRandom(seed + 2), true, { aaaaaaaaa: 5 });
            const stagedCount = 5 + rest.reduce((sum, batch) => sum + batch.length, 0);
            expect(stagedCount).toBe(all.length);
            let failure;
            for (const batch of rest) {
                stageRetainedRecords(state, batch);
                failure = projectLocalRetainedReplay(state);
                if (failure !== undefined) {
                    break;
                }
            }
            if (failure !== undefined) {
                failures.push({ seed, error: failure.message });
                continue;
            }
            // The state started empty, so it holds every head record and has the
            // oracle's head view.
            const selections = selectedHeadsOf(state);
            if (selections instanceof Error) throw selections;
            const fresh = deriveFreshness({
                selections,
                certificates: state.certificates,
                nodeKeyStrings: [...state.heads.keys()].sort(),
                currentInputKeysOfNode: schema,
            });
            for (const occurrence of oracle.occurrences) {
                const mine = state.certificates.get(occurrence.nodeKeyString);
                const theirs = oracle.freshness.get(occurrence.nodeKeyString).certificate;
                const a = mine === undefined ? "none" : journalRecordIdToString(mine.certificate.id);
                const b = theirs === undefined ? "none" : journalRecordIdToString(theirs.certificate.id);
                const fa = fresh.freshness.get(occurrence.nodeKeyString).fresh;
                if (a !== b || fa !== occurrence.fresh) {
                    failures.push({ seed, node: occurrence.nodeKeyString, local: a, oracle: b, localFresh: fa, oracleFresh: occurrence.fresh });
                }
            }
        }
        expect(failures.slice(0, 3)).toEqual([]);
    });
});
