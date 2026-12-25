/**
 * The §8 gate: where startup takes the canonical-bootstrap decision.
 *
 * `database-lifecycle.md` §8.1 makes the migration/bootstrap gate part
 * of startup, and §8.2 makes its consequences binding: no local cutover before a
 * durable canonical artifact has been selected, and an unresolved publication outcome
 * leaves the supported pre-Journal database selected while startup fails before graph
 * APIs are exposed.
 *
 * This module is the gate. It decides whether the active replica is even a pre-Journal
 * source, resolves the canonical bootstrap when it is, installs the resolved cut, and
 * reports the outcome. Three of its four outcomes leave the replica alone:
 *
 * - `no-pre-journal-state` — the replica is fresh, empty, or a Journal replica, so
 *   startup continues with whatever the migration gate selected. Startup never reads a
 *   Journal replica as a pre-Journal source. A replica an unfinished upgrade left at its
 *   pre-Journal version is not one, although it holds a Journal
 *   (`journal_unfinished_upgrade.js`): it is bootstrapped again from its graph.
 * - `unresolved-canonical-bootstrap` — the cohort slot's durable state is unknown, so
 *   nothing was written, the pre-Journal database is still the active persisted state,
 *   and the caller fails startup. §8.2 requires a re-query before any retry, so this
 *   outcome is reported rather than retried here.
 * - `canonical-bootstrapped` — the resolved cut was installed and the replica pointer
 *   moved.
 *
 * A database which holds another device's Journal is refused by name
 * (`journal_foreign_writer.js`), because nothing after this gate can use it.
 *
 * A `JournalError` from reading the source, from the arbitration, or from either
 * consumer is thrown: those are compatibility and fork conditions which startup must
 * fail on by name, not outcomes to be retried.
 *
 * The cohort bootstrap source is deployment configuration supplied by the caller. It is
 * deliberately not persisted in the database and not derived from a locator the database
 * owns, which is what keeps a transport identity out of IncrementalGraph state.
 */

/** @typedef {import('./journal/errors').AnyJournalError} JournalError */
/** @typedef {import('./database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('./database/root_database').ReplicaName} ReplicaName */
/** @typedef {import('./journal').JournalAuthor} JournalAuthor */
/** @typedef {import('./journal').CohortBootstrapSource} CohortBootstrapSource */
/** @typedef {import('../../logger').Logger} Logger */
/** @typedef {import('./types').NodeDef} NodeDef */

/**
 * @typedef {object} CanonicalBootstrapGateRequest
 * @property {RootDatabase} rootDatabase - The opened root database.
 * @property {import('../../logger').Logger} [logger] - Logger for the gate's outcome.
 * @property {NodeDef[]} nodeDefs - The running release's node definitions, which fix the
 *   current graph schema replay uses and therefore the bootstrap target's graph scheme.
 * @property {CohortBootstrapSource | undefined} source - The configured cohort bootstrap source.
 *   Absent when the deployment configures none, which is a fail-closed condition for a
 *   supported pre-Journal replica and is not a condition at all for any other replica.
 * @property {() => Promise<void>} [refuseOlderCopy] - Called before a pre-Journal database
 *   is bootstrapped; it throws when the database is an older copy of the one this
 *   installation already saved, so that nothing is authored from such a copy.
 */

const { makeJournalAuthor, isJournalError, makeJournalVersionCompatibilityError } = require("./journal");
const { mergeOfNodeDefs } = require("./graph_schema");
const { journalRecordsRetained, readPreJournalSourceState } = require("./journal_bootstrap_source");
const {
    isStartupCanonicalBootstrap,
    isUnresolvedStartupCanonicalBootstrap,
    makeCurrentInputKeysOfNode,
    resolveCanonicalBootstrapForStartup,
} = require("./journal_bootstrap_startup");
const { installCanonicalBootstrap } = require("./journal_bootstrap_install");
const { isUnfinishedUpgrade } = require("./journal_unfinished_upgrade");
const { refuseJournalOfAnotherDevice } = require("./journal_foreign_writer");
const { retainedRecords } = require("./journal_store");
const { parseGraphScheme, versionToString } = require("./database");

/**
 * @typedef {{status: "no-pre-journal-state"}} NoPreJournalState
 * @typedef {{status: "unresolved-canonical-bootstrap", detail: string}} UnresolvedCanonicalBootstrap
 * @typedef {{status: "canonical-bootstrapped", operation: "resume-canonical-creator" | "join-canonical-bootstrap", replica: ReplicaName}} BootstrappedCanonical
 * @typedef {NoPreJournalState | UnresolvedCanonicalBootstrap | BootstrappedCanonical} CanonicalBootstrapGateOutcome
 */

/**
 * Run the canonical-bootstrap part of the §8 gate for one startup.
 *
 * @param {CanonicalBootstrapGateRequest} request
 * @returns {Promise<CanonicalBootstrapGateOutcome>}
 */
