/**
 * KNOWN DEPARTURE: the test below is declared with `test.failing` because the
 * current code does not yet follow the cited spec rule. Jest reports it as passing
 * while the code still departs from the rule. When the code is fixed, Jest reports
 * it as failing: change `test.failing` to `test` then.
 *
 * Journal spec check. `database-lifecycle.md` §4.1: "Failure to query or
 * obtain known synchronized state MUST NOT fall back to fresh creation"; §13a.2:
 * "Discovering expected synchronized state for the current host MUST NOT silently
 * degrade to fresh creation when restoration fails"; §2: a crash during a
 * supported transition must leave a valid lifecycle state.
 *
 * `restoreAbsentFrom` (journal_recovery_source.js) first calls `getRootDatabase`,
 * which creates the live LevelDB directory and writes a freshly generated random
 * fingerprint, and only then builds and writes the restored pair in one batch. If
 * anything fails (or the process dies) between those two points, the live
 * directory exists, so the next startup (`internalEnsureInitialized`) skips the
 * absent-state decision entirely and `prepareIncrementalGraphStorage` initializes a
 * FRESH database under the random fingerprint, although the installation's own
 * recoverable branch still exists.
 *
 * The probe triggers a failure inside restoreAbsentFrom (an unparseable graph
 * scheme on an otherwise held snapshot), then runs ordinary startup again with the
 * same recoverable remote and expects it NOT to end as a fresh, empty installation.
 */
const path = require('path');
const {
    gitInstallationRecoverySource, isRecoveryExists, queryInstallationRecovery,
    LIVE_DATABASE_WORKING_PATH,
} = require('../src/generators/incremental_graph');
const {
    makeContinuationSafeSnapshot, restoreAbsentFrom,
} = require('../src/generators/incremental_graph/journal_recovery_source');
const { readRetainedJournal } = require('../src/generators/incremental_graph/journal_store');
const { journalAuthorToString } = require('../src/generators/incremental_graph/journal');
const { getMockedRootCapabilities } = require('./spies');
const { stubEnvironment, stubLogger } = require('./stubs');
const { stubIncrementalDatabaseRemoteBranches } = require('./stub_incremental_database_remote');

jest.setTimeout(60000);

test.failing('a restore that fails after creating the live directory does not degrade to fresh creation', async () => {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    await stubIncrementalDatabaseRemoteBranches(capabilities, [
        { hostname: capabilities.environment.hostname(), fixtureName: 'populated' },
    ]);
    const answer = await queryInstallationRecovery(gitInstallationRecoverySource(capabilities));
    expect(isRecoveryExists(answer)).toBe(true);
    if (!isRecoveryExists(answer)) return;
    const held = answer.snapshot;
    const recoverableWriter = journalAuthorToString(held.localWriter);

    const broken = makeContinuationSafeSnapshot({
        localWriter: held.localWriter,
        records: [...held.records],
        projection: held.projection,
        writerState: held.writerState,
        databaseVersion: held.databaseVersion,
        graphSchemeString: 'not a graph scheme',
    });
    if (broken instanceof Error) throw broken;
    await expect(restoreAbsentFrom(capabilities, broken)).rejects.toBeDefined();

    const liveDbPath = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
    const leftBehind = (await capabilities.checker.directoryExists(liveDbPath)) !== null;

    // Ordinary next startup, same recoverable remote.
    const { makeInterface } = require('../src/generators/interface');
    const iface = makeInterface(() => capabilities);
    let startupFailed = false;
    try {
        await iface.ensureInitialized();
    } catch {
        startupFailed = true;
    }
    if (startupFailed) {
        return; // failing closed is acceptable
    }
    try {
        const fingerprint = iface._database.getFingerprint();
        const replica = await readRetainedJournal(iface._database.getSchemaStorage().journal);
        if (replica instanceof Error) throw replica;
        const retained = [...replica.values()].flat().length;
        // Diagnostic context for the report.
        expect({ leftBehind, fingerprint, retained }).toEqual({
            leftBehind,
            fingerprint: recoverableWriter,
            retained: held.records.length,
        });
    } finally {
        await iface._database.close();
    }
});
