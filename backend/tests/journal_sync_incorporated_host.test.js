/**
 * Synchronization skips a host whose committed Journal state the receiver already covers.
 *
 * `incremental-graph-journal-sync.md` §Host-count bounded settling schedule and §Pairwise
 * result law item 6 make a synchronization against an already incorporated source a
 * semantic no-op. Two parts of the production path act on that:
 *
 * - the transport reads the host branch's committed metadata with `git show`, checks
 *   that the branch holds the last records of each writer it names, and, when `isSourceSnapshotIncorporated` answers that the receiver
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
} = require("../src/generators/incremental_graph");
const { makeJournalRecordKey } = require("../src/generators/incremental_graph/journal_store");
const { readRetainedJournal } = require("./retained_journal_helper");
const {
    journalAuthorToString,
    makeJournalAuthor,
    makeJournalSequence,
} = require("../src/generators/incremental_graph/journal");
const { journalKeyToString } = require("../src/generators/incremental_graph/database");
const { readHeldSourceSummary } = require("../src/generators/incremental_graph/database/held_source_summary");
const { makeInterface } = require("../src/generators/interface");
const { journalTextToString, stringToJournalKey } = require("../src/generators/incremental_graph/database/types");
const { keyToRelativePath } = require("../src/generators/incremental_graph/database/encoding");
const { stringToJournalText } = require("../src/generators/incremental_graph/database/types");

const allEventsModule = require("../src/generators/individual/all_events/wrapper");
const { mergeEvents } = require("./all_events_test_helpers");
const { metaEventsComputor } = require("./meta_events_test_computor");
const eventContextComputor = require("../src/generators/individual/event_context/wrapper").computor;

const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { syncJournalReceiverToSource } = require("./merge_rules_helpers");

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
    const events = [
        {
            id: eventId.fromString("aaaaaaaaa:1"),
            date: fromISOString("2020-01-01T09:00:00.000Z"),
            original,
            input: original,
            creator: CREATOR,
        },
    ];
    const graph = await createIncrementalGraph(capabilities, db, [
        {
            output: "all_events",
            inputs: [],
            computor: allEventsModule.computor,
            merge: require("../src/generators/individual").allEvents.merge,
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
    await mergeEvents(graph, events);
    return graph;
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
    // These batches can also write or drop the checkpoint's render base
    // (`render/incremental.js`), which is bookkeeping about the database, not a write of it.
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
    /** @type {Map<string, string>} */
    const journalTexts = new Map();
    for await (const key of storage.journal.keys()) {
        journalTexts.set(String(key), journalTextToString(await storage.journal.get(key)));
    }
    return {
        fingerprint: await storage.global.get('fingerprint'),
        version: await storage.global.get('version'),
        graphScheme: await storage.global.get('graph_scheme'),
        committedState: JSON.parse(journalTextToString(stateText)),
        readJournalText: async (/** @type {string} */ key) => journalTexts.get(key),
        lacksJournalKey: async (/** @type {string} */ key) => !journalTexts.has(key),
    };
}

/**
 * The journal key of a database's own last record.
 *
 * @param {object} db
 * @returns {Promise<string>}
 */
async function lastOwnRecordKey(db) {
    const prefix = 'record|' + db.getFingerprint() + '|';
    /** @type {Array<string>} */
    const own = [];
    for await (const key of db.getSchemaStorage().journal.keys()) {
        if (String(key).startsWith(prefix)) own.push(String(key));
    }
    own.sort();
    const last = own[own.length - 1];
    if (last === undefined) throw new Error('the database retains no own record');
    return last;
}

/**
 * Run `action` against the database of `capabilities`, opened for the call.
 *
 * @template T
 * @param {object} capabilities
 * @param {(db: object) => Promise<T>} action
 * @returns {Promise<T>}
 */
async function withDatabase(capabilities, action) {
    const db = await getRootDatabase(capabilities);
    try {
        return await action(db);
    } finally {
        await db.close();
    }
}

/**
 * The journal key of the record that follows `writerHead` under a record-key prefix.
 *
 * @param {string} prefix - `record|<writer>|`.
 * @param {string} writerHead
 * @returns {Promise<string>}
 */
