/**
 * Journal spec check: crash injection at every durable write of the two startup
 * transitions that build a database from something other than a live Journal replica:
 * the absent-installation restore and the canonical bootstrap install.
 *
 * Rules:
 * - `database-lifecycle.md` §2 and `$id-6158827469032147`: a crash during a supported
 *   transition leaves a valid lifecycle state.
 * - `database-lifecycle.md` §4.1 and §13a.2: an interrupted absent-state restore must not
 *   leave anything the next startup would read as an existing database, so the next
 *   startup takes the absent-state decision again and never degrades to fresh creation.
 * - `database-lifecycle.md` §8.2: an interrupted canonical bootstrap leaves the
 *   pre-Journal database selected; the cutover is the replica pointer move alone.
 * - `incremental-graph-journal-testing.md` §Lifecycle fault-model tests: injected process
 *   crashes at publication and cutover boundaries expose only permitted states, and a
 *   retry reaches the final state.
 *
 * Each transition is first run uninterrupted to count its durable writes and learn its
 * final state. Then, for every write index N, the installation is put back to its state
 * before the transition, the transition is rerun, and the process "dies" at write N:
 * that write and every later one fail. The test reads the state left behind and requires
 * it to be the old state or the final one, never anything in between, and then requires
 * a retry, taken the way the next startup would take it, to reach exactly the final state.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
    getRootDatabase,
    GRAPH_SCHEME_KEY,
    parseGraphScheme,
} = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isRecoveryExists,
    queryInstallationRecovery,
    LIVE_DATABASE_WORKING_PATH,
} = require("../src/generators/incremental_graph");
const { gitInstallationRecoverySource, restoreAbsentFrom, stageCanonicalBootstrap, verifyTargetReplica } = require("./merge_rules_helpers");
const { runCanonicalBootstrapGate } = require("../src/generators/incremental_graph/journal_bootstrap_gate");
const {
    journalAuthorToString,
    makeCanonicalBootstrapSnapshot,
    makeCohortBootstrapSource,
    makeJournalAuthor,
    readLegacyBootstrapState,
} = require("../src/generators/incremental_graph/journal");
const allEventsModule = require("../src/generators/individual/all_events/wrapper");
const { mergeEvents } = require("./all_events_test_helpers");
const { metaEventsComputor } = require("./meta_events_test_computor");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger, stubRandomSeed } = require("./stubs");
const { stubIncrementalDatabaseRemoteBranches } = require("./stub_incremental_database_remote");

jest.setTimeout(600000);

/**
 * Every durable write a LevelDB opened through these capabilities is asked for passes
 * through this switch. When armed at N, write N and every write after it fail, as if the
 * process had died at that write.
 * @param {*} capabilities
 */
function installCrashSwitch(capabilities) {
    const control = { counting: false, count: 0, crashAt: Infinity, levels: [] };
    const initialize = capabilities.levelDatabase.initialize;
    capabilities.levelDatabase.initialize = (databasePath) => {
        const level = initialize(databasePath);
        control.levels.push(level);
        for (const method of ["batch", "put", "del", "clear"]) {
            const original = level[method].bind(level);
            level[method] = (...args) => {
                if (control.counting) {
                    control.count += 1;
                    if (control.count >= control.crashAt) {
                        return Promise.reject(new Error("injected crash"));
                    }
                }
                return original(...args);
            };
        }
        return level;
    };
    return control;
}

/**
 * @param {*} control
 * @param {number} crashAt
 */
function arm(control, crashAt) {
    control.count = 0;
    control.crashAt = crashAt;
    control.counting = true;
}

/**
 * @param {*} control
 */
function disarm(control) {
    control.counting = false;
    control.crashAt = Infinity;
}

/**
 * The process died: every LevelDB handle it held is released, as the operating system
 * releases a dead process's locks. A handle the code under test left open after the
 * injected failure would otherwise make the retry's open fail on the LOCK file, which
 * is an artifact of simulating the crash inside one process.
 * @param {*} control
 */
async function releaseHandlesOfDeadProcess(control) {
    for (const level of control.levels) {
        if (level.status === "open" || level.status === "opening") {
            await level.close();
        }
    }
    control.levels = [];
}

/**
 * Whether the active replica's graph equals the replay of its own retained Journal.
 * @param {*} db
 * @returns {Promise<string | undefined>} The failure, or `undefined` when it holds.
 */
