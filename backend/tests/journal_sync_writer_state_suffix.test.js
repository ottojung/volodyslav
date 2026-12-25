/**
 * A writer whose missing suffix opens with a writer-state record is importable.
 *
 * A device which was fully in step with the others when it upgraded has nothing of its own
 * to bootstrap but its allocator state, so its first Journal record is a writer-state
 * record, and its next semantic event claims that record in its context.
 */
const {
    makeAuthorityTime, makeJournalAuthor, makeJournalFrontierFromText, makeJournalReplica,
    makeValueEvent, makeWriterStateRecord, validateJournalReplica,
} = require("../src/generators/incremental_graph/journal");
const { planForeignSuffixImport } = require("../src/generators/incremental_graph/journal_sync/import_plan");
const { makeReplicaSource } = require("../src/generators/incremental_graph/journal/oracle");

const NOW = "2020-01-01T00:00:00.000Z";

/**
 * @template T
 * @param {T | Error} value
 * @returns {T}
 */
function made(value) {
    if (value instanceof Error) {
        throw value;
    }
    return value;
}

function value(id, context, physical, node, identifier) {
    return made(makeValueEvent(
        {
            id,
            context: made(makeJournalFrontierFromText(context)),
            authorityTime: makeAuthorityTime(physical, "0"),
            node: { head: "event", args: [{ id: node }] },
        },
        identifier, { type: "entry_description", description: id }, NOW, NOW, "compute"
    ));
}

function replicaOf(streams) {
    return made(makeJournalReplica(streams.map(([writer, records]) => [made(makeJournalAuthor(writer)), records])));
}

async function plan(receiverStreams, sourceStreams) {
    expect(validateJournalReplica(replicaOf(sourceStreams))).toBeUndefined();
    const result = await planForeignSuffixImport({
        receiver: makeReplicaSource(replicaOf(receiverStreams)),
        source: makeReplicaSource(replicaOf(sourceStreams)),
        localWriter: made(makeJournalAuthor("aaaaaaaaa")),
        currentInputKeysOfNode: () => [],
    });
    return "error" in result ? result.error.message : result.suffixes.length;
}

const FIRST = value("aaaaaaaaa:1", [], 1000, 1, "1-aaaaaaaaa");

test("a stream which starts with a writer-state record is imported", async () => {
    const state = made(makeWriterStateRecord("bbbbbbbbb:1", 7));
    const event = value("bbbbbbbbb:2", [["aaaaaaaaa", "1"], ["bbbbbbbbb", "1"]], 2000, 2, "8-bbbbbbbbb");
    expect(await plan(
        [["aaaaaaaaa", [FIRST]]],
        [["aaaaaaaaa", [FIRST]], ["bbbbbbbbb", [state, event]]]
    )).toBe(1);
});

test("a later suffix which starts with a writer-state record is imported", async () => {
    const known = value("bbbbbbbbb:1", [["aaaaaaaaa", "1"]], 1500, 2, "7-bbbbbbbbb");
    const state = made(makeWriterStateRecord("bbbbbbbbb:2", 7));
    const event = value("bbbbbbbbb:3", [["aaaaaaaaa", "1"], ["bbbbbbbbb", "2"]], 2000, 3, "8-bbbbbbbbb");
    expect(await plan(
        [["aaaaaaaaa", [FIRST]], ["bbbbbbbbb", [known]]],
        [["aaaaaaaaa", [FIRST]], ["bbbbbbbbb", [known, state, event]]]
    )).toBe(1);
});

test("what the retained record before the writer-state record observed must still be observed", async () => {
    const known = value("bbbbbbbbb:1", [["aaaaaaaaa", "1"]], 1500, 2, "7-bbbbbbbbb");
    const state = made(makeWriterStateRecord("bbbbbbbbb:2", 7));
    const event = value("bbbbbbbbb:3", [["bbbbbbbbb", "2"]], 2000, 3, "8-bbbbbbbbb");
    const result = await planForeignSuffixImport({
        receiver: makeReplicaSource(replicaOf([["aaaaaaaaa", [FIRST]], ["bbbbbbbbb", [known]]])),
        source: makeReplicaSource(replicaOf([["aaaaaaaaa", [FIRST]], ["bbbbbbbbb", [known, state, event]]])),
        localWriter: made(makeJournalAuthor("aaaaaaaaa")),
        currentInputKeysOfNode: () => [],
    });
    expect("error" in result && result.error.message).toMatch(/context omits aaaaaaaaa:1/);
});
