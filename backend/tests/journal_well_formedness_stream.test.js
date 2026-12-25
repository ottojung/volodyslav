/**
 * Well-formedness of a retained Journal decided while streaming it.
 *
 * `$id-9304516876420351` asks a migration not to hold the complete Journal in RAM, so
 * `validateJournalSource` decides over a stream what `validateJournalReplica` decides
 * over a replica. These tests pin that the two answers are the same one, for well-formed
 * histories and for histories damaged in every way the rules name, and that the
 * streaming walk leaves no reader open.
 */

const {
    isJournalGapError,
    makeAuthorityTime,
    makeInvalidateEvent,
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeNodeScope,
    makeReplicaSource,
    makeValidateEvent,
    makeValidationBasisEntry,
    makeValueEvent,
    makeValueScope,
    makeWriterStateRecord,
    recordAtSequence,
    validateJournalReplica,
    validateJournalSource,
} = require("../src/generators/incremental_graph/journal");

const WRITERS = ["aaaaaaaaa", "bbbbbbbbb", "ccccccccc"];
const NODES = [1, 2].map((id) => ({ head: "event", args: [{ id }] }));
const NOW = "2020-01-01T00:00:00.000Z";

/** @template T @param {T | Error} value @returns {T} */
function made(value) {
    if (value instanceof Error) throw value;
    return value;
}

/** A small deterministic generator, so a failing history can be rebuilt from its seed. */
function randomFrom(seed) {
    let state = seed;
    return (/** @type {number} */ below) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return Math.floor(state / 65536) % below;
    };
}

/**
 * The plain description of a history: writers which publish values, validations,
 * invalidations and writer states, and which observe each other at random.
 *
 * @param {number} seed
 * @param {number} length
 */
function describeHistory(seed, length) {
    const random = randomFrom(seed);
    /** @type {Map<string, Array<any>>} */
    const streams = new Map(WRITERS.map((writer) => [writer, []]));
    /** @type {Map<string, Map<string, number>>} */
    const seen = new Map(WRITERS.map((writer) => [writer, new Map()]));
    /** @type {Array<any>} */
    const values = [];
    for (let step = 0; step < length; step += 1) {
        const writer = WRITERS[random(WRITERS.length)];
        const stream = streams.get(writer);
        const context = seen.get(writer);
        if (random(4) === 0) {
            // A synchronization: the writer observes everything another one has seen.
            const peer = WRITERS[random(WRITERS.length)];
            const peerSeen = new Map(seen.get(peer));
            peerSeen.set(peer, streams.get(peer).length);
            for (const [author, sequence] of peerSeen) {
                if (author !== writer && sequence > (context.get(author) ?? 0)) context.set(author, sequence);
            }
        }
        const id = writer + ":" + (stream.length + 1);
        context.set(writer, stream.length);
        const base = {
            id,
            context: [...context].filter(([, sequence]) => sequence > 0).sort(([a], [b]) => (a < b ? -1 : 1)),
            physical: 1000 + step,
        };
        const observed = values.filter((value) => {
            const [author, sequence] = value.id.split(":");
            return Number(sequence) <= (context.get(author) ?? 0);
        });
        const target = observed[random(Math.max(observed.length, 1))];
        const kind = target === undefined ? 0 : random(6);
        if (kind <= 1) {
            const value = { ...base, kind: "value", node: random(NODES.length) };
            values.push(value);
            stream.push(value);
        } else if (kind === 2) {
            const input = observed.find((value) => value.node !== target.node);
            stream.push({ ...base, kind: "validate", node: target.node, value: target.id, basis: input === undefined ? [] : [[input.node, input.id]] });
        } else if (kind === 3) {
            stream.push({ ...base, kind: "invalidate", node: target.node, value: target.id });
        } else if (kind === 4) {
            stream.push({ ...base, kind: "invalidate", node: target.node, value: undefined });
        } else {
            stream.push({ kind: "writer-state", id, lastNodeIndex: step });
        }
    }
    return streams;
}

