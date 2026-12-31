/**
 * Database module for generators.
 * Provides a LevelDB key-value store for storing generated values and event log mirrors.
 */

const { computedValueViolation, isComputedValue, isInvalidComputedValueError, requireComputedValue } = require('./computed_value');

const {
    COMPUTED_VALUE_TYPE_TAGS,
    schemaPatternToString,
    stringToSchemaPattern,
    stringToNodeKeyString,
    stringToNodeIdentifier,
    unsafeStringToNodeIdentifier,
    stringToJournalKey,
    journalKeyToString,
    isJournalKey,
    isJournalText,
    stringToJournalText,
    journalTextToString,
    nodeNameToString,
    stringToNodeName,
    nodeKeyStringToString,
    versionToString,
    stringToVersion,
} = require('./types');
const { makeRootDatabase, isRootDatabase, isInvalidReplicaPointerError, isSwitchReplicaError, isSchemaBatchVersionError, isMalformedIdentifierLookupError, MissingIdentifierLookupError, isMissingIdentifierLookupError, LAST_NODE_INDEX_KEY, RAW_BATCH_CHUNK_SIZE, RAW_BATCH_TEXT_LENGTH } = require('./root_database');
const { makeTypedDatabase, isTypedDatabase } = require('./typed_database');
const { isMissingDataError, isValueStub, makeMissingDataError } = require('./value_blobs');
const { currentValueItemFetcher, withValueItemFetcher } = require('./value_item_fetcher');
const { storedValueHash, valuesRowOfKey } = require('./value_blob_rows');
const accessTimes = require('./access_times');
const { storedWriteCount } = require('./stored_bytes_hook');
const { isInvalidFingerprintError, isValidFingerprint, requireValidFingerprint } = require('./fingerprint');
const {
    checkpointDatabase,
    checkpointMigration,
    CHECKPOINT_WORKING_PATH,
    DATABASE_SUBPATH,
    LIVE_DATABASE_WORKING_PATH,
} = require('./gitstore');
const { liveDatabaseIsEmpty } = require('./empty_live_database');
const { isAnotherHostsDatabase, moveDirectoryAside, moveLocalRepositoryAside, withOwnLatestCheckpoint } = require('./own_checkpoint');
const { isDatabaseBehindCheckpointError, refusePreJournalDatabaseBehindCheckpoint } = require('./behind_checkpoint');
const {
    synchronizeNoLock,
    JournalDatabaseNotStartedError,
    isJournalDatabaseNotStartedError,
    SyncMergeAggregateError,
    isSyncMergeAggregateError,
} = require('./synchronize');
const { renderToFilesystem, scanFromFilesystem, keyToRelativePath, relativePathToKey } = require('./render');
const {
    serializeNodeKey,
    deserializeNodeKey,
    createNodeKeyFromPattern,
    compareConstValue,
    compareNodeKey,
    compareNodeKeyStringByNodeKey,
} = require('./node_key');
const {
    compareNodeIdentifier,
    databaseKeyToNodeIdentifier,
    makeNodeIdentifier,
    nodeIdentifierToDatabaseKey,
    nodeIdentifierFromString,
    nodeIdentifierToString,
} = require('./node_identifier');
const {
    IDENTIFIERS_KEY,
    allocateNodeIdentifier,
    cloneIdentifierLookup,
    mergeIdentifierLookups,
    deleteIdentifierMappingForNodeKey,
    IdentifierLookupError,
    isIdentifierLookupError,
    makeEmptyIdentifierLookup,
    makeIdentifierLookup,
    makeTransactionIdentifierLookup,
    nodeIdToKeyFromLookup,
    nodeKeyToIdFromLookup,
    requireNodeIdentifierForKey,
    requireNodeKeyForIdentifier,
    serializeIdentifierLookup,
    setIdentifierMapping,
    txAllocateNodeIdentifier,
    requireTxNodeKey,
    txNodeIdToKey,
    txNodeKeyToId,
    serializeTransactionLookup,
    commitTransactionLookup,
} = require('./identifier_lookup');

/** @typedef {import('./types').DatabaseCapabilities} DatabaseCapabilities */
/** @typedef {import('./unification').ReadableSchemaStorage} ReadableSchemaStorage */

const {
    isDatabaseInitializationError,
    getRootDatabase,
} = require('./get_root_database');

const {
    unifyStores,
    makeDbToDbAdapter,
    makeRenderedSource,
    makeInMemorySchemaStorage,
} = require('./unification');

const {
    normalizeInputEdges,
    arraysOfNodeIdentifiersEqual,
} = require('./input_edges');
const {
    GRAPH_SCHEME_KEY,
    GraphSchemeError,
    MissingGraphSchemeError,
    isGraphSchemeError,
    isMissingGraphSchemeError,
    buildGraphSchemeFromNodeDefs,
    buildGraphSchemeStringFromNodeDefs,
    serializeGraphScheme,
    parseGraphScheme,
    deriveInputPositions,
    deriveCurrentInputKeys,
    deriveInputEdges,
    semanticInputKeys,
    assertExactStoredGraphSchemeMatches,
    initializeReplicaGlobals,
} = require('./graph_scheme');

