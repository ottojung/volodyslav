/**
 * Synchronization skips a host whose committed Journal state the receiver already covers.
 *
 * `incremental-graph-journal-sync.md` §Host-count bounded settling schedule and §Pairwise
 * result law item 6 make a synchronization against an already incorporated source a
 * semantic no-op. Two parts of the production path act on that:
 *
 * - the transport reads the host branch's constant-size committed metadata with
 *   `git show` and, when `isSourceSnapshotIncorporated` answers that the receiver
 *   covers it, skips the worktree checkout, the whole-tree scan and the
 *   synchronization; and
 * - a synchronization which is not state-advancing publishes nothing and keeps the
 *   active replica.
 *
 * The cost these tests pin is counted in operations, not time: the number of worktrees
 * checked out and the number of graph-and-journal cutover batches issued.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");

const {
    DATABASE_SUBPATH,
    getRootDatabase,
    renderToFilesystem,
    synchronizeNoLock,
} = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isSourceSnapshotIncorporated,
    syncJournalReceiverToSource,
} = require("../src/generators/incremental_graph");
const { readRetainedJournal } = require("../src/generators/incremental_graph/journal_store");
const { journalAuthorToString } = require("../src/generators/incremental_graph/journal");
const { journalTextToString } = require("../src/generators/incremental_graph/database/types");

const allEventsModule = require("../src/generators/individual/all_events/wrapper");
const metaEventsComputor = require("../src/generators/individual/meta_events/wrapper").computor;
const eventContextComputor = require("../src/generators/individual/event_context/wrapper").computor;

const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(120000);

const CREATOR = {
    name: "tester",
    uuid: "0f6c1a1e-0000-4000-8000-000000000000",
    version: "1.0.0",
    hostname: "host.example",
};

/**
 * The graph both databases run: three real heads whose computors need neither a filesystem
 * nor an AI capability, so a publication in either database is the production one.
 *
 * @param {object} capabilities
 * @param {object} db
 * @param {string} original - The event text the source database's own event carries.
 * @returns {Promise<import("../src/generators/incremental_graph").IncrementalGraph>}
 */
async function makeRealGraph(capabilities, db, original) {
    const box = allEventsModule.makeBox();
    box.value = [
        {
            id: eventId.fromString("aaaaaaaaa:1"),
            date: fromISOString("2020-01-01T09:00:00.000Z"),
            original,
            input: original,
            creator: CREATOR,
        },
    ];
    return await createIncrementalGraph(capabilities, db, [
        {
            output: "all_events",
            inputs: [],
            computor: allEventsModule.makeComputor(box, {}),
            isDeterministic: false,
            hasSideEffects: false,
        },
        {
            output: "meta_events",
            inputs: ["all_events"],
            computor: metaEventsComputor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "event_context",
            inputs: ["meta_events"],
            computor: eventContextComputor,
            isDeterministic: true,
            hasSideEffects: false,
        },
    ]);
}

/**
 * @param {number} label
 * @returns {object}
 */
function capabilitiesFor(label) {
    fs.mkdtempSync(path.join(os.tmpdir(), `journal-sync-incorporated-${label}-`));
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    return capabilities;
}

/**
 * A database whose journal the production path filled by pulling `event_context`.
 *
 * @param {object} capabilities
 * @param {string} original - The event text this installation's own event carries.
 * @returns {Promise<object>}
 */
async function buildPulledDatabase(capabilities, original) {
    const db = await getRootDatabase(capabilities);
    const graph = await makeRealGraph(capabilities, db, original);
    await graph.pull("event_context");
    return db;
}

/**
 * Render one database's active replica into a checkpoint work tree and publish it as a
 * remote hostname branch a synchronization imports from.
 *
 * The remote carries two branches: the receiver's own hostname branch, which the
 * synchronization clones on first contact and which must therefore exist before any
 * synchronization runs, and a foreign hostname branch holding the held snapshot, which
 * `mergeRemoteHostBranches` imports because it is not the receiver's own branch.
 *
 * @param {object} capabilities - The capabilities of the installation being synchronized,
 *   which own the remote and the branch name.
 * @param {object} sourceDatabase - The held snapshot's database.
 * @returns {Promise<void>}
 */
