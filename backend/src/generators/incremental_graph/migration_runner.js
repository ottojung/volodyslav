/**
 * Migration runner for incremental-graph database version upgrades.
 *
 * Provides runMigration() which:
 * 1. Reads x/global/version to decide whether migration is needed.
 * 2. Runs the migration callback against the current (x) replica.
 * 3. Gently unifies the desired new state into the inactive (y) replica,
 *    including the new version in y/global/version via the lazy source.
 * 4. Atomically switches the replica pointer from x to y.
 */

const { compileValidatedGraphSchema, mergeOfHeadIndex } = require("./graph_schema");
const {
    IDENTIFIERS_KEY,
    LAST_NODE_INDEX_KEY,
    MissingIdentifierLookupError,
    parseIdentifierLookup,
    assertValidReplicaMaterializationState,
    parseGraphScheme,
    GRAPH_SCHEME_KEY,
    GraphSchemeError,
    MissingGraphSchemeError,
} = require("./database");
const { holidayActivity } = require("./lock");
const { makeMigrationStorage } = require("./migration_storage");
const {
    isJournalFormatCodec,
    makeIdentityJournalFormatCodec,
} = require("./migration_codec");
const { makeHistoryRewriter } = require("./journal_rewrite");
const { makeTargetKeyView } = require("./migration_target_keys");
const { buildDecisionsMap, buildTargetValidity, loadMaterializedNodes } = require("./migration_validity");
const { tryUnsupportedPersistedIdentifier } = require("./migration_source_domain");
const { buildMigrationM1Intents } = require("./migration_m1");
const { buildProducedOccurrences } = require("./migration_occurrences");
const { buildMigrationJournal } = require("./migration_journal");
const { verifyTargetReplica } = require("./migration_verification");
const { makeLazyMigrationSource } = require("./migration_source");
const { canonicalJournalTimestamp, makeJournalAuthor, makeJournalVersionCompatibilityError } = require("./journal");
const { readMergeTargets } = require("./migration_merge");
const { readCurrentOccurrence } = require("./journal_store");
const { checkpointMigrationWhereKept, clearReplicaLeftByCutOver, cutOverMigration } = require("./migration_checkpoint");
const { unifyStores, makeDbToDbAdapter, deserializeNodeKey } = require("./database");
const { fromISOString } = require("../../datetime");
const {
    makeCanonicalMigrationChain,
    resolveCanonicalMigrationChain,
} = require("./journal_migration_chain");

/** @typedef {import('./database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('./database/root_database').SchemaStorage} SchemaStorage */
/** @typedef {import('./database/types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('./database/types').NodeKeyString} NodeKeyString */
/** @typedef {import('./database/types').ComputedValue} ComputedValue */
/** @typedef {import('./database/types').Freshness} Freshness */
/** @typedef {import('./database/types').TimestampRecord} TimestampRecord */
/** @typedef {import('./database').ReadableSchemaStorage} ReadableSchemaStorage */
/** @typedef {import('./types').NodeDef} NodeDef */
/** @typedef {import('./types').NodeName} NodeName */
/** @typedef {import('./types').CompiledNode} CompiledNode */
/** @typedef {import('./migration_storage').MigrationStorage} MigrationStorage */
/** @typedef {import('./migration_storage').ReadableMigrationStorage} ReadableMigrationStorage */
/** @typedef {import('./migration_storage').Decision} Decision */
/** @typedef {import('./migration_codec').JournalFormatCodec} JournalFormatCodec */
/** @typedef {import('./journal_migration_chain').CanonicalMigrationEdge} CanonicalMigrationEdge */
/** @typedef {import('./journal_migration_chain').CanonicalMigrationChain} CanonicalMigrationChain */