async function replicaCheck(db) {
    try {
        const author = makeJournalAuthor(db.getFingerprint());
        if (author instanceof Error) throw author;
        const graphScheme = parseGraphScheme(await db.getSchemaStorage().global.get(GRAPH_SCHEME_KEY));
        await verifyTargetReplica(db.getSchemaStorage(), db.getActiveIdentifierLookup(), graphScheme, author, "active");
        return undefined;
    } catch (error) {
        return String(error && error.message ? error.message : error);
    }
}

/**
 * Differences between two key/value maps, for a readable failure.
 * @param {Map<string, string>} a
 * @param {Map<string, string>} b
 * @returns {string[]}
 */
function contentDifferences(a, b) {
    const out = [];
    for (const [k, v] of a) if (b.get(k) !== v) out.push((b.has(k) ? "differs at " : "extra ") + k);
    for (const k of b.keys()) if (!a.has(k)) out.push("missing " + k);
    return out.slice(0, 5);
}

/**
 * @param {string} from
 * @param {string} to
 */
function replaceDirectory(from, to) {
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(from, to, { recursive: true });
}

describe("Journal spec: crash injection at startup lifecycle transitions", () => {
    /**
     * The absent-state restore (`restoreAbsentFrom`): every LevelDB write it makes
     * goes into the staging directory, and the live directory appears only through the
     * final move. So a crash at any write, or at the move itself, must leave no live
     * directory at all, and the next startup restores again from the recovery source.
     */
    test("every crash point of an absent-installation restore leaves no live database or the complete restored one", async () => {
        const capabilities = getMockedRootCapabilities();
        stubEnvironment(capabilities);
        stubLogger(capabilities);
        await stubIncrementalDatabaseRemoteBranches(capabilities, [
            { hostname: capabilities.environment.hostname(), fixtureName: "populated" },
        ]);
        const control = installCrashSwitch(capabilities);
        const moveDirectory = capabilities.mover.moveDirectory;
        let moveFails = false;
        capabilities.mover.moveDirectory = async (...args) => {
            if (moveFails) {
                throw new Error("injected crash at the move");
            }
            return await moveDirectory(...args);
        };

        const workingDirectory = capabilities.environment.workingDirectory();
        const livePath = path.join(workingDirectory, LIVE_DATABASE_WORKING_PATH);
        const stagingPath = livePath + ".restoring";

        const firstAnswer = await queryInstallationRecovery(gitInstallationRecoverySource(capabilities));
        expect(isRecoveryExists(firstAnswer)).toBe(true);
        if (!isRecoveryExists(firstAnswer)) return;
        const snapshot = firstAnswer.snapshot;
        const expectedFingerprint = journalAuthorToString(snapshot.localWriter);

        /**
         * The installation's whole persisted database, or `undefined` when there is no
         * live directory, which is the Absent state the next startup recovers from.
         */
        const stateOfInstallation = async () => {
            if (!fs.existsSync(livePath)) {
                return undefined;
            }
            const db = await getRootDatabase(capabilities);
            try {
                const contents = new Map();
                for await (const [key, value] of db.db.iterator({ keyEncoding: "utf8", valueEncoding: "utf8" })) {
                    contents.set(String(key), String(value));
                }
                return {
                    contents,
                    fingerprint: db.getFingerprint(),
                    check: await replicaCheck(db),
                };
            } finally {
                await db.close();
            }
        };

        /**
         * The startup's absent-state branch, as `internalBootstrap` takes it: only when
         * the live directory is absent, query the recovery source and restore what it holds.
         */
        const startupRestore = async () => {
            if (fs.existsSync(livePath)) {
                return;
            }
            const answer = await queryInstallationRecovery(gitInstallationRecoverySource(capabilities));
            if (!isRecoveryExists(answer)) {
                throw new Error("the recovery source no longer holds the snapshot");
            }
            await restoreAbsentFrom(capabilities, answer.snapshot);
        };

        const putBackAbsent = () => {
            fs.rmSync(livePath, { recursive: true, force: true });
            fs.rmSync(stagingPath, { recursive: true, force: true });
        };

        expect(await stateOfInstallation()).toBeUndefined();
        arm(control, Infinity);
        await restoreAbsentFrom(capabilities, snapshot);
        disarm(control);
        const writes = control.count;
        const restored = await stateOfInstallation();
        expect(restored).toBeDefined();
        if (restored === undefined) return;
        expect(restored.check).toBeUndefined();
        expect(restored.fingerprint).toBe(expectedFingerprint);
        expect(fs.existsSync(stagingPath)).toBe(false);
        expect(writes).toBeGreaterThan(1);

        const failures = [];
        /**
         * @param {string} label
         * @param {() => Promise<void>} crashingRun
         */
        const checkCrashPoint = async (label, crashingRun) => {
            putBackAbsent();
            let crashed = false;
            try {
                await crashingRun();
            } catch {
                crashed = true;
            }
            disarm(control);
            moveFails = false;
            // No handle is released here: a failed open must release its own LevelDB
            // handle, so the in-process retry below can open the staging directory.
            if (!crashed) {
                failures.push(label + " was not reported");
            }
            const crashedState = await stateOfInstallation();
            if (crashedState !== undefined) {
                const diff = contentDifferences(crashedState.contents, restored.contents);
                if (diff.length !== 0 || crashedState.check !== undefined) {
                    failures.push(label + " left a live database which is not the complete restored one: " +
                        [...diff, crashedState.check].filter(Boolean).join("; "));
                }
            }

            await startupRestore();
            const retried = await stateOfInstallation();
            if (retried === undefined) {
                failures.push("retry after " + label + " left no live database");
                return;
            }
            if (retried.check !== undefined) {
                failures.push("retry after " + label + ": " + retried.check);
            }
            if (retried.fingerprint !== expectedFingerprint) {
                failures.push("retry after " + label + " adopted the fingerprint " + retried.fingerprint);
            }
            const diff = contentDifferences(retried.contents, restored.contents);
            if (diff.length !== 0) {
                failures.push("retry after " + label + " differs from the uninterrupted restore: " + diff.join("; "));
            }
            if (fs.existsSync(stagingPath)) {
                failures.push("retry after " + label + " left the staging directory behind");
            }
        };

        for (let crashAt = 1; crashAt <= writes; crashAt++) {
            await checkCrashPoint("crash at write " + crashAt + " of " + writes, async () => {
                arm(control, crashAt);
                await restoreAbsentFrom(capabilities, snapshot);
            });
        }
        // The one step after the last write: the database closed, the staging directory
        // is complete, and the process dies before it is moved into place.
        await checkCrashPoint("crash at the move into place", async () => {
            moveFails = true;
            await restoreAbsentFrom(capabilities, snapshot);
        });

        expect(failures).toEqual([]);
    });

    /**
     * The canonical bootstrap install (`installCanonicalBootstrap`, reached through
     * `runCanonicalBootstrapGate`): the inactive replica is cleared and written, and the
     * replica pointer moves last. A crash at any write leaves the pre-Journal replica
     * active and unchanged, or the complete bootstrapped one.
     */
    test.each([
        ["this replica creating the canonical artifact", "create"],
        ["this replica joining another creator's artifact", "join"],
    ])("every crash point of a canonical bootstrap install by %s leaves the old or the bootstrapped replica", async (_label, mode) => {
        const capabilities = getMockedRootCapabilities();
        stubLogger(capabilities);
        stubEnvironment(capabilities);
        stubDatetime(capabilities);
        stubRandomSeed(capabilities);
        const control = installCrashSwitch(capabilities);
        const clock = capabilities.datetime.getCurrentDateTime();
        const resetClock = () => capabilities.datetime.setDateTime(clock);

        let foreignArtifact;
        {
            const db = await getRootDatabase(capabilities);
            try {
                await makeRealGraph(capabilities, db);
                await clearJournalRecords(db);
                if (mode === "join") {
                    foreignArtifact = await foreignArtifactOf(db, "zzzzzzzzz");
                }
            } finally {
                await db.close();
            }
        }
        const livePath = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
        const saved = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "crash-bootstrap-")), "db");
        replaceDirectory(livePath, saved);
        const putBackOld = () => {
            replaceDirectory(saved, livePath);
            resetClock();
        };

        /**
         * A cohort that holds what it is given: before any publication it answers
         * definite absence (or, for a join, holds another creator's artifact), and
         * after a publication it holds the published artifact, as the shared Git slot
         * would, so a retry after a crash resumes from the held copy.
         */
        const makeCohort = () => {
            const held = { artifact: foreignArtifact ?? null, publications: 0 };
            const source = makeCohortBootstrapSource({
                async queryCanonicalBootstrap() {
                    return held.artifact;
                },
                async publishCanonicalBootstrapIfAbsent(candidate) {
                    if (held.artifact !== null) {
                        throw new Error("a cohort which already holds an artifact must never be asked to publish");
                    }
                    held.publications += 1;
                    held.artifact = makeCanonicalBootstrapSnapshot({
                        records: candidate.records,
                        creatorWriter: candidate.creatorWriter,
                        bootstrapFrontier: candidate.bootstrapFrontier,
                        databaseVersion: candidate.targetVersion,
                        graphSchemeString: candidate.graphSchemeString,
                    });
                    return { published: true, artifact: held.artifact };
                },
            });
            if (source instanceof Error) throw source;
            return { held, source };
        };

        /**
         * One startup's bootstrap gate over the live database. Every bootstrap generates
         * a new fingerprint; each startup draws the same one here, so that the state a
         * retry reaches can be compared with the uninterrupted one.
         * @param {*} source
         */
        const startupGate = async (source) => {
            stubRandomSeed(capabilities);
            const db = await getRootDatabase(capabilities);
            try {
                return await runCanonicalBootstrapGate({ rootDatabase: db, nodeDefs: nodeDefsOf(), source });
            } finally {
                await db.close();
            }
        };

        const stateOfActive = async () => {
            const db = await getRootDatabase(capabilities);
            try {
                const active = db.currentReplicaName();
                const contents = new Map();
                for await (const [key, value] of db.db.sublevel(active, { valueEncoding: "utf8" }).iterator()) {
                    contents.set(String(key), String(value));
                }
                return { active, contents, check: await replicaCheck(db) };
            } finally {
                await db.close();
            }
        };
        /**
         * @param {{active: string, contents: Map<string, string>}} a
         * @param {{active: string, contents: Map<string, string>}} b
         */
        const differences = (a, b) => [
            ...(a.active === b.active ? [] : ["active replica " + a.active + " vs " + b.active]),
            ...contentDifferences(a.contents, b.contents),
        ];

        const before = await stateOfActive();
        // A pre-Journal replica retains no Journal, so its graph is not a replay of one.
        expect(before.check).toBeDefined();

        const reference = makeCohort();
        arm(control, Infinity);
        const outcome = await startupGate(reference.source);
        disarm(control);
        const writes = control.count;
        expect(outcome.status).toBe("canonical-bootstrapped");
        expect(outcome.operation).toBe(mode === "join" ? "join-canonical-bootstrap" : "resume-canonical-creator");
        const after = await stateOfActive();
        expect(after.check).toBeUndefined();
        expect(after.active).not.toBe(before.active);
        expect(writes).toBeGreaterThan(1);

        const failures = [];
        for (let crashAt = 1; crashAt <= writes; crashAt++) {
            const label = "crash at write " + crashAt + " of " + writes;
            putBackOld();
            const cohort = makeCohort();
            arm(control, crashAt);
            let crashed = false;
            try {
                await startupGate(cohort.source);
            } catch {
                crashed = true;
            }
            disarm(control);
            await releaseHandlesOfDeadProcess(control);
            if (!crashed) {
                failures.push(label + " was not reported");
            }

            const crashedState = await stateOfActive();
            const isOld = differences(crashedState, before).length === 0 && crashedState.check === before.check;
            const isFinal = differences(crashedState, after).length === 0 && crashedState.check === undefined;
            if (!isOld && !isFinal) {
                failures.push(label + " exposed an intermediate state: " +
                    [...differences(crashedState, before), crashedState.check].filter(Boolean).join("; "));
            }

            resetClock();
            const retriedOutcome = await startupGate(cohort.source);
            const retried = await stateOfActive();
            if (isOld && retriedOutcome.status !== "canonical-bootstrapped") {
                failures.push("retry after " + label + " answered " + retriedOutcome.status);
            }
            if (retried.check !== undefined) {
                failures.push("retry after " + label + ": " + retried.check);
            }
            const sameAsFinal = contentDifferences(retried.contents, after.contents);
            if (sameAsFinal.length !== 0) {
                failures.push("retry after " + label + " differs from the uninterrupted install: " + sameAsFinal.join("; "));
            }
            if (cohort.held.publications > 1) {
                failures.push("retry after " + label + " published a second artifact");
            }
        }
        fs.rmSync(path.dirname(saved), { recursive: true, force: true });
        expect(failures).toEqual([]);
    });
});