async function publishHeldSnapshot(capabilities, sourceDatabase) {
    const remotePath = capabilities.environment.generatorsRepository();
    const ownBranch = `${capabilities.environment.hostname()}-main`;
    const sourceBranch = 'source-host-main';
    const workTree = await capabilities.creator.createTemporaryDirectory();
    try {
        await capabilities.git.call("init", "--bare", "--", remotePath);
        await capabilities.git.call("init", "--initial-branch", ownBranch, "--", workTree);
        await capabilities.git.call(
            "-C",
            workTree,
            "-c",
            "user.name=volodyslav",
            "-c",
            "user.email=volodyslav",
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "seed the receiver's own branch"
        );
        await capabilities.git.call("-C", workTree, "remote", "add", "origin", "--", remotePath);
        await capabilities.git.call("-C", workTree, "push", "origin", ownBranch);
        await capabilities.git.call("-C", workTree, "checkout", "--quiet", "-b", sourceBranch);
        await renderToFilesystem(
            capabilities,
            sourceDatabase,
            path.join(workTree, DATABASE_SUBPATH, 'r'),
            sourceDatabase.currentReplicaName()
        );
        await capabilities.git.call("-C", workTree, "add", "--all");
        await capabilities.git.call(
            "-C",
            workTree,
            "-c",
            "user.name=volodyslav",
            "-c",
            "user.email=volodyslav",
            "commit",
            "-m",
            "publish held snapshot"
        );
        await capabilities.git.call("-C", workTree, "push", "origin", sourceBranch);
    } finally {
        await capabilities.deleter.deleteDirectory(workTree);
    }
}

/**
 * Record, per durable batch the process issues, the keys its operations address.
 *
 * @param {object} capabilities
 * @returns {Array<Array<string>>}
 */
function instrumentBatches(capabilities) {
    /** @type {Array<Array<string>>} */
    const issued = [];
    const initialize = capabilities.levelDatabase.initialize;
    capabilities.levelDatabase.initialize = (databasePath) => {
        const level = initialize(databasePath);
        const batch = level.batch.bind(level);
        level.batch = (operations, options) => {
            issued.push(operations.map((operation) => String(operation.key)));
            return batch(operations, options);
        };
        return level;
    };
    return issued;
}

/**
 * The batches which carried both a journal write and a graph write: a cutover.
 *
 * @param {ReadonlyArray<Array<string>>} issued
 * @returns {Array<Array<string>>}
 */
function graphAndJournalBatches(issued) {
    // The checkpoint renderer's change log (`render/incremental.js`) names replica keys
    // too, but it is bookkeeping about the database rather than a write of it.
    return issued
        .map((keys) => keys.filter((key) => !key.startsWith('!_render_')))
        .filter(
            (keys) =>
                keys.some((key) => key.includes('journal')) &&
                keys.some((key) => key.includes('values') || key.includes('timestamps'))
        );
}

/**
 * Record every Git invocation the installation makes from now on, and answer how many
 * of them checked out a worktree.
 *
 * The Git capability is one shared object, so the installation gets its own wrapper
 * rather than a spy on the shared method.
 *
 * @param {object} capabilities
 * @returns {() => number}
 */
function instrumentWorktreeAdds(capabilities) {
    /** @type {Array<Array<string>>} */
    const calls = [];
    const original = capabilities.git;
    const wrapped = Object.create(original);
    wrapped.call = (/** @type {Array<string>} */ ...args) => {
        calls.push(args);
        return original.call(...args);
    };
    capabilities.git = wrapped;
    return () => calls.filter((args) => args.includes('worktree') && args.includes('add')).length;
}

/**
 * The retained journal of the active replica, as record identifiers.
 *
 * @param {object} db
 * @returns {Promise<Array<string>>}
 */