/**
 * @typedef {import("../../logger").Logger} Logger
 * @typedef {import("../../level_database").LevelDatabase} LevelDatabase
 * @typedef {import("../../environment").Environment} Environment
 * @typedef {import("../../filesystem/reader").FileReader} FileReader
 * @typedef {import("../../filesystem/checker").FileChecker} FileChecker
 * @typedef {import("../../filesystem/mover").FileMover} FileMover
 * @typedef {import("../../filesystem/creator").FileCreator} FileCreator
 * @typedef {import("../../filesystem/deleter").FileDeleter} FileDeleter
 * @typedef {import("../../filesystem/dirscanner").DirScanner} DirScanner
 * @typedef {import("../../filesystem/writer").FileWriter} FileWriter
 * @typedef {import("../../filesystem/copier").FileCopier} FileCopier
 * @typedef {import("../../filesystem/appender").FileAppender} FileAppender
 * @typedef {import("../../subprocess/command").Command} Command
 * @typedef {import("../../sleeper").SleepCapability} SleepCapability
 * @typedef {import("../../datetime").Datetime} Datetime
 * @typedef {import("../../ai/calories").AICalories} AICalories
 * @typedef {import('../../generators/interface').Interface} Interface
 */

/**
 * @typedef {object} Capabilities
 * @property {Logger} logger - Logger for informational messages during migration.
 * @property {SleepCapability} sleeper - Sleeper capability for mutex operations.
 * @property {FileChecker} checker - A file checker instance
 * @property {FileMover} mover - A file mover instance
 * @property {FileCreator} creator - A file creator instance
 * @property {FileDeleter} deleter - A file deleter instance
 * @property {DirScanner} scanner - A directory scanner instance
 * @property {Command} git - A command instance for Git operations.
 * @property {FileReader} reader - A file reader instance
 * @property {FileWriter} writer - A file writer instance
 * @property {LevelDatabase} levelDatabase - A level database instance
 * @property {Environment} environment - An environment instance
 * @property {Datetime} datetime - Datetime utilities.
 * @property {Interface} interface - An interface instance with an update() method.
 * @property {import('../../random/seed').NonDeterministicSeed} seed - Random seed capability.
}

/**
 * Run a database migration.
 *
 * The callback receives a MigrationStorage instance and must assign exactly one
 * decision (keep / replace / invalidate / delete) to every node materialized in
 * the previous application version.  Propagation rules and completeness are
 * enforced automatically; any violation throws before the new version is written.
 *
 * `codec` is the migration definition's directed source->target
 * `JournalFormatCodec`, which `incremental-graph-journal-migrations.md` §9a makes the
 * one representation-rewrite mechanism of the transition. It rewrites the retained
 * history the target carries while the callback decides the semantic target graph.
 * §9a defaults an omitted transform to the identity transform, and the identity codec
 * is the declaration of a transition whose retained history already is target-format.
 *
 * Uses a replica-pointer-swap strategy: writes the desired state to an
 * in-memory store, gently unifies it into the inactive replica (writing only
 * changed keys, deleting stale ones), then atomically switches the pointer.
 * A failed migration leaves the active replica unchanged.
 *
 * `chain` is the canonical Journal migration chain of
 * `incremental-graph-journal-migrations.md` §9b. When it is omitted, the
 * migration follows the default one-edge chain from the stored version to the
 * running version using `callback` and `codec`. When it is supplied, the
 * stored version must have a complete canonical chain to the running version
 * and each edge carries its own codec and callback; a stored version with no
 * complete canonical chain fails `JournalVersionCompatibilityError`.
 *
 * @param {Capabilities} capabilities - Capabilities needed to run the migration
 * @param {RootDatabase} rootDatabase - Opened root database
 * @param {Array<NodeDef>} nodeDefs - New-version schema node definitions
 * @param {(storage: MigrationStorage) => Promise<void>} callback
 * @param {JournalFormatCodec} [codec] - The transition's source->target Journal format
 *   codec, which defaults to the identity codec.
 * @param {CanonicalMigrationChain} [chain] - The canonical migration chain to follow.
 * @returns {Promise<RootDatabase>}
 */
async function runMigration(capabilities, rootDatabase, nodeDefs, callback, codec, chain) {
    return await holidayActivity(capabilities.sleeper, async () => {
        return await runMigrationUnsafe(capabilities, rootDatabase, nodeDefs, callback, codec, chain);
    });
}

/**
 * @typedef {import('./types').Version} Version
 */