const CREATOR = {
    name: "tester",
    uuid: "0f6c1a1e-0000-4000-8000-000000000000",
    version: "1.0.0",
    hostname: "host.example",
};

/**
 * The graph the bootstrap case runs over: two heads, the second of which has the first
 * as an input, so the cut carries a validity edge and a derived value.
 * @param {*} capabilities
 * @param {*} db
 */
async function makeRealGraph(capabilities, db) {
    const events = [
        {
            id: eventId.fromString("aaaaaaaaa:1"),
            date: fromISOString("2020-01-01T09:00:00.000Z"),
            original: "today I ate a sandwich",
            input: "today I ate a sandwich",
            creator: CREATOR,
        },
        {
            id: eventId.fromString("aaaaaaaaa:2"),
            date: fromISOString("2020-01-02T09:00:00.000Z"),
            original: "today I ate a second sandwich",
            input: "today I ate a second sandwich",
            creator: CREATOR,
        },
    ];
    const graph = await createIncrementalGraph(capabilities, db, [
        { output: "all_events", inputs: [], computor: allEventsModule.computor, merge: require("../src/generators/individual").allEvents.merge, isDeterministic: false, hasSideEffects: false },
        { output: "meta_events", inputs: ["all_events"], computor: metaEventsComputor, isDeterministic: true, hasSideEffects: false },
    ]);
    await mergeEvents(graph, events);
    await graph.pull("meta_events");
}