/** @param {any} described */
function buildRecord(described) {
    if (described.kind === "writer-state") {
        return made(makeWriterStateRecord(described.id, described.lastNodeIndex));
    }
    const fields = {
        id: described.id,
        context: made(makeJournalFrontierFromText(described.context.map(([author, sequence]) => [author, String(sequence)]))),
        authorityTime: made(makeAuthorityTime(described.physical, "0")),
        node: NODES[described.node],
    };
    if (described.kind === "value") {
        return made(makeValueEvent(fields, String(described.node + 1) + "-abcdefghi", { type: "entry_description", description: described.id }, NOW, NOW, "compute"));
    }
    if (described.kind === "validate") {
        return made(makeValidateEvent(
            fields,
            described.value,
            described.basis.map(([node, value]) => made(makeValidationBasisEntry(NODES[node], value))),
            described.reason ?? "compute"
        ));
    }
    return made(makeInvalidateEvent(fields, described.value === undefined ? makeNodeScope() : made(makeValueScope(described.value)), "explicit"));
}

/** @param {Map<string, Array<any>>} streams */
function buildReplica(streams) {
    return made(makeJournalReplica([...streams].map(([writer, records]) => [made(makeJournalAuthor(writer)), records.map(buildRecord)])));
}

/**
 * Decide a replica by streaming it, and require every reader to be released.
 * @param {*} replica
 */
async function validateStreaming(replica) {
    const inner = makeReplicaSource(replica);
    let open = 0;
    let reads = 0;
    const source = {
        ...inner,
        prefixReaderOf(author) {
            const reader = inner.prefixReaderOf(author);
            let released = false;
            const release = () => {
                if (!released) open -= 1;
                released = true;
            };
            open += 1;
            return {
                async nextRecord() {
                    const record = await reader.nextRecord();
                    if (record === undefined) release();
                    return record;
                },
                failure: () => reader.failure(),
                async close() { release(); },
            };
        },
    };
    const failure = await validateJournalSource(source, async (author, sequence) => {
        reads += 1;
        return recordAtSequence(replica, author, sequence);
    });
    expect(open).toBe(0);
    return { failure, reads };
}

/** @param {Error | undefined} failure */
function meaning(failure) {
    return failure === undefined ? "accepted" : failure.name + ": " + failure.message;
}

/** Damage one record of a described history; each names the rule it breaks. */
const DAMAGE = {
    "omits a coordinate it had observed": (record, random) => { record.context = record.context.filter((_, index) => index !== random(record.context.length)); },
    "observes less than the event before it": (record, random) => {
        const [author, sequence] = record.context[random(record.context.length)] ?? ["aaaaaaaaa", 1];
        record.context = record.context.map((entry) => (entry[0] === author ? [author, Math.max(1, sequence - 1 - random(5))] : entry));
    },
    "claims a coordinate nothing retains": (record) => { record.context = [...record.context.filter(([author]) => author !== "zzzzzzzzz"), ["zzzzzzzzz", 1]]; },
    "claims a coordinate past a writer's end": (record, random) => { record.context = record.context.map((entry, index) => (index === random(record.context.length) ? [entry[0], 100000] : entry)); },
    "has an authority below what it observed": (record) => { record.physical = 1; },
    "names an occurrence nothing retains": (record) => { if (record.value !== undefined) record.value = "aaaaaaaaa:99999"; },
    "names an occurrence of another node": (record) => { if (record.value !== undefined) record.node = 1 - record.node; },
    "names a record which is no occurrence": (record) => { if (record.value !== undefined) record.value = record.id; },
    "names an occurrence it had not observed": (record, random, streams) => {
        const later = [...streams.values()].flat().filter((other) => other.kind === "value" && other.node === record.node && other.physical > record.physical);
        if (record.value !== undefined && later.length > 0) record.value = later[random(later.length)].id;
    },
    "names an unobserved occurrence in its basis": (record, random, streams) => {
        const later = [...streams.values()].flat().filter((other) => other.kind === "value" && other.node !== record.node && other.physical > record.physical);
        if (record.kind === "validate" && later.length > 0) record.basis = [[later[0].node, later[random(later.length)].id]];
    },
    "states a smaller watermark": (record) => { if (record.kind === "writer-state") record.lastNodeIndex = 0; },
};