async function nextOwnRecordKeyOf(prefix, writerHead) {
    const { makeJournalRecordKey } = require("../src/generators/incremental_graph/journal_store");
    const { makeJournalAuthor, makeJournalSequence } = require("../src/generators/incremental_graph/journal");
    const { journalKeyToString } = require("../src/generators/incremental_graph/database");
    const writer = prefix.slice('record|'.length, -1);
    const key = makeJournalRecordKey(makeJournalAuthor(writer), makeJournalSequence(String(BigInt(writerHead) + BigInt(1))));
    return journalKeyToString(key);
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
    return { receiverCapabilities, sourceCapabilities, sourceDatabase };
}

/**
 * Replace the held snapshot on the remote host branch with a new commit.
 *
 * `change` receives the checkpoint work tree after it has been cleared of the previous
 * snapshot's rendered files, and writes whatever the new commit should hold.
 *
 * @param {object} capabilities - The receiver's capabilities, which own the remote.
 * @param {(workTree: string) => Promise<void>} change
 * @returns {Promise<void>}
 */
async function republishHeldSnapshot(capabilities, change) {
    const remotePath = capabilities.environment.generatorsRepository();
    const workTree = await capabilities.creator.createTemporaryDirectory();
    const git = (/** @type {Array<string>} */ ...args) => capabilities.git.call(
        "-C", workTree, "-c", "user.name=volodyslav", "-c", "user.email=volodyslav", ...args
    );
    try {
        await capabilities.git.call("clone", "--quiet", "--branch", "source-host-main", "--", remotePath, workTree);
        await change(workTree);
        await git("add", "--all");
        await git("commit", "--quiet", "-m", "republish held snapshot");
        await git("push", "--quiet", "origin", "source-host-main");
    } finally {
        await capabilities.deleter.deleteDirectory(workTree);
    }
}

/**
 * Render `sourceDatabase`'s active replica as the whole held snapshot of `workTree`.
 *
 * @param {object} capabilities
 * @param {object} sourceDatabase
 * @param {string} workTree
 * @returns {Promise<void>}
 */
async function renderHeldSnapshot(capabilities, sourceDatabase, workTree) {
    const rendered = path.join(workTree, DATABASE_SUBPATH, 'r');
    fs.rmSync(rendered, { recursive: true, force: true });
    await renderToFilesystem(capabilities, sourceDatabase, rendered, sourceDatabase.currentReplicaName());
}

/**
 * Delete the receiver's own last retained record, as a host which lost the tail of its
 * own writer history would.
 *
 * @param {object} capabilities
 * @returns {Promise<void>}
 */
async function dropLastOwnRecord(capabilities) {
    const db = await getRootDatabase(capabilities);
    try {
        const prefix = 'record|' + db.getFingerprint() + '|';
        const journal = db.getSchemaStorage().journal;
        /** @type {Array<string>} */
        const own = [];
        for await (const key of journal.keys()) {
            if (String(key).startsWith(prefix)) own.push(String(key));
        }
        own.sort();
        const last = own[own.length - 1];
        if (last === undefined) throw new Error('the receiver retains no own record');
        await journal.del(last);
    } finally {
        await db.close();
    }
}

/**
 * The error a synchronization raises, or `undefined` when it succeeds.
 *
 * @param {() => Promise<void>} run
 * @returns {Promise<unknown>}
 */