/**
 * The predicate which tells a migration whether converted history names a value
 * occurrence of a node key.
 *
 * M1's occurrence-preserving rule — a `keep` or an `invalidate` authors no
 * `ValueEvent`, because the transported occurrence keeps the `ValueId` converted
 * history already gave it — holds exactly when the source replica's retained Journal
 * names that occurrence. A source replica whose retained history predates the Journal
 * names none, and every occurrence-preserving decision against it transports a value
 * no record describes.
 *
 * The predicate reads the source replica's own occurrence index, which is the same
 * read the ordinary publication path makes when a certificate names an input
 * occurrence, so the migration decides M1 on the same fact a later pull would.
 *
 * @param {SchemaStorage} prevStorage - The still-active source replica.
 * @returns {(nodeKeyString: NodeKeyString) => Promise<boolean>}
 */
function makeOccurrenceNamer(prevStorage) {
    return async (nodeKeyString) => {
        const occurrence = await readCurrentOccurrence(
            prevStorage.journal,
            deserializeNodeKey(nodeKeyString)
        );
        if (occurrence instanceof Error) {
            throw occurrence;
        }
        return occurrence !== undefined;
    };
}

/**
 * The unlocked version of runMigration. Should not be called directly.
 *
 * Resolves the canonical Journal migration chain from the stored version to the
 * running version and executes each canonical edge stepwise
 * (`incremental-graph-journal-migrations.md` §9b). When no `chain` is supplied,
 * the default one-edge chain from the stored version to the running version is
 * followed using `callback` and `codec`. When a `chain` is supplied, the stored
 * version must have a complete canonical chain to the running version; a stored
 * version with no complete canonical chain fails `JournalVersionCompatibilityError`.
 *
 * @param {Capabilities} capabilities - Capabilities needed to run the migration
 * @param {RootDatabase} rootDatabase - Opened root database
 * @param {Array<NodeDef>} nodeDefs - New-version schema node definitions
 * @param {(storage: MigrationStorage) => Promise<void>} callback
 * @param {JournalFormatCodec} [codec] - The transition's source->target Journal format
 *   codec, which defaults to the identity codec.
 * @param {CanonicalMigrationChain} [chain] - The canonical migration chain to follow.
 * @returns {Promise<RootDatabase>}
 */
async function runMigrationUnsafe(capabilities, rootDatabase, nodeDefs, callback, codec, chain)
{
    const currentVersion = rootDatabase.getVersion();
    const activeReplica = rootDatabase.currentReplicaName();
    const inactiveReplica = rootDatabase.otherReplicaName();
    const defaultCodec = codec ?? makeIdentityJournalFormatCodec();
    if (isJournalFormatCodec(defaultCodec) !== true) {
        throw new Error(
            "runMigration: the journal format codec must be built by makeJournalFormatCodec"
        );
    }

    capabilities.logger.logDebug(
        {
            currentVersion,
            activeReplica,
            inactiveReplica,
            nodeDefinitionCount: nodeDefs.length,
        },
        'Migration check: evaluating whether migration is required'
    );

    /** @type {Version | undefined} */
    const prevVersion = await rootDatabase.getGlobalVersion();
    if (prevVersion === undefined) {
        capabilities.logger.logDebug(
            { currentVersion, activeReplica },
            'Migration not required: no stored version found in active replica; database initialization is handled by prepareIncrementalGraphStorage'
        );
        // No previous version recorded; database is uninitialized.
        // Fresh database initialization is owned by prepareIncrementalGraphStorage,
        // which writes global/version and global/graph_scheme together.
        return rootDatabase;
    }

    if (prevVersion === currentVersion) {
        capabilities.logger.logDebug(
            { prevVersion, currentVersion, activeReplica },
            'Migration not required: stored version already matches current application version'
        );
        // Already on the current version. A browser cutover that stopped before it
        // cleared the replica it left is finished here (`migration_checkpoint.js`).
        if (await clearReplicaLeftByCutOver(capabilities, rootDatabase)) {
            capabilities.logger.logInfo(
                { activeReplica, clearedReplica: inactiveReplica },
                'Cleared the replica an interrupted migration cutover left behind'
            );
        }
        return rootDatabase;
    }

    // §9b: resolve the canonical chain from the stored version to the running
    // version. Without a supplied chain the default one-edge chain runs the
    // caller's callback and codec directly to the running version; with a
    // supplied chain each edge carries its own frozen migration definition and
    // the stored version must have a complete canonical chain to the running
    // version.
    const canonicalChain = chain ?? makeCanonicalMigrationChain([{
        sourceVersion: prevVersion,
        targetVersion: currentVersion,
        codec: defaultCodec,
        callback,
    }]);
    if (canonicalChain instanceof Error) {
        throw canonicalChain;
    }
    const resolved = resolveCanonicalMigrationChain(canonicalChain, prevVersion, currentVersion);
    if (resolved instanceof Error) {
        throw resolved;
    }

    capabilities.logger.logDebug(
        { prevVersion, currentVersion, edgeCount: resolved.edges.length, fromReplica: activeReplica, toReplica: inactiveReplica },
        'Migration required: stored version differs from current version; preparing replica cutover migration'
    );

    capabilities.logger.logInfo({
        prevVersion, currentVersion
    }, `Starting migration from ${String(prevVersion)} to ${String(currentVersion)}`);

    await checkpointMigrationWhereKept(
        capabilities,
        rootDatabase,
        `pre-migration: ${String(prevVersion)} → ${String(currentVersion)}`,
        `post-migration: ${String(currentVersion)}`,
        async () => {
            for (const edge of resolved.edges) {
                await runMigrationEdgeUnsafe(capabilities, rootDatabase, nodeDefs, edge);
            }
        }
    );

    capabilities.logger.logInfo({
        prevVersion, currentVersion
    }, `Migration from ${String(prevVersion)} to ${String(currentVersion)} completed successfully.`);
    return rootDatabase;
}

