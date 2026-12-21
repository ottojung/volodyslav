/**
 * KNOWN DEPARTURE: the test below is declared with `test.failing` because the
 * current code does not yet follow the cited spec rule. Jest reports it as passing
 * while the code still departs from the rule. When the code is fixed, Jest reports
 * it as failing: change `test.failing` to `test` then.
 *
 * Journal spec check. `incremental-graph-journal-reset.md` §Resulting
 * projection: semanticGraph(Preset) == semanticGraph(PS) "for present semantic
 * NodeKeys". `verifyTargetEquivalence` (journal_reset/equivalence.js) only walks
 * the target's occurrences, so a committed result which carries an EXTRA present
 * node the target does not contain is accepted. This probe perturbs the cut the
 * passes read (the same seam journal_reset_target_equivalence.test.js uses) by
 * adding one extra occurrence, and expects the reset to be refused.
 */
const RETAINED_MODULE =
    "../src/generators/incremental_graph/journal_retained/retained";

/**
 * @type {(occurrence: import("../src/generators/incremental_graph/journal").ProjectedOccurrence) => import("../src/generators/incremental_graph/journal").ProjectedOccurrence}
 */
let mockPerturbOccurrence = (occurrence) => occurrence;
let mockExtra = (occurrences) => occurrences;

jest.mock(RETAINED_MODULE, () => {
    const actual = jest.requireActual(RETAINED_MODULE);
    const { ProjectionClass } = jest.requireActual(
        "../src/generators/incremental_graph/journal"
    );
    return {
        ...actual,
        /**
         * @param {import("../src/generators/incremental_graph/journal_reset").RetainedReplayState} retainedState
         * @returns {import("../src/generators/incremental_graph/journal").Projection}
         */
        projectRetainedReplay: (retainedState) => {
            const cut = actual.projectRetainedReplay(retainedState);
            return new ProjectionClass(
                mockExtra(cut.occurrences.map(mockPerturbOccurrence)),
                cut.freshness,
                cut.lastNodeIndex,
                cut.localWriter,
                cut.selfProofReadyNodes,
                cut.unmarkedPropagatedStaleness
            );
        },
    };
});

const {
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeAuthorityTime,
    makeJournalReplica,
    makeJournalSequence,
    makeReplicaSource,
    makeValueEvent,
    nodeKeyToCanonicalString,
    projectRetainedJournal,
} = require("../src/generators/incremental_graph/journal");

const { nodeIdentifierFromString } = require("../src/generators/incremental_graph/database");

const { SnapshotIdentityClass } = require("../src/generators/incremental_graph/journal_sync");

const {
    buildRetainedReplayState,
    makeResetSource,
    resetToSource,
} = require("../src/generators/incremental_graph/journal_reset");

const NODE_A = { head: "event", args: [{ id: 1 }] };
const NOW = "2020-01-01T00:00:00.000Z";
const LATER = "2020-01-02T00:00:00.000Z";
const WRITER_LOCAL = "aaaaaaaaa";
const WRITER_PEER = "bbbbbbbbb";
const LOCAL_AUTHOR = makeJournalAuthor(WRITER_LOCAL);
const PEER_AUTHOR = makeJournalAuthor(WRITER_PEER);
const PAYLOAD = { type: "entry_description", description: "x" };
const INSTANT = 1700000000000;
const IDENTIFIER = "1-abcdefghi";
const OTHER_IDENTIFIER = "2-abcdefghi";

/**
 * @param {ReadonlyArray<string>} coordinates
 */
function contextOf(coordinates) {
    return makeJournalFrontierFromText(coordinates);
}

/**
 * @param {number} physical
 */
function authorityOf(physical) {
    return makeAuthorityTime(physical, "0");
}

/**
 * @template T
 * @param {T | Error} value
 * @returns {T}
 */
function made(value) {
    if (value instanceof Error) {
        throw new Error("the fixture built an invalid record: " + value.message);
    }
    return value;
}

/**
 * The source's single materialized leaf, which its own projection publishes with
 * the occurrence state the reset theorem compares against.
 *
 * @param {object} [options]
 * @param {string} [options.identifier]
 * @param {string} [options.payload]
 * @param {string} [options.createdAt]
 * @param {string} [options.modifiedAt]
 */
async function sourceLeaf(options) {
    const settings = options === undefined ? {} : options;
    const record = made(makeValueEvent(
        {
            id: WRITER_PEER + ":1",
            context: contextOf([]),
            authorityTime: authorityOf(10),
            node: NODE_A,
        },
        settings.identifier === undefined ? IDENTIFIER : settings.identifier,
        settings.payload === undefined ? PAYLOAD : settings.payload,
        settings.createdAt === undefined ? NOW : settings.createdAt,
        settings.modifiedAt === undefined ? LATER : settings.modifiedAt,
        "compute"
    ));
    const journal = makeReplicaSource(made(makeJournalReplica([[WRITER_PEER, [record]]])));
    const projection = await projectRetainedJournal({
        source: journal,
        localWriter: PEER_AUTHOR,
        currentInputKeysOfNode: () => [],
    });
    if (projection instanceof Error) {
        throw new Error("the source fixture does not project: " + projection.message);
    }
    return makeResetSource({
        databaseVersion: "v1",
        graphSchemeString: "scheme",
        journal,
        projection,
    });
}

/**
 * A reset of an empty receiver to `source`.
 *
 * @param {import("../src/generators/incremental_graph/journal_reset").ResetSource} source
 */
async function resetTo(source) {
    const receiver = makeReplicaSource(made(makeJournalReplica([])));
    const built = await buildRetainedReplayState({
        source: receiver,
        localWriter: LOCAL_AUTHOR,
        currentInputKeysOfNode: () => [],
    });
    if ("error" in built) {
        throw new Error("the receiver fixture has no retained replay state: " + built.error.message);
    }
    return await resetToSource({
        receiver,
        retainedState: built.state,
        source,
        localWriter: LOCAL_AUTHOR,
        committed: {
            localWriter: LOCAL_AUTHOR,
            writerHead: makeJournalSequence("0"),
            committedFrontier: contextOf([]),
            authorityHighWater: authorityOf(100),
            allocatorWatermark: 0,
        },
        observedHighWater: authorityOf(100),
        publicationInstant: INSTANT,
        currentInputKeysOfNode: () => [],
        receiverIdentity: new SnapshotIdentityClass("v1", "scheme"),
    });
}



describe("Journal spec: reset theorem: presence equality is two-sided", () => {
    test.failing("a committed result with a present node the target lacks is refused", async () => {
        const EXTRA_KEY = nodeKeyToCanonicalString({ head: "event", args: [{ id: 2 }] });
        mockExtra = (occurrences) => {
            const first = occurrences[0];
            if (first === undefined || occurrences.some((o) => o.nodeKeyString === EXTRA_KEY)) {
                return occurrences;
            }
            return [...occurrences, {
                ...first,
                nodeKey: { head: "event", args: [{ id: 2 }] },
                nodeKeyString: EXTRA_KEY,
                nodeIdentifier: nodeIdentifierFromString(OTHER_IDENTIFIER),
            }];
        };
        const result = await resetTo(await sourceLeaf());
        mockExtra = (occurrences) => occurrences;
        // Sanity: the perturbation really reached the committed projection.
        const reachedProjection = "outcome" in result
            ? result.outcome.projection.occurrences.some((o) => o.nodeKeyString === EXTRA_KEY)
            : true;
        expect(reachedProjection).toBe(true);
        expect("error" in result).toBe(true);
    });
});