async function runCanonicalBootstrapGate(request) {
    const { rootDatabase, nodeDefs, source, logger, refuseOlderCopy } = request;
    const storage = rootDatabase.getSchemaStorage();
    const storedVersion = await rootDatabase.getGlobalVersion();
    if (storedVersion === undefined) {
        return { status: "no-pre-journal-state" };
    }
    // An installation which already retains Journal records is past bootstrap, unless an
    // unfinished upgrade left them. At the running version, answer that from one bounded
    // key read before reading the pre-Journal source state, which
    // loads every materialized row. `$id-7429043816351276` permits current-graph
    // work on routine open, so this is an optimisation rather than a requirement:
    // routine open need not pay for the whole graph merely to learn that there is
    // nothing to bootstrap.
    if (await journalRecordsRetained(storage)) {
        const unfinished = source !== undefined && await isUnfinishedUpgrade({
            storedVersion: versionToString(storedVersion),
            runningVersion: versionToString(rootDatabase.getVersion()),
            records: retainedRecords(storage.journal),
            source,
        });
        if (isJournalError(unfinished)) {
            return unresolvedOutcome(unfinished.message, logger);
        }
        if (!unfinished) {
            await refuseJournalOfAnotherDevice(storage, rootDatabase.getFingerprint());
            return { status: "no-pre-journal-state" };
        }
        if (logger !== undefined) {
            logger.logInfo({ storedVersion }, "An earlier upgrade was interrupted; bootstrapping its graph again");
        }
    }
    const mergeOf = mergeOfNodeDefs(nodeDefs);
    const read = await readPreJournalSourceState(storage, mergeOf);
    if (isJournalError(read)) {
        throw read;
    }
    if (read.materializedNodes === 0 || read.legacyState === undefined) {
        return { status: "no-pre-journal-state" };
    }
    if (refuseOlderCopy !== undefined) {
        await refuseOlderCopy();
    }
    // Every bootstrap authors under a new writer identity. A pre-Journal database can be
    // bootstrapped more than once: a copy of it is put back after an upgrade, used, and
    // upgraded again. Under its old identity the second bootstrap would write different
    // records at record ids which other devices already hold from the first one.
    const localWriter = makeJournalAuthor(rootDatabase.generateFingerprint());
    if (isJournalError(localWriter)) {
        throw localWriter;
    }
    // `incremental-graph-journal-migrations.md` §1 and §3: bootstrap changes neither the
    // graph interpretation nor the version of the pre-Journal source, so its target is
    // exactly what the source persists. The ordinary migration, which runs next from that
    // stored version, is what brings the graph to the running release's schema.
    const target = {
        databaseVersion: storedVersion,
        graphSchemeString: read.legacyState.graphSchemeString,
    };
    const graphScheme = parseSourceGraphScheme(target.graphSchemeString);
    const resolution = await resolveCanonicalBootstrapForStartup({
        legacyState: read.legacyState,
        localWriter,
        target,
        source,
        currentInputKeysOfNode: makeCurrentInputKeysOfNode(graphScheme),
        mergeOf,
    });
    if (isUnresolvedStartupCanonicalBootstrap(resolution)) {
        return unresolvedOutcome(resolution.detail, logger);
    }
    if (isJournalError(resolution)) {
        throw resolution;
    }
    if (!isStartupCanonicalBootstrap(resolution)) {
        throw new Error("the canonical bootstrap gate received neither a resolution nor an outcome");
    }
    const replica = await installCanonicalBootstrap(rootDatabase, resolution, mergeOf);
    if (logger !== undefined) {
        logger.logInfo(
            { operation: resolution.operation, replica },
            "Canonical bootstrap installed through " + resolution.operation
        );
    }
    return { status: "canonical-bootstrapped", operation: resolution.operation, replica };
}

/**
 * @param {string} detail
 * @param {Logger | undefined} logger
 * @returns {UnresolvedCanonicalBootstrap}
 */
function unresolvedOutcome(detail, logger) {
    if (logger !== undefined) {
        logger.logInfo({}, "Canonical bootstrap unresolved: " + detail);
    }
    return { status: "unresolved-canonical-bootstrap", detail };
}

/**
 * The graph scheme a pre-Journal source persists.
 *
 * @param {string} graphSchemeString
 * @returns {import('./database/graph_scheme').GraphScheme}
 * @throws {JournalError} When the source persists a scheme this release cannot read, so
 *   startup fails before any candidate is staged or published.
 */
function parseSourceGraphScheme(graphSchemeString) {
    try {
        return parseGraphScheme(JSON.parse(graphSchemeString));
    } catch (error) {
        throw makeJournalVersionCompatibilityError(
            "the pre-Journal source persists a graph scheme this release cannot read (" +
                String(error) + "), so it is not a supported source",
            "a readable graph scheme",
            graphSchemeString
        );
    }
}

module.exports = {
    runCanonicalBootstrapGate,
};
