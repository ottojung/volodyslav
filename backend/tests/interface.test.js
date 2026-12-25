/**
 * Tests for generators/interface module.
 */

jest.setTimeout(15000);

const path = require("path");
const {
    makeInterface,
    isInterface,
} = require("../src/generators/interface");
const {
    LIVE_DATABASE_WORKING_PATH,
} = require("../src/generators/incremental_graph");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { transaction } = require("../src/event_log_storage");
const {
    stubIncrementalDatabaseRemote,
    stubIncrementalDatabaseRemoteBranches,
} = require("./stub_incremental_database_remote");
const { readCommittedWriterState } = require("../src/generators/incremental_graph/journal_store");
const { readRetainedJournal } = require("./retained_journal_helper");
const { makeReplicaSource } = require("../src/generators/incremental_graph/journal/oracle");
const {
    makeContinuationSafeSnapshot,
} = require("../src/generators/incremental_graph/journal_recovery_source");
const { deriveInputPositions, GRAPH_SCHEME_KEY } = require("../src/generators/incremental_graph/database/graph_scheme");
const { makeNodeIdentifier, nodeIdentifierToString } = require("../src/generators/incremental_graph/database/node_identifier");
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { LAST_NODE_INDEX_KEY } = require("../src/generators/incremental_graph/database");
const { journalAuthorToString } = require("../src/generators/incremental_graph/journal");
const { getMockedRootCapabilities } = require("./spies");
const {
    stubLogger,
    stubEnvironment,
    stubDatetime,
    ensureLiveDatabaseDirectory,
} = require("./stubs");
const { projectRetainedJournal, restoreAbsentFrom } = require("./merge_rules_helpers");

/**
 * @typedef {import('../src/generators/incremental_graph/database/types').DatabaseCapabilities} DatabaseCapabilities
 */

/**
 * Creates test capabilities.
 * @returns {Promise<object>}
 */
async function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    ensureLiveDatabaseDirectory(capabilities);
    await stubIncrementalDatabaseRemote(capabilities);
    return capabilities;
}

/**
 * Builds a minimal well-formed event for testing.
 * @param {string} id
 * @param {string} input
 */
function makeEvent(id, input) {
    return {
        id: eventId.fromString(id),
        date: fromISOString("2024-01-01T00:00:00.000Z"),
        original: `text ${input}`,
        input: `text ${input}`,
        creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
    };
}

/**
 * Read one live database's retained journal, committed writer state and materialized
 * projection into a continuation-safe recovery snapshot, so a test can hold the
 * installation's synchronized state and restore it after deleting the live database.
 * @param {object} db
 * @returns {Promise<object>}
 */
async function continuationSafeSnapshotOf(db) {
    const storage = db.getSchemaStorage();
    const replica = await readRetainedJournal(storage.journal);
    if (replica instanceof Error) {
        throw replica;
    }
    const committed = await readCommittedWriterState(storage.journal, db.getFingerprint());
    if (committed instanceof Error) {
        throw committed;
    }
    const graphSchemeString = await storage.global.get(GRAPH_SCHEME_KEY);
    const currentInputKeysOfNode = (nodeKeyString) => {
        try {
            return deriveInputPositions(graphSchemeString, nodeKeyString);
        } catch (error) {
            return [];
        }
    };
    const projection = await projectRetainedJournal({
        source: makeReplicaSource(replica),
        localWriter: committed.localWriter,
        currentInputKeysOfNode,
    });
    if (projection instanceof Error) {
        throw projection;
    }
    const snapshot = makeContinuationSafeSnapshot({
        localWriter: committed.localWriter,
        records: [...replica.values()].flat(),
        projection,
        writerState: committed,
        databaseVersion: await storage.global.get("version"),
        graphSchemeString,
    });
    if (snapshot instanceof Error) {
        throw snapshot;
    }
    return snapshot;
}

/**
 * Writes events to the event log gitstore via a transaction.
 * @param {object} capabilities
 * @param {Array<object>} events
 */
