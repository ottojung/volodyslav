/**
 * IncrementalGraph module for generators.
 * Provides an abstraction over the database for managing event dependencies.
 */

const { createIncrementalGraph, isIncrementalGraph } = require('./class');
const { makeUnchanged, isUnchanged } = require('./unchanged');
const { isNotAMergeNodeError } = require('./merge');
const { isMissingDataRestartsError, isNeedsVauPlaceError } = require('./missing_data');
const { isMissingDataError } = require('./database');
const { 
    makeInvalidNodeError, 
    isInvalidNode,
    makeInvalidNodeNameError,
    isInvalidNodeName,
    makeInvalidSchemaError,
    isInvalidSchema, 
    makeSchemaPatternNotAllowedError, 
    isSchemaPatternNotAllowed,
    makeArityMismatchError,
    isArityMismatch,
    makeInvalidExpressionError,
    isInvalidExpression,
    makeSchemaCycleError,
    isSchemaCycle,
    makeSchemaOverlapError,
    isSchemaOverlap,
    makeInvalidUnchangedError,
    isInvalidUnchanged,
    makeSchemaArityConflictError,
    isSchemaArityConflict,
    makeInvalidNodeDefError,
    isInvalidNodeDef,
    makeMissingTimestampError,
    isMissingTimestamp,
} = require('./errors');
const {
    makeRootDatabase,
    getRootDatabase,
    LIVE_DATABASE_WORKING_PATH,
    CHECKPOINT_WORKING_PATH,
    refusePreJournalDatabaseBehindCheckpoint,
    isDatabaseBehindCheckpointError,
    liveDatabaseIsEmpty,
    moveDirectoryAside,
    versionToString,
} = require('./database');
const { makeMigrationStorage, isMigrationStorage } = require('./migration_storage');
const { runMigration, runMigrationUnsafe } = require('./migration_runner');
const { rebuildProjection, isProjectionRebuildError } = require('./journal_rebuild');
const { holidayActivity } = require('./lock');
const {
    makeDecisionConflictError,
    isDecisionConflict,
    makeUndecidedNodesError,
    isUndecidedNodes,
    makeSchemaCompatibilityError,
    isSchemaCompatibility,
    makeGetMissingNodeError,
    isGetMissingNode,
    makeMissingDependencyMetadataError,
    isMissingDependencyMetadata,
    makeCreateExistingNodeError,
    isCreateExistingNode,
    makeUnsupportedPersistedIdentifierError,
    isUnsupportedPersistedIdentifierError,
} = require('./migration_errors');
const { migrationCallback } = require('./migration');
const { synchronizeNoLock } = require('./database');
const { prepareIncrementalGraphStorage } = require('./prepare_graph_storage');
const { runCanonicalBootstrapGate } = require('./journal_bootstrap_gate');
const { gitInstallationRecoverySource } = require('./journal_git_recovery');
const { gitCanonicalBootstrapSource } = require('./journal_git_bootstrap');
const skryniaSync = require('./skrynia_sync');
const { holdsDroppedValue, readStoredVersion } = require('./stored_version');
const browserStorage = require('./browser_storage');
const valueCache = require('./value_cache');
const storageLimit = require('./storage_limit');
const memoryCaps = require('./memory_caps');
const journalCache = require('./journal_cache');
const {
    compareMergeStamps,
    isCohortBootstrapSource,
    isJournalVersionCompatibilityError,
    makeJournalPublicationError,
    readMergeStamp,
} = require('./journal');
const { mergeOfNodeDefs } = require('./graph_schema');
const { computedValueViolation } = require('./database');
const { makeIdentityJournalFormatCodec } = require('./migration_codec');
const {
    isSourceSnapshotIncorporated,
    resetJournalReceiverToSnapshot,
    syncJournalReceiverFromHeld,
    syncJournalReceiverToSource,
} = require('./journal_publish');
const {
    makeCanonicalMigrationChain,
    canonicalNextJournalVersion,
    resolveCanonicalMigrationChain,
} = require('./journal_migration_chain');
const {
    isContinuationSafeSnapshot,
    isInstallationRecoverySource,
    isRecoveryDefinitelyAbsent,
    isRecoveryExists,
    isRecoveryIndeterminate,
    makeContinuationSafeSnapshot,
    makeInstallationRecoverySource,
    queryInstallationRecovery,
    restoreAbsentFrom,
} = require('./journal_recovery_source');

