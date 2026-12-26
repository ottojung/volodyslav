/**
 * How many projections reset reads, and which pass reads each.
 *
 * Every cut `resetToSource` takes is a projection of the retained replay state, so
 * a cut no pass reads is a projection built and discarded. Pass 2 reads two cuts:
 * the fixed post-value-repair cut which settles the selected occurrences that the
 * proof union and the barrier plan are computed from, and the post-barrier cut
 * which the target validations are planned against. Pass 3 reads the
 * post-validation cut for its freshness markers and hands the final cut to the
 * committed-result check. Pass 1 settles occurrences from the raw union's selected
 * heads and authors from the target's projection, so it reads no cut of its own.
 */

const RETAINED_MODULE =
    "../src/generators/incremental_graph/journal_retained/retained_projection";

let mockProjectionCount = 0;

jest.mock(RETAINED_MODULE, () => {
    const actual = jest.requireActual(RETAINED_MODULE);
    return {
        ...actual,
        /**
         * @param {import("../src/generators/incremental_graph/journal_reset").RetainedReplayState} retainedState
         */
        projectRetainedReplay: (retainedState) => {
            mockProjectionCount += 1;
            return actual.projectRetainedReplay(retainedState);
        },
    };
});

const {
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeJournalSequence,
    makeReplicaSource,
    makeAuthorityTime,
    makeValueEvent,
} = require("../src/generators/incremental_graph/journal");

const { SnapshotIdentityClass } = require("../src/generators/incremental_graph/journal_sync");

const {
    makeResetSource,
    resetToSource,
} = require("../src/generators/incremental_graph/journal_reset");
const { buildRetainedReplayState, projectRetainedJournal } = require("./merge_rules_helpers");

const NODE_A = { head: "event", args: [{ id: 1 }] };
const NOW = "2020-01-01T00:00:00.000Z";
const LATER = "2020-01-02T00:00:00.000Z";
const WRITER_LOCAL = "aaaaaaaaa";
const WRITER_PEER = "bbbbbbbbb";
const LOCAL_AUTHOR = makeJournalAuthor(WRITER_LOCAL);
const PEER_AUTHOR = makeJournalAuthor(WRITER_PEER);
const PAYLOAD = { type: "entry_description", description: "x" };
const INSTANT = 1700000000000;

/**
 * @template T
 * @param {T | Error} value
 * @returns {T}
 */
function made(value) {
    if (value instanceof Error) {
        throw new Error("the fixture built an invalid value: " + value.message);
    }
    return value;
}

/**
 * The source's single materialized leaf.
 */
async function sourceLeaf() {
    const record = made(makeValueEvent(
        {
            id: WRITER_PEER + ":1",
            context: makeJournalFrontierFromText([]),
            authorityTime: makeAuthorityTime(10, "0"),
            node: NODE_A,
        },
        "1-abcdefghi",
        PAYLOAD,
        NOW,
        LATER,
        "compute"
    ));
    const journal = makeReplicaSource(made(makeJournalReplica([[WRITER_PEER, [record]]])));
    const projection = made(await projectRetainedJournal({
        source: journal,
        localWriter: PEER_AUTHOR,
        currentInputKeysOfNode: () => [],
    }));
    return makeResetSource({
        databaseVersion: "v1",
        graphSchemeString: "scheme",
        journal,
        projection,
    });
}

/**
 * A reset of an empty receiver to the source's one leaf.
 */
async function resetToLeaf() {
    const receiver = makeReplicaSource(made(makeJournalReplica([])));
    const built = await buildRetainedReplayState({
        source: receiver,
        localWriter: LOCAL_AUTHOR,
        currentInputKeysOfNode: () => [],
    });
    if ("error" in built) {
        throw new Error("the receiver fixture has no retained replay state: " + built.error.message);
    }
    mockProjectionCount = 0;
    return await resetToSource({
        receiver,
        retainedState: built.state,
        source: await sourceLeaf(),
        localWriter: LOCAL_AUTHOR,
        committed: {
            localWriter: LOCAL_AUTHOR,
            writerHead: makeJournalSequence("0"),
            committedFrontier: makeJournalFrontierFromText([]),
            authorityHighWater: makeAuthorityTime(100, "0"),
            allocatorWatermark: 0,
        },
        observedHighWater: makeAuthorityTime(100, "0"),
        publicationInstant: INSTANT,
        currentInputKeysOfNode: () => [],
        receiverIdentity: new SnapshotIdentityClass("v1", "scheme"),
    });
}

beforeEach(() => {
    mockProjectionCount = 0;
});

describe("resetToSource, the projections its passes read", () => {
    test("Pass 2 reads the post-value-repair cut and the post-barrier cut, and Pass 1 reads none", async () => {
        const result = await resetToLeaf();

        expect("outcome" in result).toBe(true);
        expect(mockProjectionCount).toBe(4);
    });
});