async function failureOf(run) {
    try {
        await run();
        return undefined;
    } catch (error) {
        return error;
    }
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
        // so the second synchronization reads four small files and one record per writer
        // from it and stops there.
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

    test('the skip asks Git the same small questions however long the host history grows', async () => {
        const { receiverCapabilities, sourceCapabilities, sourceDatabase } = await receiverWithPublishedSource('cost');
        await sourceDatabase.close();
        await productionSync(receiverCapabilities);

        /**
         * Count the Git subcommands of one synchronization.
         * @returns {Promise<Record<string, number>>}
         */
        async function gitCallsOfOneSync() {
            /** @type {Record<string, number>} */
            const counts = {};
            const original = receiverCapabilities.git;
            const counting = Object.create(original);
            counting.call = (/** @type {Array<string>} */ ...args) => {
                for (const subcommand of ['show', 'cat-file', 'ls-tree', 'worktree', 'ls-files']) {
                    if (args.includes(subcommand)) counts[subcommand] = (counts[subcommand] ?? 0) + 1;
                }
                if (args.includes('ls-tree') && (args.includes('-r') || !args.includes('--'))) {
                    counts['whole-tree listing'] = (counts['whole-tree listing'] ?? 0) + 1;
                }
                return original.call(...args);
            };
            receiverCapabilities.git = counting;
            try {
                await productionSync(receiverCapabilities);
            } finally {
                receiverCapabilities.git = original;
            }
            return counts;
        }

        const first = await gitCallsOfOneSync();
        for (const change of ['a first change', 'a second change', 'a third change']) {
            const source = await getRootDatabase(sourceCapabilities);
            try {
                const graph = await makeRealGraph(sourceCapabilities, source, change);
                await graph.invalidate("all_events");
                await graph.pull("event_context");
                await republishHeldSnapshot(
                    receiverCapabilities,
                    (workTree) => renderHeldSnapshot(sourceCapabilities, source, workTree)
                );
            } finally {
                await source.close();
            }
            await productionSync(receiverCapabilities);
        }
        const later = await gitCallsOfOneSync();

        // Four small metadata files, the last two records of the one writer the host's
        // frontier names (a validation, which states no time of its own, and the value
        // before it, which does), and one path lookup for a record past its head.
        expect(first).toEqual({ show: 6, 'ls-tree': 1 });
        expect(later).toEqual(first);
    });

    test('the shipped synchronization entry point skips an incorporated host', async () => {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('shipped');
        await sourceDatabase.close();
        // This test's graph is not the release's default graph, so the interface is given
        // its open database, and reopening after each finished synchronization stops at
        // the schema check.
        const iface = makeInterface(() => receiverCapabilities);
        const synchronizeOnce = async () => {
            iface._database = await getRootDatabase(receiverCapabilities);
            await expect(iface.synchronizeDatabase()).rejects.toThrow(/graph_scheme string mismatch/);
        };
        await synchronizeOnce();
        const skipped = () => receiverCapabilities.logger.logInfo.mock.calls.filter(
            (/** @type {Array<unknown>} */ call) => call[1] === 'Host branch is already incorporated; skipping merge'
        ).length;
        expect(skipped()).toBe(0);
        await synchronizeOnce();
        // `Interface.synchronizeDatabase` wires the check in; without it the second
        // synchronization would check the host out again.
        expect(skipped()).toBe(1);
    });
});