/** @typedef {import('./types').IncrementalGraphCapabilities} IncrementalGraphCapabilities */
/** @typedef {import('./class').IncrementalGraph} IncrementalGraph */
/** @typedef {import('./unchanged').Unchanged} Unchanged */

/**
 * @template [V=import('./journal').JsonValue]
 * @typedef {import('./journal').NodeMerge<V>} NodeMerge
 */
/** @typedef {import('./journal').MergeOf} MergeOf */
/** @typedef {import('./journal').MergeStamp} MergeStamp */
/** @typedef {import('./journal').StampedChange} StampedChange */

module.exports = {
    versionToString,
    compareMergeStamps,
    computedValueViolation,
    mergeOfNodeDefs,
    readMergeStamp,
    isNotAMergeNodeError,
    isMissingDataError,
    isMissingDataRestartsError,
    isNeedsVauPlaceError,
    isCohortBootstrapSource,
    isJournalVersionCompatibilityError,
    makeJournalPublicationError,
    makeIdentityJournalFormatCodec,
    makeRootDatabase,
    getRootDatabase,
    LIVE_DATABASE_WORKING_PATH,
    CHECKPOINT_WORKING_PATH,
    refusePreJournalDatabaseBehindCheckpoint,
    isDatabaseBehindCheckpointError,
    liveDatabaseIsEmpty,
    moveDirectoryAside,
    createIncrementalGraph,
    isIncrementalGraph,
    makeUnchanged,
    isUnchanged,
    makeInvalidNodeError,
    isInvalidNode,
    makeInvalidNodeNameError,
    isInvalidNodeName,
    makeInvalidSchemaError,
    isInvalidSchema,
    makeSchemaPatternNotAllowedError,
    isSchemaPatternNotAllowed,
    makeArityMismatchError,
    isArityMismatch,
    makeInvalidExpressionError,
    isInvalidExpression,
    makeSchemaCycleError,
    isSchemaCycle,
    makeSchemaOverlapError,
    isSchemaOverlap,
    makeInvalidUnchangedError,
    isInvalidUnchanged,
    makeSchemaArityConflictError,
    isSchemaArityConflict,
    makeInvalidNodeDefError,
    isInvalidNodeDef,
    makeMissingTimestampError,
    isMissingTimestamp,
    // Migration API
    makeMigrationStorage,
    isMigrationStorage,
    runMigration,
    rebuildProjection,
    isProjectionRebuildError,
    runMigrationUnsafe,
    makeDecisionConflictError,
    isDecisionConflict,
    makeUndecidedNodesError,
    isUndecidedNodes,
    makeSchemaCompatibilityError,
    isSchemaCompatibility,
    makeGetMissingNodeError,
    isGetMissingNode,
    makeMissingDependencyMetadataError,
    isMissingDependencyMetadata,
    makeCreateExistingNodeError,
    isCreateExistingNode,
    makeUnsupportedPersistedIdentifierError,
    isUnsupportedPersistedIdentifierError,
    holidayActivity,
    migrationCallback,
    synchronizeNoLock,
    prepareIncrementalGraphStorage,
    resetJournalReceiverToSnapshot,
    syncJournalReceiverFromHeld,
    syncJournalReceiverToSource,
    isSourceSnapshotIncorporated,
    runCanonicalBootstrapGate,
    gitInstallationRecoverySource,
    gitCanonicalBootstrapSource,
    skryniaSync,
    browserStorage,
    valueCache,
    storageLimit,
    memoryCaps,
    journalCache,
    makeCanonicalMigrationChain,
    canonicalNextJournalVersion,
    resolveCanonicalMigrationChain,
    isContinuationSafeSnapshot,
    isInstallationRecoverySource,
    isRecoveryDefinitelyAbsent,
    isRecoveryExists,
    isRecoveryIndeterminate,
    makeContinuationSafeSnapshot,
    makeInstallationRecoverySource,
    queryInstallationRecovery,
    holdsDroppedValue,
    readStoredVersion,
    restoreAbsentFrom,
};
