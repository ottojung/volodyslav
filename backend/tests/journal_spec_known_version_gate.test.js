/**
 * KNOWN DEPARTURE: the test below is declared with `test.failing` because the
 * current code does not yet follow the cited spec rule. Jest reports it as passing
 * while the code still departs from the rule. When the code is fixed, Jest reports
 * it as failing: change `test.failing` to `test` then.
 *
 * Journal spec check. `database-lifecycle.md` §8.1: "older Journal version
 * without a complete canonical chain to the running version -> fail
 * JournalVersionCompatibilityError; unsupported version -> fail".
 * `incremental-graph-journal-migrations.md` §9b: a machine "must not substitute an
 * independently defined direct v1 -> v3 migration".
 *
 * `internalEnsureInitializedWithMigration` (generators/interface/lifecycle.js)
 * synthesizes a one-edge chain storedVersion -> runningVersion for ANY stored
 * version that differs from the running one, using the running release's callback
 * and the identity codec. Because `global/version` is the application version,
 * that means: a database written by a NEWER release (downgrade), or by a version the
 * release lineage never declared, is migrated instead of refused, and a stored
 * version that historically went v1 -> v2 -> v3 elsewhere is migrated v1 -> v3
 * directly. This probe drives startup the same way
 * journal_migration_chain_startup.test.js does and expects refusal.
 */
const { internalEnsureInitializedWithMigration } = require("../src/generators/interface/lifecycle");
const { isJournalVersionCompatibilityError } = require("../src/generators/incremental_graph/journal");

jest.mock("../src/generators/incremental_graph", () => ({
    getRootDatabase: jest.fn(),
    runMigrationUnsafe: jest.fn(),
    synchronizeNoLock: jest.fn(),
    holidayActivity: jest.fn((_sleeper, work) => work()),
    migrationCallback: jest.fn(() => async () => {}),
    createIncrementalGraph: jest.fn(),
    makeCanonicalMigrationChain: jest.requireActual("../src/generators/incremental_graph/journal_migration_chain").makeCanonicalMigrationChain,
    makeIdentityJournalFormatCodec: jest.requireActual("../src/generators/incremental_graph/migration_codec").makeIdentityJournalFormatCodec,
    isJournalVersionCompatibilityError: jest.requireActual("../src/generators/incremental_graph/journal").isJournalVersionCompatibilityError,
    LIVE_DATABASE_WORKING_PATH: "live-database",
    CHECKPOINT_WORKING_PATH: "checkpoint",
    syncJournalReceiverToSource: jest.fn(),
    runCanonicalBootstrapGate: jest.fn(),
    gitCanonicalBootstrapSource: jest.fn(() => ({ queryCanonicalBootstrap: jest.fn(), publishCanonicalBootstrapIfAbsent: jest.fn() })),
    queryInstallationRecovery: jest.fn(),
    restoreAbsentFrom: jest.fn(),
    isRecoveryDefinitelyAbsent: jest.fn(),
    isRecoveryExists: jest.fn(),
    isRecoveryIndeterminate: jest.fn(),
    makeJournalPublicationError: jest.fn(),
}));

jest.mock("../src/generators/individual", () => ({
    allEvents: { makeBox: jest.fn(() => ({})) },
    config: { makeBox: jest.fn(() => ({})) },
    diarySummary: { makeBox: jest.fn(() => ({})) },
    ontology: { makeBox: jest.fn(() => ({})) },
}));

jest.mock("../src/generators/interface/default_graph", () => ({
    createDefaultGraphDefinition: jest.fn(() => []),
}));

const CURRENT_VERSION = "0.1.0";

/**
 * @param {string} storedVersion
 * @returns {Promise<object>}
 */
function makeFakeDatabase(storedVersion) {
    return {
        getGlobalVersion: async () => storedVersion,
        getVersion: () => CURRENT_VERSION,
        close: async () => {},
    };
}

/**
 * @param {object} capabilities
 * @returns {object}
 */
function makeInterfaceInstance(capabilities) {
    return {
        _incrementalGraph: null,
        _database: null,
        _getCapabilities: () => capabilities,
    };
}


async function startupOutcome(storedVersion) {
    const incrementalGraph = require("../src/generators/incremental_graph");
    const { runCanonicalBootstrapGate, createIncrementalGraph } = incrementalGraph;
    incrementalGraph.getRootDatabase.mockResolvedValue(await makeFakeDatabase(storedVersion));
    runCanonicalBootstrapGate.mockResolvedValue({ status: "no-pre-journal-state" });
    createIncrementalGraph.mockResolvedValue({ graph: true });
    const capabilities = { logger: { logDebug: jest.fn(), logInfo: jest.fn() } };
    const procedure = jest.fn(async (_caps, db) => db);
    let error;
    try {
        await internalEnsureInitializedWithMigration(makeInterfaceInstance(capabilities), procedure);
    } catch (caught) {
        error = caught;
    }
    return { error, procedure };
}

describe("Journal spec: startup refuses stored versions without a declared canonical chain", () => {
    test.failing("a database stored by a newer release is refused, not migrated backwards", async () => {
        const { error, procedure } = await startupOutcome("99.0.0");
        expect(procedure).not.toHaveBeenCalled();
        expect(error !== undefined && isJournalVersionCompatibilityError(error)).toBe(true);
    });

});