/**
 * The node definitions the running release configures, which fix the graph scheme the
 * gate compares an artifact against.
 */
function nodeDefsOf() {
    return [
        { output: "all_events", inputs: [], computor: allEventsModule.computor, merge: require("../src/generators/individual").allEvents.merge, isDeterministic: false, hasSideEffects: false },
        { output: "meta_events", inputs: ["all_events"], computor: metaEventsComputor, isDeterministic: true, hasSideEffects: false },
    ];
}

/**
 * Remove every Journal record, which leaves what a supported pre-Journal database is:
 * materialized state and no Journal.
 * @param {*} db
 */
async function clearJournalRecords(db) {
    const storage = db.getSchemaStorage();
    const operations = [];
    for await (const key of storage.journal.keys()) {
        operations.push(storage.journal.delOp(key));
    }
    await storage.batch(operations);
}

/**
 * Each materialized node's direct inputs, from the inverse relation the replica persists.
 * @param {*} storage
 * @param {Array<Array<string>>} serializedLookup
 * @returns {Promise<Map<string, Array<string>>>}
 */
async function directInputsOf(storage, serializedLookup) {
    const keyByIdentifier = new Map(serializedLookup.map(([identifier, key]) => [identifier, key]));
    const inputs = new Map();
    for (const [identifier] of serializedLookup) {
        for (const dependent of (await storage.valid.get(identifier)) ?? []) {
            const existing = inputs.get(dependent);
            if (existing === undefined) {
                inputs.set(dependent, [keyByIdentifier.get(identifier)]);
                continue;
            }
            existing.push(keyByIdentifier.get(identifier));
        }
    }
    return inputs;
}