async function retainedIdsOf(db) {
    const replica = await readRetainedJournal(db.getSchemaStorage().journal);
    if (replica instanceof Error) {
        throw replica;
    }
    return [...replica.values()].flat().map(
        (record) => journalAuthorToString(record.id.author) + ':' + String(record.id.sequence)
    ).sort();
}

/**
 * The committed metadata of one database's active replica, in the shape the transport
 * hands to `isSourceSnapshotIncorporated`.
 *
 * @param {object} db
 * @returns {Promise<import("../src/generators/incremental_graph/journal_publish").HeldSourceSummary>}
 */
async function summaryOf(db) {
    const storage = db.getSchemaStorage();
    const stateText = await storage.journal.get('state');
    return {
        fingerprint: await storage.global.get('fingerprint'),
        version: await storage.global.get('version'),
        graphScheme: await storage.global.get('graph_scheme'),
        committedState: JSON.parse(journalTextToString(stateText)),
    };
}

/**
 * A receiver and a separately fingerprinted held snapshot published on a remote host
 * branch the receiver synchronizes from.
 *
 * @param {string} label
 */
async function receiverWithPublishedSource(label) {
    const receiverCapabilities = capabilitiesFor(label);
    const receiver = await buildPulledDatabase(receiverCapabilities, 'the receiver wrote this');
    await receiver.close();

    const sourceCapabilities = capabilitiesFor(label + '-source');
    const sourceDatabase = await buildPulledDatabase(sourceCapabilities, 'the held snapshot holds this');
    await publishHeldSnapshot(receiverCapabilities, sourceDatabase);
    return { receiverCapabilities, sourceDatabase };
}

/**
 * @param {object} capabilities
 * @returns {Promise<void>}
 */
async function productionSync(capabilities) {
    await synchronizeNoLock(capabilities, {
        journalSync: syncJournalReceiverToSource,
        journalSourceIncorporated: isSourceSnapshotIncorporated,
    });
}

describe('a host branch the receiver already incorporated is not transferred again', () => {
    test('the first synchronization imports the host; the second checks out nothing and publishes nothing', async () => {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('skip');
        await sourceDatabase.close();
        const issued = instrumentBatches(receiverCapabilities);
        const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

        await productionSync(receiverCapabilities);
        expect(worktreeAdds()).toBe(1);
        expect(graphAndJournalBatches(issued)).toHaveLength(1);

        const afterFirst = await getRootDatabase(receiverCapabilities);
        const replicaAfterFirst = afterFirst.currentReplicaName();
        const recordsAfterFirst = await retainedIdsOf(afterFirst);
        await afterFirst.close();

        issued.length = 0;
        await productionSync(receiverCapabilities);

        // The host branch has not moved and the receiver covers its committed frontier,
        // so the second synchronization reads four small files from it and stops there.
        expect(worktreeAdds()).toBe(1);
        expect(graphAndJournalBatches(issued)).toHaveLength(0);

        const afterSecond = await getRootDatabase(receiverCapabilities);
        try {
            expect(afterSecond.currentReplicaName()).toBe(replicaAfterFirst);
            expect(await retainedIdsOf(afterSecond)).toEqual(recordsAfterFirst);
        } finally {
            await afterSecond.close();
        }
    });

    test('without the incorporation check the second synchronization still publishes nothing', async () => {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('noop');
        await sourceDatabase.close();
        const issued = instrumentBatches(receiverCapabilities);
        const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

        await synchronizeNoLock(receiverCapabilities, { journalSync: syncJournalReceiverToSource });
        const afterFirst = await getRootDatabase(receiverCapabilities);
        const replicaAfterFirst = afterFirst.currentReplicaName();
        await afterFirst.close();

        issued.length = 0;
        await synchronizeNoLock(receiverCapabilities, { journalSync: syncJournalReceiverToSource });

        // The transport checks the host out again, but the synchronization is not
        // state-advancing, so no cutover is issued and the active replica stays.
        expect(worktreeAdds()).toBe(2);
        expect(graphAndJournalBatches(issued)).toHaveLength(0);
        const afterSecond = await getRootDatabase(receiverCapabilities);
        try {
            expect(afterSecond.currentReplicaName()).toBe(replicaAfterFirst);
        } finally {
            await afterSecond.close();
        }
    });
});