describe("validateJournalSource", () => {
    test("accepts the well-formed histories validateJournalReplica accepts", async () => {
        for (let seed = 1; seed <= 40; seed += 1) {
            const replica = buildReplica(describeHistory(seed, 60));
            expect(meaning(validateJournalReplica(replica))).toBe("accepted");
            expect(meaning((await validateStreaming(replica)).failure)).toBe("accepted");
        }
    });

    test.each(Object.entries(DAMAGE))("refuses a history in which an event %s, with the replica validator's own answer", async (_label, damage) => {
        let refused = 0;
        for (let seed = 1; seed <= 60; seed += 1) {
            const random = randomFrom(seed * 7919);
            const streams = describeHistory(seed, 60);
            const records = [...streams.values()].flat();
            const start = random(records.length);
            // Damage the first record from a random place on which the damage applies.
            for (let offset = 0; offset < records.length; offset += 1) {
                const record = records[(start + offset) % records.length];
                const before = JSON.stringify(record);
                if (record.kind === "writer-state" ? damage === DAMAGE["states a smaller watermark"] : record.context.length > 0) {
                    damage(record, random, streams);
                }
                if (JSON.stringify(record) !== before) break;
            }
            const replica = buildReplica(streams);
            const expected = meaning(validateJournalReplica(replica));
            expect(meaning((await validateStreaming(replica)).failure)).toBe(expected);
            if (expected !== "accepted") refused += 1;
        }
        expect(refused).toBeGreaterThan(20);
    });

    test("reports the same defect when a history has several", async () => {
        const damages = Object.values(DAMAGE);
        for (let seed = 1; seed <= 150; seed += 1) {
            const random = randomFrom(seed * 104729);
            const streams = describeHistory(seed, 60);
            const records = [...streams.values()].flat();
            for (let count = 0; count < 4; count += 1) {
                const record = records[random(records.length)];
                const damage = damages[random(damages.length)];
                if (record.kind === "writer-state") record.lastNodeIndex = random(3);
                else if (record.context.length > 0) damage(record, random, streams);
            }
            const replica = buildReplica(streams);
            expect(meaning((await validateStreaming(replica)).failure)).toBe(meaning(validateJournalReplica(replica)));
        }
    });

    test("refuses a hole", async () => {
        const streams = describeHistory(3, 60);
        streams.get("bbbbbbbbb").splice(4, 1);
        const { failure } = await validateStreaming(buildReplica(streams));
        expect(isJournalGapError(failure)).toBe(true);

        // No other writer observes this one, so only the walk of its own stream can tell.
        const alone = new Map([["aaaaaaaaa", ["1", "2", "3"].map((sequence) => (
            { kind: "writer-state", id: "aaaaaaaaa:" + sequence, lastNodeIndex: 1 }
        ))]]);
        alone.get("aaaaaaaaa").splice(1, 1);
        expect(isJournalGapError((await validateStreaming(buildReplica(alone))).failure)).toBe(true);
    });

    test("reports what the storage reports when an occurrence cannot be read", async () => {
        const unreadable = new Error("unreadable");
        const replica = buildReplica(new Map([["aaaaaaaaa", [
            { kind: "invalidate", id: "aaaaaaaaa:1", context: [], physical: 1, node: 0, value: "bbbbbbbbb:1" },
        ]]]));
        expect(await validateJournalSource(makeReplicaSource(replica), async () => unreadable)).toBe(unreadable);
    });

    test("remembers a bounded number of occurrences and reads the rest again", async () => {
        const length = 5000;
        const values = Array.from({ length }, (_, index) => ({
            kind: "value",
            id: "aaaaaaaaa:" + (index + 1),
            context: index === 0 ? [] : [["aaaaaaaaa", index]],
            physical: 1000 + index,
            node: 0,
        }));
        const validation = (offset, value) => ({
            kind: "validate",
            id: "aaaaaaaaa:" + (length + offset),
            context: [["aaaaaaaaa", length + offset - 1]],
            physical: 1000 + length + offset,
            node: 0,
            value: "aaaaaaaaa:" + value,
            basis: [],
        });
        const replica = buildReplica(new Map([["aaaaaaaaa", [...values, validation(1, length), validation(2, 1), validation(3, 1)]]]));
        const { failure, reads } = await validateStreaming(replica);
        expect(meaning(failure)).toBe("accepted");
        expect(reads).toBe(1);
    });
});