describe('the incorporation skip falls back to the ordinary synchronization when it cannot vouch', () => {
    test('a receiver that lost part of its own history is reported, not skipped', async () => {
        const ordinary = await receiverWithPublishedSource('lost-ordinary');
        await ordinary.sourceDatabase.close();
        await productionSync(ordinary.receiverCapabilities);
        await dropLastOwnRecord(ordinary.receiverCapabilities);
        const ordinaryFailure = await failureOf(() => synchronizeNoLock(
            ordinary.receiverCapabilities, { journalSync: syncJournalReceiverToSource }
        ));

        const skipping = await receiverWithPublishedSource('lost-skipping');
        await skipping.sourceDatabase.close();
        await productionSync(skipping.receiverCapabilities);
        await dropLastOwnRecord(skipping.receiverCapabilities);
        const worktreeAdds = instrumentWorktreeAdds(skipping.receiverCapabilities);
        const skippingFailure = await failureOf(() => productionSync(skipping.receiverCapabilities));

        // Both receivers fail the same way; only their fingerprints differ.
        const anonymous = (/** @type {unknown} */ failure) => String(failure).replace(/[a-z]{16}/g, 'W');
        // The device's own checkpoint notices the loss before any host is looked at.
        expect(ordinaryFailure).toBeDefined();
        expect(worktreeAdds()).toBe(0);
        expect(anonymous(skippingFailure)).toBe(anonymous(ordinaryFailure));
    });

    test('a host branch whose committed writer state cannot be read is checked out again', async () => {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('unreadable');
        await sourceDatabase.close();
        await productionSync(receiverCapabilities);
        await republishHeldSnapshot(receiverCapabilities, async (workTree) => {
            const replica = path.join(workTree, DATABASE_SUBPATH, 'r');
            const statePath = fs.readdirSync(replica, { recursive: true })
                .map((entry) => path.join(replica, String(entry)))
                .find((entry) => /journal[/\\]state$/.test(entry));
            if (statePath === undefined) throw new Error('the held snapshot has no journal state file');
            fs.rmSync(statePath);
        });
        const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

        // The skip cannot read the host's committed frontier, so it does not decide; the
        // ordinary synchronization checks the host out and judges the snapshot itself.
        await failureOf(() => productionSync(receiverCapabilities));
        expect(worktreeAdds()).toBe(1);
    });

    test('a host branch missing the last record its committed state names is checked out again', async () => {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('headless');
        const headKey = await lastOwnRecordKey(sourceDatabase);
        await sourceDatabase.close();
        await productionSync(receiverCapabilities);
        await republishHeldSnapshot(receiverCapabilities, async (workTree) => {
            // The renderer's path for the key, relative to the rendered replica.
            const relative = keyToRelativePath('!x!!journal!' + headKey).slice(2);
            const recordPath = path.join(workTree, DATABASE_SUBPATH, 'r', relative);
            if (!fs.existsSync(recordPath)) throw new Error('the held snapshot has no file at ' + relative);
            fs.rmSync(recordPath);
        });
        const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

        // The committed metadata still says the receiver covers the host, but the branch
        // no longer holds what that metadata describes, so the skip does not vouch for it;
        // the ordinary synchronization checks the host out and judges the snapshot.
        await failureOf(() => productionSync(receiverCapabilities));
        expect(worktreeAdds()).toBe(1);
    });

    test('a host branch holding an own-writer record past its committed head is checked out again', async () => {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('beyond');
        const headKey = await lastOwnRecordKey(sourceDatabase);
        const committed = (await summaryOf(sourceDatabase)).committedState;
        await sourceDatabase.close();
        await productionSync(receiverCapabilities);
        // The key of the record one past the committed head: the head key's own
        // writer, with the coordinate the record-key encoding gives the next sequence.
        const prefix = headKey.slice(0, headKey.lastIndexOf('|') + 1);
        const nextKey = (await nextOwnRecordKeyOf(prefix, committed.writerHead));
        await republishHeldSnapshot(receiverCapabilities, async (workTree) => {
            const replica = path.join(workTree, DATABASE_SUBPATH, 'r');
            const headPath = path.join(replica, keyToRelativePath('!x!!journal!' + headKey).slice(2));
            const nextPath = path.join(replica, keyToRelativePath('!x!!journal!' + nextKey).slice(2));
            fs.copyFileSync(headPath, nextPath);
        });
        const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

        // The ordinary path refuses a source whose retained writer runs past its committed
        // head, so the skip must not vouch for it.
        const failure = await failureOf(() => productionSync(receiverCapabilities));
        expect(worktreeAdds()).toBe(1);
        expect(failure).toBeDefined();
    });

    for (const variant of ['malformed', 'stale']) {
        test(`a receiver whose retained-state summary is ${variant} is checked out again`, async () => {
            const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('summary-' + variant);
            await sourceDatabase.close();
            const before = await withDatabase(receiverCapabilities, (db) => db.getSchemaStorage().journal.get('retained_state'));
            await productionSync(receiverCapabilities);
            await withDatabase(receiverCapabilities, (db) => db.getSchemaStorage().journal.put(
                'retained_state',
                variant === 'malformed' ? stringToJournalText('{not json') : before
            ));
            const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

            // The ordinary path refuses such a summary, so the skip must not vouch for it.
            const failure = await failureOf(() => productionSync(receiverCapabilities));
            expect(worktreeAdds()).toBe(1);
            expect(failure).toBeDefined();
        });
    }

    /**
     * Rewrite the receiver's persisted retained-state summary metadata.
     *
     * @param {object} capabilities
     * @param {(metadata: {localWriter: string, admittedLengths: Array<[string, string]>}, own: string) => void} edit
     * @returns {Promise<void>}
     */
    async function editSummary(capabilities, edit) {
        await withDatabase(capabilities, async (db) => {
            const journal = db.getSchemaStorage().journal;
            const metadata = JSON.parse(journalTextToString(await journal.get('retained_state')));
            edit(metadata, db.getFingerprint());
            await journal.put('retained_state', stringToJournalText(JSON.stringify(metadata)));
        });
    }

    /** @type {Array<[string, (metadata: {localWriter: string, admittedLengths: Array<[string, string]>}, own: string) => void]>} */
    const summaryEdits = [
        ['names another local writer', (metadata) => {
            metadata.localWriter = 'abcdefghijklmnop';
        }],
        ['admits another length of one writer', (metadata, own) => {
            const entry = metadata.admittedLengths.find((candidate) => candidate[0] !== own) ??
                metadata.admittedLengths[0];
            if (entry === undefined) throw new Error('the summary admits no writer');
            entry[1] = String(BigInt(entry[1]) + BigInt(1));
        }],
        ['admits a writer the receiver does not retain', (metadata) => {
            metadata.admittedLengths.push(['zzzzzzzzzzzzzzzz', '1']);
        }],
    ];
    for (const [description, edit] of summaryEdits) {
        test(`a receiver whose retained-state summary ${description} is checked out again`, async () => {
            const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('summary-edit');
            await sourceDatabase.close();
            await productionSync(receiverCapabilities);
            await editSummary(receiverCapabilities, edit);
            const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

            // Each of these is one axis of the ordinary path's stale-summary refusal.
            const failure = await failureOf(() => productionSync(receiverCapabilities));
            expect(worktreeAdds()).toBe(1);
            expect(failure).toBeDefined();
        });
    }

    test('a receiver that lost its own tail is reported even when its summary agrees with what remains', async () => {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('lost-consistent');
        await sourceDatabase.close();
        await productionSync(receiverCapabilities);
        await editSummary(receiverCapabilities, (metadata, own) => {
            const entry = metadata.admittedLengths.find((candidate) => candidate[0] === own);
            if (entry === undefined) throw new Error('the summary does not admit the receiver');
            entry[1] = String(BigInt(entry[1]) - BigInt(1));
        });
        await dropLastOwnRecord(receiverCapabilities);
        const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

        // The committed state and the device's own checkpoint both still name the dropped
        // record; the checkpoint is asked first, before any host is looked at.
        const failure = await failureOf(() => productionSync(receiverCapabilities));
        expect(worktreeAdds()).toBe(0);
        expect(failure).toBeDefined();
    });

    test('a Git failure while looking for a record past the host head is not read as its absence', async () => {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('ls-tree-fails');
        await sourceDatabase.close();
        await productionSync(receiverCapabilities);
        const original = receiverCapabilities.git;
        const failing = Object.create(original);
        failing.call = (/** @type {Array<string>} */ ...args) => args.includes('ls-tree')
            ? Promise.reject(new Error('a transient Git failure'))
            : original.call(...args);
        receiverCapabilities.git = failing;
        const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

        await failureOf(() => productionSync(receiverCapabilities));
        expect(worktreeAdds()).toBe(1);
    });

    test('an incorporation check that throws falls back to the ordinary synchronization', async () => {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('throws');
        await sourceDatabase.close();
        await productionSync(receiverCapabilities);
        const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

        await synchronizeNoLock(receiverCapabilities, {
            journalSync: syncJournalReceiverToSource,
            journalSourceIncorporated: async () => {
                throw new Error('the check could not decide');
            },
        });
        expect(worktreeAdds()).toBe(1);
    });

    test('a host that advances after being incorporated is imported again', async () => {
        const { receiverCapabilities, sourceCapabilities, sourceDatabase } =
            await receiverWithPublishedSource('advances');
        await sourceDatabase.close();
        await productionSync(receiverCapabilities);
        const afterFirst = await getRootDatabase(receiverCapabilities);
        const recordsAfterFirst = await retainedIdsOf(afterFirst);
        await afterFirst.close();

        const source = await getRootDatabase(sourceCapabilities);
        try {
            const graph = await makeRealGraph(sourceCapabilities, source, 'the held snapshot changed this');
            await graph.invalidate("all_events");
            await graph.pull("event_context");
            await republishHeldSnapshot(
                receiverCapabilities,
                (workTree) => renderHeldSnapshot(sourceCapabilities, source, workTree)
            );
        } finally {
            await source.close();
        }
        const issued = instrumentBatches(receiverCapabilities);
        const worktreeAdds = instrumentWorktreeAdds(receiverCapabilities);

        await productionSync(receiverCapabilities);

        expect(worktreeAdds()).toBe(1);
        expect(graphAndJournalBatches(issued)).toHaveLength(1);
        const afterSecond = await getRootDatabase(receiverCapabilities);
        try {
            const recordsAfterSecond = await retainedIdsOf(afterSecond);
            expect(recordsAfterSecond.length).toBeGreaterThan(recordsAfterFirst.length);
            expect(recordsAfterSecond).toEqual(expect.arrayContaining(recordsAfterFirst));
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
            receiverJournal: receiver.replicaJournalSublevel(receiver.currentReplicaName()),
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
            const sourceAhead = ({ ...pair.summary, committedState: structuredClone(pair.summary.committedState) });
            const own = sourceAhead.committedState.committedFrontier.find(
                (entry) => entry[0] === sourceAhead.committedState.localWriter
            );
            own[1] = String(Number(own[1]) + 1);
            sourceAhead.committedState.writerHead = own[1];
            expect(await check(pair.receiver, sourceAhead)).toBe(false);

            // A source which has seen more of the receiver's own writer than the
            // receiver retains is not covered either, so the ordinary path still
            // reports the receiver as behind its own writer.
            const ownAhead = ({ ...pair.summary, committedState: structuredClone(pair.summary.committedState) });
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

    test('answers false when the receiver has no retained-state summary', async () => {
        const pair = await incorporatedPair('no-summary');
        try {
            expect(await check(pair.receiver, pair.summary)).toBe(true);
            await pair.receiver.getSchemaStorage().journal.del('retained_state');
            expect(await check(pair.receiver, pair.summary)).toBe(false);
        } finally {
            await pair.receiver.close();
        }
    });

    test('asks the source for the last records of every writer its frontier names', async () => {
        const pair = await incorporatedPair('heads');
        try {
            /** @type {Array<string>} */
            const asked = [];
            const answering = (/** @type {(text: string | undefined) => string | undefined} */ change) => ({
                ...pair.summary,
                readJournalText: async (/** @type {string} */ key) => {
                    asked.push(key);
                    return change(await pair.summary.readJournalText(key));
                },
            });
            expect(await check(pair.receiver, answering(() => undefined))).toBe(false);
            // Another record under the same key: the two databases forked.
            expect(await check(pair.receiver, answering((text) => text + ' '))).toBe(false);
            asked.length = 0;
            expect(await check(pair.receiver, answering((text) => text))).toBe(true);
            const writers = pair.summary.committedState.committedFrontier
                .filter((/** @type {[string, string]} */ entry) => entry[1] !== '0')
                .map((/** @type {[string, string]} */ entry) => entry[0]);
            expect(writers.length).toBeGreaterThan(0);
            // Each writer's last record is a validation, which states no time of its own, so
            // the value before it is compared too.
            expect(asked).toHaveLength(2 * writers.length);
            for (const writer of writers) {
                expect(asked.some((key) => key.startsWith('record|' + writer + '|'))).toBe(true);
            }
        } finally {
            await pair.receiver.close();
        }
    });

    test('answers false for a source whose committed frontier names no record', async () => {
        const pair = await incorporatedPair('empty-frontier');
        try {
            const empty = {
                ...pair.summary,
                committedState: {
                    ...structuredClone(pair.summary.committedState),
                    committedFrontier: [],
                    writerHead: '0',
                },
                // A fresh host which has authored nothing holds no record at all.
                readJournalText: async () => 'any',
                lacksJournalKey: async () => true,
            };
            // The ordinary path refuses a source that retains no record, so an empty
            // frontier is not vouched for either.
            expect(await check(pair.receiver, empty)).toBe(false);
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

    test('answers false for a source ahead on a writer that is not the first its frontier names', async () => {
        const pair = await incorporatedPair('second-writer');
        try {
            const state = structuredClone(pair.summary.committedState);
            // A writer sorting after every real fingerprint, which the receiver does not retain.
            state.committedFrontier.push(['zzzzzzzzzzzzzzzz', '1']);
            const ahead = { ...pair.summary, committedState: state, readJournalText: async () => 'any' };
            expect(await check(pair.receiver, ahead)).toBe(false);
        } finally {
            await pair.receiver.close();
        }
    });

    test('the host branch summary holds the head of every writer asked for, not only the first', async () => {
        const { receiverCapabilities, sourceDatabase } = await receiverWithPublishedSource('every-head');
        await sourceDatabase.close();
        await productionSync(receiverCapabilities);
        const db = await getRootDatabase(receiverCapabilities);
        try {
            const summary = await readHeldSourceSummary(
                receiverCapabilities,
                path.join(receiverCapabilities.environment.workingDirectory(), 'generators-database'),
                'origin/source-host-main',
                path.posix.join(DATABASE_SUBPATH, 'r'),
                db.currentReplicaName()
            );
            if (summary === undefined) throw new Error('the host branch has no readable summary');
            const own = summary.committedState.committedFrontier.find((/** @type {[string, string]} */ entry) => entry[1] !== '0');
            const present = journalKeyToString(makeJournalRecordKey(makeJournalAuthor(own[0]), makeJournalSequence(own[1])));
            const absent = journalKeyToString(makeJournalRecordKey(makeJournalAuthor('zzzzzzzzzzzzzzzz'), makeJournalSequence('1')));
            expect(await summary.readJournalText(present)).toBe(
                journalTextToString(await db.getSchemaStorage().journal.get(stringToJournalKey(present)))
            );
            expect(await summary.readJournalText(absent)).toBeUndefined();
        } finally {
            await db.close();
        }
    });
});