describe('isSourceSnapshotIncorporated', () => {
    /**
     * A receiver which has synchronized from the source, and the source's summary.
     * @param {string} label
     */
    async function incorporatedPair(label) {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource(label);
        const summary = await summaryOf(sourceDatabase);
        await sourceDatabase.close();
        await productionSync(receiverCapabilities);
        const receiver = await getRootDatabase(receiverCapabilities);
        return { receiver, summary };
    }

    /**
     * @param {object} receiver
     * @param {object} summary
     * @returns {Promise<boolean>}
     */
    async function check(receiver, summary) {
        return await isSourceSnapshotIncorporated({
            receiverStorage: receiver.getSchemaStorage(),
            receiverFingerprint: receiver.getFingerprint(),
            source: summary,
        });
    }

    test('answers true for a source the receiver has synchronized from, and false before', async () => {
        const receiverCapabilities = capabilitiesFor('before');
        const receiver = await buildPulledDatabase(receiverCapabilities, 'the receiver wrote this');
        const sourceCapabilities = capabilitiesFor('before-source');
        const sourceDatabase = await buildPulledDatabase(sourceCapabilities, 'the held snapshot holds this');
        try {
            expect(await check(receiver, await summaryOf(sourceDatabase))).toBe(false);
        } finally {
            await sourceDatabase.close();
            await receiver.close();
        }

        const pair = await incorporatedPair('after');
        try {
            expect(await check(pair.receiver, pair.summary)).toBe(true);
            // The receiver's own committed state is trivially covered as well.
            expect(await check(pair.receiver, await summaryOf(pair.receiver))).toBe(true);
        } finally {
            await pair.receiver.close();
        }
    });

    test('answers false when the source is ahead of any writer the receiver retains', async () => {
        const pair = await incorporatedPair('ahead');
        try {
            const sourceAhead = structuredClone(pair.summary);
            const own = sourceAhead.committedState.committedFrontier.find(
                (entry) => entry[0] === sourceAhead.committedState.localWriter
            );
            own[1] = String(Number(own[1]) + 1);
            sourceAhead.committedState.writerHead = own[1];
            expect(await check(pair.receiver, sourceAhead)).toBe(false);

            // A source which has seen more of the receiver's own writer than the
            // receiver retains is not covered either, so the ordinary path still
            // reports the receiver as behind its own writer.
            const ownAhead = structuredClone(pair.summary);
            const receiverWriter = pair.receiver.getFingerprint();
            const existing = ownAhead.committedState.committedFrontier.find(
                (entry) => entry[0] === receiverWriter
            );
            if (existing === undefined) {
                ownAhead.committedState.committedFrontier.push([receiverWriter, '999']);
            } else {
                existing[1] = '999';
            }
            expect(await check(pair.receiver, ownAhead)).toBe(false);
        } finally {
            await pair.receiver.close();
        }
    });

    test('answers false for an incompatible or unreadable source', async () => {
        const pair = await incorporatedPair('incompatible');
        try {
            expect(await check(pair.receiver, { ...pair.summary, version: 'another-version' })).toBe(false);
            expect(await check(pair.receiver, { ...pair.summary, graphScheme: '{}' })).toBe(false);
            expect(await check(pair.receiver, { ...pair.summary, committedState: { nonsense: true } })).toBe(false);
            expect(await check(pair.receiver, { ...pair.summary, fingerprint: undefined })).toBe(false);
            expect(await check(pair.receiver, { ...pair.summary, fingerprint: 'someone-else' })).toBe(false);
        } finally {
            await pair.receiver.close();
        }
    });
});