const {
    assertValidFinalMergeState,
    assertValidReplicaMaterializationState,
    ReplicaStateInvariantError,
    FinalMergeStateError,
    isFinalMergeStateError,
    isReplicaStateInvariantError,
} = require('./sync_merge_validation');

const {
    parseIdentifierLookup,
} = require('./sync_merge_identifier_lookup');

const {
    topologicalSortFromMap,
} = require('./topo_sort');

module.exports = {
    getRootDatabase,
    makeRootDatabase,
        isRootDatabase,
    isDatabaseInitializationError,
    isInvalidReplicaPointerError,
    isSwitchReplicaError,
    isSchemaBatchVersionError,
    isMalformedIdentifierLookupError,
    MissingIdentifierLookupError,
    isMissingIdentifierLookupError,
    isInvalidFingerprintError,
    isValidFingerprint,
    requireValidFingerprint,
    COMPUTED_VALUE_TYPE_TAGS,
    computedValueViolation,
    isComputedValue,
    isInvalidComputedValueError,
    requireComputedValue,
    LAST_NODE_INDEX_KEY,
    RAW_BATCH_CHUNK_SIZE,
    RAW_BATCH_TEXT_LENGTH,
    makeTypedDatabase,
    isTypedDatabase,
    isMissingDataError,
    isValueStub,
    makeMissingDataError,
    currentValueItemFetcher,
    withValueItemFetcher,
    storedValueHash,
    valuesRowOfKey,
    accessTimes,
    storedWriteCount,
    checkpointDatabase,
    checkpointMigration,
    isAnotherHostsDatabase,
    liveDatabaseIsEmpty,
    moveDirectoryAside,
    moveLocalRepositoryAside,
    withOwnLatestCheckpoint,
    isDatabaseBehindCheckpointError,
    refusePreJournalDatabaseBehindCheckpoint,
    CHECKPOINT_WORKING_PATH,
    DATABASE_SUBPATH,
    LIVE_DATABASE_WORKING_PATH,
    stringToNodeKeyString,
    stringToNodeIdentifier,
    unsafeStringToNodeIdentifier,
    stringToJournalKey,
    journalKeyToString,
    isJournalKey,
    isJournalText,
    stringToJournalText,
    journalTextToString,
    nodeNameToString,
    stringToNodeName,
    nodeKeyStringToString,
    schemaPatternToString,
    stringToSchemaPattern,
    versionToString,
    stringToVersion,
    synchronizeNoLock,
    JournalDatabaseNotStartedError,
    isJournalDatabaseNotStartedError,
    SyncMergeAggregateError,
    isSyncMergeAggregateError,
    renderToFilesystem,
    scanFromFilesystem,
    keyToRelativePath,
    relativePathToKey,
    serializeNodeKey,
    deserializeNodeKey,
    createNodeKeyFromPattern,
    compareConstValue,
    compareNodeKey,
    compareNodeKeyStringByNodeKey,
    compareNodeIdentifier,
    databaseKeyToNodeIdentifier,
    makeNodeIdentifier,
    nodeIdentifierToDatabaseKey,
    nodeIdentifierFromString,
    nodeIdentifierToString,
    IDENTIFIERS_KEY,
    allocateNodeIdentifier,
    cloneIdentifierLookup,
    mergeIdentifierLookups,
    deleteIdentifierMappingForNodeKey,
    IdentifierLookupError,
    isIdentifierLookupError,
    makeEmptyIdentifierLookup,
    makeIdentifierLookup,
    makeTransactionIdentifierLookup,
    nodeIdToKeyFromLookup,
    nodeKeyToIdFromLookup,
    requireNodeIdentifierForKey,
    requireNodeKeyForIdentifier,
    serializeIdentifierLookup,
    setIdentifierMapping,
    txAllocateNodeIdentifier,
    requireTxNodeKey,
    txNodeIdToKey,
    txNodeKeyToId,
    serializeTransactionLookup,
    commitTransactionLookup,
    unifyStores,
    makeDbToDbAdapter,
    makeRenderedSource,
    makeInMemorySchemaStorage,
    GRAPH_SCHEME_KEY,
    GraphSchemeError,
    MissingGraphSchemeError,
    isGraphSchemeError,
    isMissingGraphSchemeError,
    buildGraphSchemeFromNodeDefs,
    buildGraphSchemeStringFromNodeDefs,
    serializeGraphScheme,
    parseGraphScheme,
    deriveInputPositions,
    deriveCurrentInputKeys,
    deriveInputEdges,
    semanticInputKeys,
    normalizeInputEdges,
    arraysOfNodeIdentifiersEqual,
    assertExactStoredGraphSchemeMatches,
    initializeReplicaGlobals,
    assertValidFinalMergeState,
    assertValidReplicaMaterializationState,
    ReplicaStateInvariantError,
    FinalMergeStateError,
    isFinalMergeStateError,
    isReplicaStateInvariantError,
    parseIdentifierLookup,
    topologicalSortFromMap,
};