/**
 * The canonical artifact another creator's identical pre-Journal graph stages, which is
 * what a joining replica is offered.
 * @param {*} db
 * @param {string} creator
 */
async function foreignArtifactOf(db, creator) {
    const storage = db.getSchemaStorage();
    const serializedLookup = await storage.global.get("identifiers_keys_map");
    const inputs = await directInputsOf(storage, serializedLookup);
    const nodes = [];
    for (const [identifier, nodeKey] of serializedLookup) {
        const timestamps = await storage.timestamps.get(identifier);
        nodes.push({
            nodeKeyString: nodeKey,
            nodeIdentifier: identifier,
            payload: await storage.values.get(identifier),
            createdAt: timestamps.createdAt,
            modifiedAt: timestamps.modifiedAt,
            upToDate: (await storage.freshness.get(identifier)) === "up-to-date",
            validInputs: inputs.get(identifier) ?? [],
        });
    }
    const legacyState = readLegacyBootstrapState({
        graphSchemeString: await storage.global.get("graph_scheme"),
        lastNodeIndex: await storage.global.get("last_node_index"),
        nodes,
    });
    if (legacyState instanceof Error) throw legacyState;
    const candidate = stageCanonicalBootstrap({
        legacyState,
        creatorWriter: makeJournalAuthor(creator),
        targetVersion: db.getVersion(),
    });
    if (candidate instanceof Error) throw candidate;
    return makeCanonicalBootstrapSnapshot({
        records: candidate.records,
        creatorWriter: candidate.creatorWriter,
        bootstrapFrontier: candidate.bootstrapFrontier,
        databaseVersion: candidate.targetVersion,
        graphSchemeString: candidate.graphSchemeString,
    });
}