async function writeEventsToStore(capabilities, events) {
    await transaction(capabilities, async (storage) => {
        for (const event of events) {
            storage.addEntry(event, []);
        }
    });
}

describe("generators/interface", () => {
    describe("makeInterface()", () => {
        test("creates and returns an interface instance", async () => {
            const capabilities = await getTestCapabilities();
            const iface = makeInterface(() => capabilities);
            await iface.ensureInitialized();
            expect(isInterface(iface)).toBe(true);
        });
    });

    describe("update()", () => {
        test("stores events in database under all_events key", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            await iface.mergeEntries([
                makeEvent("event-1", "First event"),
                makeEvent("event-2", "Second event"),
            ]);

            const result = await iface._incrementalGraph.pull("all_events");
            expect(result).toBeDefined();
            expect(result.events).toHaveLength(2);
            expect(result.events[0].id).toBe("event-1");
            expect(result.events[1].id).toBe("event-2");

            const freshness = await iface.getFreshness("all_events");
            expect(freshness).toBe("up-to-date");
        });

        test("reflects the updated state after an event is replaced", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            await iface.mergeEntries([makeEvent("event-1", "original text")]);

            let result = await iface._incrementalGraph.pull("all_events");
            expect(result.events).toHaveLength(1);
            expect(result.events[0].id).toBe("event-1");

            // Replace event-1 with new content and add event-2
            await iface.mergeEntries([
                makeEvent("event-1", "updated text"),
                makeEvent("event-2", "new event"),
            ]);

            result = await iface._incrementalGraph.pull("all_events");
            expect(result.events).toHaveLength(2);
            const ids = result.events.map((e) => e.id);
            expect(ids).toContain("event-1");
            expect(ids).toContain("event-2");
            const e1 = result.events.find((e) => e.id === "event-1");
            expect(e1).toBeDefined();
            expect(e1.input).toBe("text updated text");
        });

        test("handles empty store (returns no events)", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            await iface.mergeEntries([]);

            const result = await iface._incrementalGraph.pull("all_events");
            expect(result).toBeDefined();
            expect(result.events).toHaveLength(0);

            const freshness = await iface.getFreshness("all_events");
            expect(freshness).toBe("up-to-date");
        });

        test("update() persists all_events immediately (up-to-date after update)", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            await iface.mergeEntries([makeEvent("event-1", "first")]);
            await iface.pullGraphNode("all_events");

            await iface.mergeEntries([makeEvent("event-2", "second")]);

            // With the fix, update() immediately pulls, so the node is always up-to-date.
            await expect(iface.getFreshness("all_events")).resolves.toBe(
                "up-to-date"
            );
            // Entries are merged in, so the first entry stays beside the second.
            await expect(iface.pullGraphNode("all_events")).resolves.toMatchObject({
                type: "all_events",
                events: [{ id: "event-1" }, { id: "event-2" }],
            });
            await expect(iface.getFreshness("all_events")).resolves.toBe(
                "up-to-date"
            );
        });

        test("an empty merge returns without touching or initializing the graph", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await expect(iface.mergeEntries([])).resolves.toBeUndefined();
            await expect(iface.changeDeletedEntryIds([], [])).resolves.toBeUndefined();
            // Nothing was merged, so the graph was not opened for it.
            expect(iface._incrementalGraph).toBeNull();

            await iface.ensureInitialized();
            const graph = iface._incrementalGraph;
            const merge = jest.spyOn(graph, "merge");
            await iface.mergeEntries([]);
            await iface.changeDeletedEntryIds([], []);
            expect(merge).not.toHaveBeenCalled();
        });

        test("does not fail when synchronizeDatabase() runs concurrently with an entry merge", async () => {
            // Regression test: a synchronization started while an entry merge is in
            // flight must wait for it, rather than set _incrementalGraph to null
            // under it, and the merged entry must survive the synchronization.
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            // Use deferred promises to control timing deterministically.
            /** @type {() => void} */
            let resolveMergeDone;
            const mergeDone = new Promise((resolve) => {
                resolveMergeDone = resolve;
            });
            /** @type {() => void} */
            let resolveAllowReturn;
            const allowReturn = new Promise((resolve) => {
                resolveAllowReturn = resolve;
            });

            // Intercept merge() to create a controlled pause: after the merge completes
            // (releasing its graph locks), we signal that the race window is open, then
            // wait before returning so the test can inject a concurrent sync.
            const graph = iface._incrementalGraph;
            const originalMerge = graph.merge.bind(graph);
            graph.merge = async (...args) => {
                const result = await originalMerge(...args);
                // Observe mode has now been released — the race window is open.
                resolveMergeDone();
                // Hold here until the test releases us.
                await allowReturn;
                return result;
            };

            // Start the entry merge — it will block inside our patched merge().
            const mergePromise = iface.mergeEntries([makeEvent("event-1", "concurrent")]);

            // Wait until the graph merge has finished.
            await mergeDone;

            // Start synchronizeDatabase() NOW: it must not replace the graph while
            // mergeEntries() is still running.
            const syncPromise = iface.synchronizeDatabase();

            // Give the event loop a chance to process any immediately-runnable microtasks
            // (in particular, let synchronizeDatabase try to acquire its locks).
            await new Promise((resolve) => setImmediate(resolve));

            // Let merge() return.
            resolveAllowReturn();

            // The entry merge should succeed.
            await expect(mergePromise).resolves.toBeUndefined();

            // Let sync finish too.
            await syncPromise;

            // Verify the events survive.
            const events = await iface.getAllEvents();
            expect(events).toHaveLength(1);
            expect(events[0].id.identifier).toBe("event-1");
        });

        test("events survive a simulated restart (synchronizeDatabase reopen)", async () => {
            // Regression test: events must not reset to [] after a restart.
            // Before the fix, update() only invalidated all_events without persisting the
            // new value, so a restart would cause the next pull to recompute from an empty
            // initial state, wiping all events.
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            await iface.mergeEntries([
                makeEvent("event-1", "First event"),
                makeEvent("event-2", "Second event"),
            ]);

            // Simulate a restart: close and reopen the database.
            await iface.synchronizeDatabase();

            // Events must still be present after the restart.
            const events = await iface.getAllEvents();
            expect(events).toHaveLength(2);
            const ids = events.map((e) => e.id.identifier);
            expect(ids).toContain("event-1");
            expect(ids).toContain("event-2");
        });
    });

    describe("synchronizeDatabase()", () => {
        test("closes and reopens the database when the interface is initialized", async () => {
            const capabilities = await getTestCapabilities();
            const originalInitialize = capabilities.levelDatabase.initialize;
            /** @type {Array<{ open: jest.Mock, close: jest.Mock }>} */
            const rawDatabases = [];
            capabilities.levelDatabase.initialize = jest.fn((databasePath) => {
                const db = originalInitialize(databasePath);
                const originalOpen = db.open.bind(db);
                const originalClose = db.close.bind(db);
                db.open = jest.fn(() => originalOpen());
                db.close = jest.fn(() => originalClose());
                rawDatabases.push(db);
                return db;
            });

            const iface = makeInterface(() => capabilities);
            await iface.ensureInitialized();

            await iface.synchronizeDatabase();

            expect(rawDatabases).toHaveLength(4);
            expect(capabilities.levelDatabase.initialize).toHaveBeenCalledTimes(4);
            // [0] opened by startup to see whether the live directory holds a database.
            expect(rawDatabases[0].close).toHaveBeenCalledTimes(1);
            // [1] initial live DB, closed at the start of synchronizeDatabase.
            expect(rawDatabases[1].close).toHaveBeenCalledTimes(1);
            // [2] DB opened by synchronizeNoLock during the regular sync call.
            expect(rawDatabases[2].close).toHaveBeenCalledTimes(1);
            // [3] the new live DB opened after synchronizeDatabase.
            expect(rawDatabases[3].open).toHaveBeenCalled();
            expect(iface.isInitialized()).toBe(true);
            await expect(iface._incrementalGraph.pull("all_events")).resolves.toMatchObject({
                type: "all_events",
                events: [],
            });
        });
    });

    describe("getEventBasicContext()", () => {
        test("returns context for event with shared hashtags", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            const events = [
                makeEvent("1", "First #project event"),
                makeEvent("2", "Second #project event"),
                makeEvent("3", "Unrelated #other event"),
            ];

            await writeEventsToStore(capabilities, events);

            // Get context for first event
            const context = await iface.getEventBasicContext(events[0]);

            // Should include both events with #project
            expect(context).toHaveLength(2);
            const contextIds = context.map((e) => e.id.identifier);
            expect(contextIds).toContain("1");
            expect(contextIds).toContain("2");
            expect(contextIds).not.toContain("3");
        });

        test("returns only the event itself when no shared hashtags", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            const events = [makeEvent("1", "Event without hashtags")];

            await writeEventsToStore(capabilities, events);

            const context = await iface.getEventBasicContext(events[0]);

            expect(context).toHaveLength(1);
            expect(context[0].id.identifier).toBe("1");
        });

        test("propagates through incremental graph before returning context", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            const events = [makeEvent("1", "Test #tag event")];

            await writeEventsToStore(capabilities, events);

            // Get context - this should trigger propagation
            const context = await iface.getEventBasicContext(events[0]);

            expect(context).toBeDefined();
            expect(context).toHaveLength(1);

            // Verify that event_context was computed in the incremental graph
            const eventContextEntry = await iface._incrementalGraph.pull("event_context");
            expect(eventContextEntry).toBeDefined();
            expect(eventContextEntry.type).toBe("event_context");
            expect(eventContextEntry.contexts).toHaveLength(1);
        });
    });

    describe("getAllEvents()", () => {
        test("returns all events from the incremental graph", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            await writeEventsToStore(capabilities, [
                makeEvent("event-1", "First event"),
                makeEvent("event-2", "Second event"),
            ]);

            const events = await iface.getAllEvents();

            expect(events).toHaveLength(2);
            const ids = events.map((e) => e.id.identifier);
            expect(ids).toContain("event-1");
            expect(ids).toContain("event-2");
        });

        test("returns empty array when no events exist", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            const events = await iface.getAllEvents();
            expect(events).toHaveLength(0);
        });

        test("returns events with proper DateTime instances (cache hit path)", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            await writeEventsToStore(capabilities, [makeEvent("event-1", "First event")]);

            // First call: computes all_events fresh
            const firstResult = await iface.getAllEvents();
            expect(firstResult).toHaveLength(1);

            // Second call: reads from DB cache – DateTime must still be a proper instance
            const secondResult = await iface.getAllEvents();
            expect(secondResult).toHaveLength(1);
            // Ensure the date supports DateTime methods (would throw on plain JSON object)
            expect(typeof secondResult[0].date.toISOString()).toBe("string");
        });
    });

    describe("getEvent()", () => {
        test("returns the event for an existing id", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            const event1 = makeEvent("event-1", "First event");
            await writeEventsToStore(capabilities, [event1]);

            const result = await iface.getEvent("event-1");
            expect(result).not.toBeNull();
            expect(result.id.identifier).toBe("event-1");
        });

        test("returns null for a non-existent id", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            const result = await iface.getEvent("does-not-exist");
            expect(result).toBeNull();
        });

        test("can fetch multiple different events in sequence (cache hit path)", async () => {
            const capabilities = await getTestCapabilities();
            const iface = capabilities.interface;
            await iface.ensureInitialized();

            await writeEventsToStore(capabilities, [
                makeEvent("event-1", "First event"),
                makeEvent("event-2", "Second event"),
            ]);

            // First call primes the all_events cache
            const first = await iface.getEvent("event-1");
            expect(first).not.toBeNull();
            expect(first.id.identifier).toBe("event-1");

            // Second call uses the cached all_events – DateTime must remain functional
            const second = await iface.getEvent("event-2");
            expect(second).not.toBeNull();
            expect(second.id.identifier).toBe("event-2");
            expect(typeof second.date.toISOString()).toBe("string");
        });
    });

    describe("Type guards", () => {
        test("isInterface correctly identifies instances", async () => {
            const capabilities = await getTestCapabilities();
            const iface = makeInterface(() => capabilities);
            await iface.ensureInitialized();

            expect(isInterface(iface)).toBe(true);
            expect(isInterface({})).toBe(false);
            expect(isInterface(null)).toBe(false);
            expect(isInterface(undefined)).toBe(false);
        });
    });

    describe("absent-state decision", () => {
        test("V3: Exists(ContinuationSafeSnapshot) restores the held snapshot", async () => {
            const capabilities = await getTestCapabilities();
            const first = makeInterface(() => capabilities);
            await first.ensureInitialized();
            await first.mergeEntries([
                makeEvent("event-1", "First event"),
                makeEvent("event-2", "Second event"),
            ]);

            const snapshot = await continuationSafeSnapshotOf(first._database);
            const destroyedAllocatorWatermark = await first._database
                .getSchemaStorage()
                .global.get(LAST_NODE_INDEX_KEY);
            await first._database.close();

            const liveDbPath = path.join(
                capabilities.environment.workingDirectory(),
                LIVE_DATABASE_WORKING_PATH
            );
            await capabilities.deleter.deleteDirectory(liveDbPath);
            await restoreAbsentFrom(capabilities, snapshot);

            const second = makeInterface(() => capabilities);
            await second.ensureInitialized();

            await expect(second.getAllEvents()).resolves.toHaveLength(2);
            expect(isInterface(second)).toBe(true);

            const restoredStorage = second._database.getSchemaStorage();
            // The restore is receiver-less, so the continuing installation identity,
            // the retained history and the allocator watermark are the snapshot's own
            // rather than a newly generated fingerprint's.
            await expect(restoredStorage.global.get("fingerprint"))
                .resolves.toBe(journalAuthorToString(snapshot.localWriter));
            await expect(restoredStorage.global.get(LAST_NODE_INDEX_KEY))
                .resolves.toBe(destroyedAllocatorWatermark);
            const restoredReplica = await readRetainedJournal(restoredStorage.journal);
            if (restoredReplica instanceof Error) {
                throw restoredReplica;
            }
            expect([...restoredReplica.values()].flat()).toHaveLength(snapshot.records.length);
            await second._database.close();
        });

        test("V3b: authoring after absent restore continues the restored history", async () => {
            const capabilities = await getTestCapabilities();
            const first = makeInterface(() => capabilities);
            await first.ensureInitialized();
            await first.mergeEntries([
                makeEvent("event-1", "First event"),
                makeEvent("event-2", "Second event"),
            ]);

            const snapshot = await continuationSafeSnapshotOf(first._database);
            const destroyedAllocatorWatermark = await first._database
                .getSchemaStorage()
                .global.get(LAST_NODE_INDEX_KEY);
            await first._database.close();

            const liveDbPath = path.join(
                capabilities.environment.workingDirectory(),
                LIVE_DATABASE_WORKING_PATH
            );
            await capabilities.deleter.deleteDirectory(liveDbPath);
            await restoreAbsentFrom(capabilities, snapshot);

            const second = makeInterface(() => capabilities);
            await second.ensureInitialized();
            await second.mergeEntries([
                makeEvent("event-1", "First event"),
                makeEvent("event-2", "Second event"),
                makeEvent("event-3", "Third event"),
            ]);

            // The restored installation continues under the snapshot's writer
            // identity with its history intact: the new write is visible
            // alongside the restored events, the retained history strictly
            // grows, and the allocator watermark never moves backwards.
            await expect(second.getAllEvents()).resolves.toHaveLength(3);
            await expect(second._database.getSchemaStorage().global.get("fingerprint"))
                .resolves.toBe(journalAuthorToString(snapshot.localWriter));
            const advancedWatermark = await second._database
                .getSchemaStorage()
                .global.get(LAST_NODE_INDEX_KEY);
            expect(Number(advancedWatermark))
                .toBeGreaterThanOrEqual(Number(destroyedAllocatorWatermark));
            const grownReplica = await readRetainedJournal(
                second._database.getSchemaStorage().journal
            );
            if (grownReplica instanceof Error) {
                throw grownReplica;
            }
            expect([...grownReplica.values()].flat().length)
                .toBeGreaterThan(snapshot.records.length);
            await second._database.close();
        });

        test("absent restoration reuses an allocator index from a discarded unpublished suffix", async () => {
            const capabilities = await getTestCapabilities();
            const first = makeInterface(() => capabilities);
            await first.ensureInitialized();
            await first.mergeEntries([makeEvent("retained-event", "retained node")]);

            const snapshot = await continuationSafeSnapshotOf(first._database);
            const retainedAllocatorWatermark = snapshot.writerState.allocatorWatermark;
            await first._database.close();

            const liveDbPath = path.join(
                capabilities.environment.workingDirectory(),
                LIVE_DATABASE_WORKING_PATH
            );
            // Simulate allocations committed locally after the held remote cut,
            // then lost with the complete database. The recovery source's prefix
            // remains the only retained copy, so those unpublished coordinates
            // and indices cannot re-enter supported history.
            const abandoned = makeInterface(() => capabilities);
            await abandoned.ensureInitialized();
            const abandonedGraph = abandoned._incrementalGraph;
            await abandoned.mergeEntries([makeEvent("lost-event", "lost suffix node")]);
            await abandonedGraph.pull("events_count");
            const destroyedAllocatorWatermark = await abandoned._database
                .getSchemaStorage()
                .global.get(LAST_NODE_INDEX_KEY);
            expect(destroyedAllocatorWatermark).toBeGreaterThan(retainedAllocatorWatermark);
            const abandonedWriterState = await readCommittedWriterState(
                abandoned._database.getSchemaStorage().journal,
                abandoned._database.getFingerprint()
            );
            if (abandonedWriterState instanceof Error) throw abandonedWriterState;
            expect(abandonedWriterState.writerHead.__value).not.toBe("0");
            await abandoned._database.close();
            await capabilities.deleter.deleteDirectory(liveDbPath);

            await restoreAbsentFrom(capabilities, snapshot);

            const restored = makeInterface(() => capabilities);
            await restored.ensureInitialized();
            const restoredStorage = restored._database.getSchemaStorage();
            await expect(restoredStorage.global.get(LAST_NODE_INDEX_KEY))
                .resolves.toBe(retainedAllocatorWatermark);
            expect(restored._database.getCurrentAllocationWatermark())
                .toBe(retainedAllocatorWatermark);
            const reused = restored._database.generateNodeIdentifier();
            expect(nodeIdentifierToString(reused)).toBe(nodeIdentifierToString(
                makeNodeIdentifier(restored._database.getFingerprint(), retainedAllocatorWatermark + 1)
            ));
            await restored._database.close();
        }, 30000);


        test("V4: DefinitelyAbsent permits fresh creation", async () => {
            const capabilities = getMockedRootCapabilities();
            stubEnvironment(capabilities);
            stubLogger(capabilities);
            stubDatetime(capabilities);

            // A remote which holds no branch for this installation, so the fresh
            // creation retains no foreign history and publishes a new branch.
            const gitDir = capabilities.environment.generatorsRepository();
            await capabilities.git.call("init", "--bare", "--", gitDir);
            const workTree = path.join(
                capabilities.environment.workingDirectory(),
                "bootstrap-v4-setup"
            );
            await capabilities.creator.createDirectory(workTree);
            await capabilities.git.call(
                "init", "--initial-branch", "main", "--", workTree
            );
            const readmeFile = path.join(workTree, "README");
            const readmeObj = await capabilities.creator.createFile(readmeFile);
            await capabilities.writer.writeFile(readmeObj, "bootstrap test remote");
            await capabilities.git.call("-C", workTree, "add", "--all");
            await capabilities.git.call(
                "-C", workTree,
                "-c", "user.name=test",
                "-c", "user.email=test@example.com",
                "commit", "-m", "initial"
            );
            await capabilities.git.call(
                "-C", workTree, "remote", "add", "origin", "--", gitDir
            );
            await capabilities.git.call("-C", workTree, "push", "origin", "main");

            ensureLiveDatabaseDirectory(capabilities);
            const liveDbPath = path.join(
                capabilities.environment.workingDirectory(),
                LIVE_DATABASE_WORKING_PATH
            );
            await capabilities.deleter.deleteDirectory(liveDbPath);
            const emptyDb = await getRootDatabase(capabilities);
            await emptyDb.close();

            const iface = makeInterface(() => capabilities);
            await iface.ensureInitialized();

            expect(isInterface(iface)).toBe(true);
            await iface._database.close();
        });

        test("DefinitelyAbsent fresh creation ignores a foreign Journal-state host branch", async () => {
            const capabilities = getMockedRootCapabilities();
            stubEnvironment(capabilities);
            stubLogger(capabilities);
            stubDatetime(capabilities);

            // The remote holds only another host's branch, which carries Journal
            // state. `database-lifecycle.md` §4.3 requires a fresh replica to retain
            // no foreign history, and `database-boot-sequence.md` §7.1 deletes the
            // fallback to normal synchronization from an empty local database, so
            // fresh creation must neither merge this branch nor fail on it.
            await stubIncrementalDatabaseRemoteBranches(capabilities, [
                { hostname: "other-host", fixtureName: "populated" },
            ]);

            ensureLiveDatabaseDirectory(capabilities);
            const liveDbPath = path.join(
                capabilities.environment.workingDirectory(),
                LIVE_DATABASE_WORKING_PATH
            );
            await capabilities.deleter.deleteDirectory(liveDbPath);
            const emptyDb = await getRootDatabase(capabilities);
            await emptyDb.close();

            const iface = makeInterface(() => capabilities);
            await iface.ensureInitialized();

            expect(isInterface(iface)).toBe(true);

            const replica = await readRetainedJournal(iface._database.getSchemaStorage().journal);
            if (replica instanceof Error) {
                throw replica;
            }
            expect([...replica.values()].flat()).toHaveLength(0);
            await iface._database.close();
        });

        test("without a recovery authority startup fails with no fresh fallback", async () => {
            const capabilities = await getTestCapabilities();
            const liveDbPath = path.join(
                capabilities.environment.workingDirectory(),
                LIVE_DATABASE_WORKING_PATH
            );
            await capabilities.deleter.deleteDirectory(liveDbPath);
            await capabilities.deleter.deleteDirectory(capabilities.environment.generatorsRepository());
            // No authoritative recovery answer is obtainable; startup must fail closed.

            const iface = makeInterface(() => capabilities);
            await expect(iface.ensureInitialized()).rejects.toThrow(/installation recovery/);
            expect(await capabilities.checker.directoryExists(liveDbPath)).toBe(null);
        });

        test("an absent local database with no configured recovery source fails closed", async () => {
            const capabilities = await getTestCapabilities();
            const liveDbPath = path.join(
                capabilities.environment.workingDirectory(),
                LIVE_DATABASE_WORKING_PATH
            );
            await capabilities.deleter.deleteDirectory(liveDbPath);
            await capabilities.deleter.deleteDirectory(capabilities.environment.generatorsRepository());

            const iface = makeInterface(() => capabilities);
            await expect(iface.ensureInitialized()).rejects.toThrow(/installation recovery/);
            expect(await capabilities.checker.directoryExists(liveDbPath)).toBe(null);
        });
    });
});