/**
 * Execute one canonical chain step: a complete Journal-aware migration from the
 * edge's source version to the edge's target version, with a version cut to
 * that intermediate version.
 *
 * §9b makes each chain step a complete migration: whole-history codec rewrite,
 * semantic repair, replay validation, and a version cut to the intermediate
 * version. Migration-authored records from this step are retained in the
 * replica the cut selects and are themselves rewritten by later canonical
 * steps.
 *
 * The cutover alternates the active replica: after this step the active
 * replica is the edge's target, so the next edge reads it as its source.
 *
 * @param {Capabilities} capabilities - Capabilities needed to run the migration
 * @param {RootDatabase} rootDatabase - Opened root database
 * @param {Array<NodeDef>} nodeDefs - New-version schema node definitions
 * @param {CanonicalMigrationEdge} edge - The canonical edge to execute.
 * @returns {Promise<void>}
 */
async function runMigrationEdgeUnsafe(capabilities, rootDatabase, nodeDefs, edge)
{
    const { sourceVersion, targetVersion, codec, callback } = edge;
    if (isJournalFormatCodec(codec) !== true) {
        throw new Error(
            "runMigration: the journal format codec must be built by makeJournalFormatCodec"
        );
    }

    const fromReplica = rootDatabase.currentReplicaName();
    const toReplica = rootDatabase.otherReplicaName();

    // The chain resolution guarantees the active replica's stored version is
    // this edge's source, and each prior edge's cut selected its target as the
    // new active replica. Verify that boundary before reading the source: a
    // stored version that disagrees with the canonical edge is unsupported
    // state, not a migration this edge may silently run from.
    const activeVersion = await rootDatabase.getGlobalVersion();
    if (activeVersion !== sourceVersion) {
        throw makeJournalVersionCompatibilityError(
            `canonical migration edge ${String(sourceVersion)} → ${String(targetVersion)} cannot run from a replica storing version ${String(activeVersion)}`,
            `stored version ${String(sourceVersion)}`,
            `stored version ${String(activeVersion)}`
        );
    }

    const prevStorage = rootDatabase.schemaStorageForReplica(fromReplica);

    // Compile and validate the new schema through the shared helper.
    const validated = compileValidatedGraphSchema(nodeDefs);
    const { headIndex: newHeadIndex, graphScheme: newGraphScheme, graphSchemeString } = validated;

    const storedOldScheme = await prevStorage.global.get(GRAPH_SCHEME_KEY);
    if (storedOldScheme === undefined) {
        throw new MissingGraphSchemeError(
            `migration source replica (${fromReplica})`
        );
    }
    if (typeof storedOldScheme !== "string") {
        throw new GraphSchemeError(
            `Invalid graph_scheme in migration source replica (${fromReplica}): expected string`
        );
    }
    const oldGraphScheme = parseGraphScheme(storedOldScheme);

    // Strict source lookup loading: initialized replicas must have
    // a valid identifiers_keys_map. An undefined or malformed lookup
    // is rejected immediately.
    const rawOldIdentifiers = await prevStorage.global.get(IDENTIFIERS_KEY);
    if (rawOldIdentifiers === undefined) {
        throw new MissingIdentifierLookupError(
            `migration source replica (${fromReplica})`
        );
    }
    const oldLookup = parseIdentifierLookup(
        rawOldIdentifiers,
        `migration source replica (${fromReplica})`
    );

    // Every identifier of this replica is transported into the target
    // unchanged, so a source persisting one outside the supported
    // NodeIdentifier domain is not a supported migration source. It is
    // rejected here, before the callback runs and before the target
    // replica is written, rather than leaving a target behind which
    // materializes nodes no Journal record can name.
    const unsupportedIdentifier = tryUnsupportedPersistedIdentifier(
        oldLookup,
        `migration source replica (${fromReplica})`
    );
    if (unsupportedIdentifier !== undefined) {
        throw unsupportedIdentifier;
    }

    await assertValidReplicaMaterializationState(
        prevStorage,
        oldLookup,
        `migration source replica (${fromReplica})`
    );

    // §9a's rewrite and §11's callback key space both address the source
    // materialization in target NodeKey representation, so the transition's
    // codec builds the one rewriter which serves both halves: the retained
    // history the target carries, and the target-key view the callback reasons
    // in. A rewrite which is not total over this replica's materialized set
    // fails here, before the callback runs and before the target is written.
    const rewriter = makeHistoryRewriter(codec);
    const targetKeyView = makeTargetKeyView(oldLookup, rewriter);
    if (targetKeyView instanceof Error) {
        throw targetKeyView;
    }

    // Load previous-version materialized nodes.
    const materializedNodes = loadMaterializedNodes(oldLookup);

    // Validate source last_node_index: every initialized replica
    // must have a valid durable last_node_index.
    const rawSourceLastNodeIndex = await prevStorage.global.get(LAST_NODE_INDEX_KEY);
    if (typeof rawSourceLastNodeIndex !== 'number'
        || !Number.isInteger(rawSourceLastNodeIndex)
        || rawSourceLastNodeIndex < 0) {
        throw new MissingIdentifierLookupError(
            `migration source replica (${fromReplica}) has a version but missing or invalid last_node_index`
        );
    }
    const sourceLastNodeIndex = rawSourceLastNodeIndex;

    // Create the MigrationStorage for the user callback.
    const migrationStorage = makeMigrationStorage(
        prevStorage,
        newHeadIndex,
        materializedNodes,
        rootDatabase.getFingerprint(),
        sourceLastNodeIndex,
        oldGraphScheme,
        newGraphScheme,
        oldLookup,
        targetKeyView
    );

    // Execute the edge's migration callback.
    await callback(migrationStorage);

    // Finalize: propagate deletes, check fan-in, check completeness.
    const decisions = await migrationStorage.finalize();

    const toStorage = rootDatabase.schemaStorageForReplica(toReplica);

    // The target replica materializes the transported target keys, so its
    // identifier lookup is the source materialization under the target
    // representation rather than the source spelling of it.
    const finalLookup = parseIdentifierLookup(
        buildDecisionsMap(targetKeyView, decisions),
        'migration target replica'
    );

    // §11a.4 fixes the target's validity edges and its freshness flags
    // together in dependency-topological order: a decision's freshness names
    // the freshness of the inputs it selected, so those inputs are settled
    // before it, and a `create`'s up-to-date assertion reads their flags.
    const { desiredValid, targetFreshness } = await buildTargetValidity(
        prevStorage,
        decisions,
        oldGraphScheme,
        newGraphScheme,
        oldLookup,
        finalLookup
    );

    // Create a lazy source that computes desired values on demand.
    // Combined with makeDbToDbAdapter + unifyStores this keeps peak
    // memory at O(|max value| + |keys|), matching the sync path.
    // The migration publication instant, which §11a.3 makes the `modifiedAt` of
    // every genuinely produced occurrence and the seed of every M1 authority.
    const publicationInstant = canonicalJournalTimestamp(capabilities.datetime.now().toMillis());
    const producedOccurrences = await buildProducedOccurrences(
        decisions,
        prevStorage,
        oldLookup,
        targetKeyView,
        publicationInstant,
        makeOccurrenceNamer(prevStorage),
        rewriter
    );

    const lazySource = makeLazyMigrationSource(
        prevStorage,
        oldLookup,
        decisions,
        desiredValid,
        targetFreshness,
        targetVersion,
        migrationStorage.getMaxAllocatedIndex(),
        sourceLastNodeIndex,
        rootDatabase.getFingerprint(),
        graphSchemeString,
        producedOccurrences,
        finalLookup,
        rewriter,
        mergeOfHeadIndex(newHeadIndex)
    );

    // Gently unify the desired state into the target replica.
    // Only changed keys are written; stale keys are deleted first.
    // The new version is included in the lazy source's global sublevel,
    // so it is written atomically with the data — no separate version write.
    await unifyStores(makeDbToDbAdapter(lazySource, toStorage));

    // Build the target's Journal before the cutover. The graph state just
    // unified is a projection of this history, so a target which received
    // values without the history explaining them has nodes with no value
    // occurrence to validate against and the first ordinary publication after
    // the cutover fails.
    const migrationIntents = buildMigrationM1Intents(
        decisions,
        targetKeyView,
        producedOccurrences,
        /**
         * @param {NodeKeyString} nodeKeyString
         * @returns {import('./database/node_key').NodeKey}
         */
        (nodeKeyString) => deserializeNodeKey(nodeKeyString)
    );
    const committedAllocatorWatermark = await buildMigrationJournal(
        prevStorage,
        toStorage,
        rootDatabase.getFingerprint(),
        migrationIntents,
        fromISOString(publicationInstant).toMillis(),
        Math.max(sourceLastNodeIndex, migrationStorage.getMaxAllocatedIndex()),
        rewriter,
        desiredValid,
        targetFreshness,
        newGraphScheme,
        finalLookup,
        await readMergeTargets(toStorage, decisions, finalLookup, mergeOfHeadIndex(newHeadIndex))
    );
    // The definitive allocator counter is the final Journal writer state, not
    // an earlier lazy-source estimate. The migration may carry writer-state
    // history whose high watermark exceeds the source global counter; writing
    // this value before the final fsync/cutover makes the two representations
    // agree and lets target verification reject any remaining discrepancy.
    await toStorage.global.put(LAST_NODE_INDEX_KEY, committedAllocatorWatermark);

    // One final fsync: all unification writes use sync:false for performance;
    // _rawSync() flushes the WAL without rewriting any keys.
    await rootDatabase._rawSync();

    // §22 step 5. The target's graph state is a projection of the retained
    // history just carried into it plus the M1 records just appended, and
    // nothing else here reads the target's Journal, so the target is
    // replayed here and compared against the graph it persists. A cutover
    // which selected a target whose two representations disagreed would
    // otherwise report success over an inconsistent replica.
    //
    // §22 step 6. The one atomic cutover which selects the target. Everything
    // above wrote only the still-inactive target, so a failure anywhere above
    // leaves the previous active pair selected.

    // Validate the target replica before activating it.
    // This checks the invariant: every up-to-date node has valid flags
    // for every input, and no valid entries reference unknown identifiers.
    const rawIdentifiers = await toStorage.global.get(IDENTIFIERS_KEY);
    if (rawIdentifiers === undefined) {
        throw new MissingIdentifierLookupError('migration target replica');
    }
    const targetLookup = parseIdentifierLookup(rawIdentifiers, 'migration target replica');
    await assertValidReplicaMaterializationState(toStorage, targetLookup, 'migration target replica');
    const localWriter = makeJournalAuthor(rootDatabase.getFingerprint());
    if (localWriter instanceof Error) {
        throw localWriter;
    }
    await verifyTargetReplica(
        toStorage,
        targetLookup,
        newGraphScheme,
        localWriter,
        toReplica,
        mergeOfHeadIndex(newHeadIndex)
    );

    // The pointer is on disk before the checkpoint of the migrated database is committed, so a
    // power cut cannot leave a checkpoint which is ahead of the database. A browser then
    // clears the replica the cut leaves (`migration_checkpoint.js`).
    await cutOverMigration(capabilities, rootDatabase, fromReplica, toReplica);
}

module.exports = {
    runMigration,
    runMigrationUnsafe,
};
