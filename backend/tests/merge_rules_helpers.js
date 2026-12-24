/**
 * The default graph's merge rules for tests, and the Journal entry points with
 * those rules supplied.
 *
 * Every Journal operation which folds merge records is handed the running
 * release's merge rules (`MergeOf`). A test which exercises one of them against
 * records of the default graph's merge nodes (`all_events`, `deleted_entries`)
 * imports it from here instead, so the call reads as it would without the rules;
 * a test that passes its own `mergeOf` keeps it.
 */

const { allEvents, deletedEntries } = require("../src/generators/individual");
const journal = require("../src/generators/incremental_graph/journal");
const retained = require("../src/generators/incremental_graph/journal_retained");
const journalStore = require("../src/generators/incremental_graph/journal_store");
const journalPublish = require("../src/generators/incremental_graph/journal_publish");
const rebuild = require("../src/generators/incremental_graph/journal_rebuild");
const recovery = require("../src/generators/incremental_graph/journal_recovery_source");
const gitRecovery = require("../src/generators/incremental_graph/journal_git_recovery");
const verification = require("../src/generators/incremental_graph/migration_verification");
const bootstrapStartup = require("../src/generators/incremental_graph/journal_bootstrap_startup");
const bootstrapSource = require("../src/generators/incremental_graph/journal_bootstrap_source");
const bootstrapInstall = require("../src/generators/incremental_graph/journal_bootstrap_install");
const migration = require("../src/generators/incremental_graph/migration");
const graphState = require("../src/generators/incremental_graph/graph_state");

/**
 * The default graph's merge rules, by the head of a node key.
 * @param {{head: unknown}} nodeKey
 */
function defaultMergeOf(nodeKey) {
    const head = String(nodeKey.head);
    if (head === "all_events") return allEvents.merge;
    if (head === "deleted_entries") return deletedEntries.merge;
    return undefined;
}

/** @param {object} options */
const withRules = (options) => ({ mergeOf: defaultMergeOf, ...options });

module.exports = {
    defaultMergeOf,
    projectRetainedJournal: (options) => journal.projectRetainedJournal(withRules(options)),
    stageCanonicalBootstrap: (request) => journal.stageCanonicalBootstrap(withRules(request)),
    joinCanonicalBootstrap: (request) => journal.joinCanonicalBootstrap(withRules(request)),
    resumeCanonicalBootstrapCreator: (request) => journal.resumeCanonicalBootstrapCreator(withRules(request)),
    buildRetainedReplayState: (request) => retained.buildRetainedReplayState(withRules(request)),
    buildRetainedReplayStateFromRecords: (request) => retained.buildRetainedReplayStateFromRecords(withRules(request)),
    deserializeRetainedReplayState: (text, request) => retained.deserializeRetainedReplayState(text, withRules(request)),
    makeEmptyRetainedReplayState: (localWriter, inputs, mergeOf = defaultMergeOf) =>
        retained.makeEmptyRetainedReplayState(localWriter, inputs, mergeOf),
    readRetainedReplayState: (database, request) => journalStore.readRetainedReplayState(database, withRules(request)),
    maintainedRetainedState: (database, fingerprint, inputs, records, cached) =>
        journalStore.maintainedRetainedState(database, fingerprint, inputs, defaultMergeOf, records, cached),
    syncJournalReceiverToSource: (request) => journalPublish.syncJournalReceiverToSource(withRules(request)),
    syncJournalReceiverFromHeld: (request) => journalPublish.syncJournalReceiverFromHeld(withRules(request)),
    resetJournalReceiverToSnapshot: (request) => journalPublish.resetJournalReceiverToSnapshot(withRules(request)),
    rebuildProjection: (capabilities) => rebuild.rebuildProjection(capabilities, defaultMergeOf),
    restoreAbsentFrom: (capabilities, snapshot) => recovery.restoreAbsentFrom(capabilities, snapshot, defaultMergeOf),
    gitInstallationRecoverySource: (capabilities) => gitRecovery.gitInstallationRecoverySource(capabilities, defaultMergeOf),
    snapshotFromRenderedReplica: (capabilities, replicaPath) =>
        gitRecovery.snapshotFromRenderedReplica(capabilities, replicaPath, defaultMergeOf),
    verifyTargetReplica: (storage, lookup, scheme, writer, replica) =>
        verification.verifyTargetReplica(storage, lookup, scheme, writer, replica, defaultMergeOf),
    resolveCanonicalBootstrapForStartup: (request) =>
        bootstrapStartup.resolveCanonicalBootstrapForStartup(withRules(request)),
    withReorderedReadersStale: (nodes) => bootstrapSource.withReorderedReadersStale(nodes, defaultMergeOf),
    installCanonicalBootstrap: (rootDatabase, resolution) =>
        bootstrapInstall.installCanonicalBootstrap(rootDatabase, resolution, defaultMergeOf),
    migrationCallback: (capabilities) => migration.migrationCallback(capabilities, defaultMergeOf),
    makeGraphStorage: (rootDatabase, sleeper, datetime, inputs) =>
        graphState.makeGraphStorage(rootDatabase, sleeper, datetime, inputs, defaultMergeOf),
};
