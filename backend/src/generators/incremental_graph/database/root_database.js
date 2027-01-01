/* eslint volodyslav/max-lines-per-file: "off" */
/**
 * RootDatabase module.
 * Provides replica-pointer-aware storage using LevelDB sublevels.
 * Each RootDatabase instance tracks the active replica via `_meta/current_replica`.
 */

const {
    RENDER_BASE_KEY,
    RENDER_STATE_SUBLEVEL,
    carriedRenderBase,
    isReplicaRawKey,
} = require('./render');
const {
    KEEPS_REPLICA_MEANING,
    MIRROR_KEY,
    makeMirrorWatch,
    mirrorMarkerValue,
    mirrorStateMark,
    parseMirrorMarker,
} = require('./replica_mirror');
const { getVersion } = require('../../../version');
const random = require('../../../random');
const { makeTypedDatabase } = require('./typed_database');
const {
    stringToVersion,
    unsafeStringToNodeIdentifier,
    versionToString,
} = require('./types');
const { RAW_BATCH_CHUNK_SIZE, RAW_BATCH_TEXT_LENGTH } = require('./constants');

/** The inner key of a replica's committed Journal state. */
const JOURNAL_STATE_INNER_KEY = '!journal!state';

/** How many operations one batch of a replica copy writes. */
const REPLICA_COPY_BATCH_SIZE = 4096;
const {
    TEXT_VALUE_ENCODING,
    decodeRawValue,
    encodeRawValue,
    declaredValueEncodingForSublevelName,
} = require('./sublevel_encoding');
const { GRAPH_SCHEME_KEY } = require('./graph_scheme');
const {
    IDENTIFIERS_KEY,
    cloneIdentifierLookup,
    makeEmptyIdentifierLookup,
    makeIdentifierLookup,
    nodeIdToKeyFromLookup,
    nodeKeyToIdFromLookup,
} = require('./identifier_lookup');
const { makeNodeIdentifier, nodeIdentifierFromString, nodeIdentifierToString } = require('./node_identifier');
const { requireValidFingerprint } = require('./fingerprint');
const { inlineValueRows, sharedBlobValueRows } = require('./value_blobs');
const { installBrowserStorage } = require('./stored_bytes_open');
const { accessTimesOfLevel } = require('./access_times');
const { isStorageFullError } = require('../../../storage_full');

const {
    clearSyncStaging: clearSyncStagingHelper,
    syncStagingStorage: syncStagingStorageHelper,
} = require('./sync_staging');
const {
    InvalidReplicaPointerError,
    isInvalidReplicaPointerError,
    SwitchReplicaError,
    isSwitchReplicaError,
    SchemaBatchVersionError,
    isSchemaBatchVersionError,
    MalformedIdentifierLookupError,
    isMalformedIdentifierLookupError,
    MissingIdentifierLookupError,
    isMissingIdentifierLookupError,
} = require('./replica_errors');

/** @typedef {import('./types').RootLevelType} RootLevelType */
/** @typedef {import('./types').SchemaSublevelType} SchemaSublevelType */
/** @typedef {import('./types').GlobalSublevelType} GlobalSublevelType */
/** @typedef {import('./types').SimpleSublevel<import('./types').JournalText, import('./types').JournalKey>} JournalSublevelType */
/** @typedef {import('./types').SublevelFormat} SublevelFormat */
/** @typedef {import('./types').ComputedValue} ComputedValue */
/** @typedef {import('./types').Freshness} Freshness */
/** @typedef {import('./types').TimestampRecord} TimestampRecord */
/** @typedef {import('./types').DatabaseBatchOperation} DatabaseBatchOperation */
/** @typedef {import('./types').DatabaseKey} DatabaseKey */
/** @typedef {import('./types').DatabaseStoredValue} DatabaseStoredValue */
/** @typedef {import('./types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('./types').Version} Version */
/** @typedef {import('./types').IdentifiersKeysMap} IdentifiersKeysMap */
/** @typedef {import('./identifier_lookup').IdentifierLookup} IdentifierLookup */

/**
 * One live identifier reservation over a node key, held by `waiters` operations.
 *
 * @typedef {object} PendingAllocation
 * @property {string} identifier - The reserved identifier's persisted string form.
 * @property {number} waiters - Number of live operations holding the reservation.
 */
/**
 * Compiled active-replica state that CAN be reconstructed from a database
 * snapshot. Every field in this struct is derivable from the persisted on-disk
 * state: opening any replica's sublevels and reading its `identifiers_keys_map`
 * yields the same `ActiveReplicaComputed`. Nothing here is ephemeral or
 * in-process-only — it is an *injection* of the durable database into memory.
 *
 * This matters because replica switches (`setCurrentReplicaPointer`) and
 * database reopens rebuild `_computed` from scratch. Any field that cannot be
 * reloaded from disk (e.g. in-flight transaction state) must live outside this
 * struct so it is not lost on every pointer change.
 *
 * **Stale-reference warning:** Callers must not capture sub-properties of an
 * `ActiveReplicaComputed` (e.g. `_computed.schemaStorage`,
 * `_computed.identifierLookup`) across `await` boundaries without holding the
 * appropriate lock. A concurrent `setCurrentReplicaPointer` replaces
 * `_computed` atomically, leaving any captured sub-property pointing at the old
 * replica's state. Use `getSchemaStorage()` / `getActiveIdentifierLookup()` /
 * `cloneActiveIdentifierLookup()` inside each async tick instead of storing
 * references in local variables that cross `await`.
 *
 * @typedef {object} ActiveReplicaComputed
 * @property {ReplicaName} replicaName
 * @property {SchemaSublevelType} namespaceSublevel
 * @property {GlobalSublevelType} globalSublevel
 * @property {ReplicaStorage} schemaStorage
 * @property {IdentifierLookup} identifierLookup
 * @property {number} lastNodeIndex
 * @property {string} fingerprint
 */

/**
 * Global metadata key for the monotonic node allocation watermark.
 * Stored in the active replica's global sublevel.
 */
const LAST_NODE_INDEX_KEY = "last_node_index";

/**
 * Common base type for any abstract-level database instance at any nesting depth.
 * Both `Level<K, V>` and `AbstractSublevel<Parent, F, K, V>` extend this base,
 * so it can represent both the root database and any nested sublevel.
 * Used as a looser parameter type for internal helpers that only need the shared
 * abstract-level API (sublevel(), batch(), etc.).
 * @typedef {import('abstract-level').AbstractLevel<SublevelFormat, string, DatabaseStoredValue>} AnyLevelType
 */

/**
 * The valid replica names.
 * @typedef {'x' | 'y'} ReplicaName
 */

/**
 * Asserts that a value is `never` at the type level.
 * Used in exhaustive switch/if-else chains to enforce compile-time completeness.
 * Also throws `InvalidReplicaPointerError` at runtime as a defensive guard.
 * @param {never} name - The value that should be unreachable.
 * @returns {never}
 */
function assertNeverReplicaName(name) {
    throw new InvalidReplicaPointerError(name);
}

/**
 * @template T
 * @template K
 * @typedef {import('./typed_database').GenericDatabase<T, K>} GenericDatabase
 */

/**
 * Database for storing node output values.
 * Key: persisted node identifier (e.g., "1-abcdefghi")
 * Value: the computed value (object with type field)
 * `droppedStub` answers the stub a row is when the blob it names is not stored locally
 * (`value_blobs.js`), without reading the value, and `undefined` for any other row.
 * `getRow` reads a row as it is stored: an inline value, or the stub of a large row,
 * whose blob is not read. `noFlushPutStub` writes a stub row as it is (a browser
 * database only), for a migration that carries a stub.
 * @typedef {GenericDatabase<ComputedValue, NodeIdentifier> & {
 *   droppedStub: (key: NodeIdentifier) => Promise<import('./value_blobs').ValueStub | undefined>,
 *   getRow: (key: NodeIdentifier) => Promise<ComputedValue | import('./value_blobs').ValueStub | undefined>,
 *   noFlushPutStub: (key: NodeIdentifier, stub: import('./value_blobs').ValueStub) => Promise<void>,
 * }} ValuesDatabase
 */

/**
 * Database for storing node freshness state.
 * Key: persisted node identifier (e.g., "1-abcdefghi")
 * Value: freshness state ('up-to-date' | 'potentially-outdated')
 * @typedef {GenericDatabase<Freshness, NodeIdentifier>} FreshnessDatabase
 */

/**
 * Database for storing node timestamps (creation and modification times).
 * Key: persisted node identifier
 * Value: timestamp record with createdAt and modifiedAt ISO strings
 * @typedef {GenericDatabase<TimestampRecord, NodeIdentifier>} TimestampsDatabase
 */

/**
 * Database for storing inverse validity flags.
 * Key: persisted dependency identifier
 * Value: sorted array of dependent identifiers whose current values have been
 *        validated with respect to this dependency's current value
 * @typedef {GenericDatabase<NodeIdentifier[], NodeIdentifier>} ValidDatabase
 */

/**
 * Database for storing replica-level global state.
 * Key: plain string (e.g., 'version', 'identifiers_keys_map', 'last_node_index', 'fingerprint')
 * Value: version string, identifier lookup metadata, last_node_index number, fingerprint string
 * @typedef {GenericDatabase<Version | import('./types').IdentifiersKeysMap | number | string, string>} GlobalVersionDatabase
 */

/**
 * Database for storing Journal records and Journal committed-pair metadata.
 * Key: an opaque Journal storage key (see `journal_store/journal_database.js`)
 * Value: canonical current-format record text, or the JSON committed-pair metadata
 * `keepsEveryRow` is set on the Journal of a database none of whose rows is ever
 * dropped (`ValueRows`).
 * @typedef {GenericDatabase<import('./types').JournalText, import('./types').JournalKey> & { keepsEveryRow?: boolean }} JournalDatabase
 */

/**
 * Storage container for a single incremental graph namespace.
 * All data (values, freshness, indices) is isolated per namespace.
 * @typedef {object} SchemaStorage
 * @property {ValuesDatabase} values - Node output values
 * @property {FreshnessDatabase} freshness - Node freshness state
 * @property {ValidDatabase} valid - Inverse validity flags (dependency -> dependents validated against it)
 * @property {TimestampsDatabase} timestamps - Node timestamps (creation and modification)
 * @property {GlobalVersionDatabase} global - Replica-level global state (version + identifiers lookup metadata)
 * @property {JournalDatabase} journal - Journal records and Journal committed-pair metadata
 * @property {(operations: DatabaseBatchOperation[]) => Promise<void>} batch - Batch operation interface for atomic writes
 */

/**
 * The storage of one replica. Its `syncedBatch` is a `batch` which returns only once
 * the write is on disk, so a power loss right after keeps it.
 * @typedef {SchemaStorage & { syncedBatch: (operations: DatabaseBatchOperation[]) => Promise<void> }} ReplicaStorage
 */

/**
 * Read the persisted identifier lookup from a replica's global sublevel.
 * Missing or malformed records cause immediate hard failure — no fallback,
 * no scanning, no self-healing.
 *
 * @param {GlobalSublevelType} globalSublevel
 * @param {string} context
 * @returns {Promise<IdentifierLookup>}
 */
async function loadIdentifierLookupFromGlobal(globalSublevel, context) {
    const rawEntries = await globalSublevel.get(IDENTIFIERS_KEY);
    if (rawEntries === undefined) {
        throw new MissingIdentifierLookupError(context);
    }
    if (!Array.isArray(rawEntries)) {
        throw new MalformedIdentifierLookupError(rawEntries);
    }
    return makeIdentifierLookup(rawEntries);
}

/**
 * @template T
 * @template [K=DatabaseKey]
 * @typedef {import('./types').SimpleSublevel<T, K>} SimpleSublevel
 */

/**
 * Build a SchemaStorage for one replica namespace.
 * The returned storage's `batch` function verifies the replica's global/version on
 * the first non-empty write when a version is already present, throwing on mismatch.
 * Fresh replica initialization is explicit lifecycle work owned by graph preparation
 * and migration paths, so ordinary batches never create global metadata by themselves.
 *
 * When the replica is cleared (`clearReplicaStorage`), a fresh SchemaStorage is
 * built by the owner so the version-check cache is reset.
 *
 * @param {SchemaSublevelType} namespaceSublevel - The replica's top-level sublevel.
 * @param {GlobalSublevelType} globalSublevel - The replica's global sublevel (`<ns>/global`).
 * @param {Version} version - The current application version.
 * @param {import('./value_blobs').ValueRows} valueRows - How the database stores its value rows.
 * @returns {ReplicaStorage}
 */
function buildSchemaStorage(namespaceSublevel, globalSublevel, version, valueRows) {
    /** @type {SimpleSublevel<ComputedValue, NodeIdentifier>} */
    const valuesSublevel = namespaceSublevel.sublevel('values', { valueEncoding: declaredValueEncodingForSublevelName('values') });
    /** @type {SimpleSublevel<Freshness, NodeIdentifier>} */
    const freshnessSublevel = namespaceSublevel.sublevel('freshness', { valueEncoding: declaredValueEncodingForSublevelName('freshness') });
    /** @type {SimpleSublevel<NodeIdentifier[], NodeIdentifier>} */
    const validSublevel = namespaceSublevel.sublevel('valid', { valueEncoding: declaredValueEncodingForSublevelName('valid') });
    /** @type {SimpleSublevel<TimestampRecord, NodeIdentifier>} */
    const timestampsSublevel = namespaceSublevel.sublevel('timestamps', { valueEncoding: declaredValueEncodingForSublevelName('timestamps') });
    /** @type {SimpleSublevel<import('./types').JournalText, import('./types').JournalKey>} */
    const journalSublevel = namespaceSublevel.sublevel('journal', { valueEncoding: declaredValueEncodingForSublevelName('journal') });

    // True once this closure's first non-empty batch() verifies any existing global/version.
    // Prevents redundant DB reads on subsequent batch calls.
    // Reset to false by rebuilding this SchemaStorage inside clearReplicaStorage().
    let touchedSchema = false;

    /** @type {(operations: DatabaseBatchOperation[], options: import('abstract-level').AbstractBatchOptions<DatabaseKey, DatabaseStoredValue> & { sync: boolean }) => Promise<void>} */
    const writeBatch = async (operations, options) => {
        if (operations.length === 0) {
            return;
        }
        if (!touchedSchema) {
            const existing = await globalSublevel.get('version');
            if (existing !== undefined && (typeof existing !== 'string' || existing !== versionToString(version))) {
                // Version mismatch indicates a logic error in migration or usage of staging namespace.
                const foundVersion = typeof existing === 'string'
                    ? stringToVersion(existing)
                    : stringToVersion('invalid-version-record');
                throw new SchemaBatchVersionError(versionToString(version), versionToString(foundVersion));
            }
            touchedSchema = true;
        }
        await namespaceSublevel.batch(operations, options);
    };

    return {
        batch: (operations) => writeBatch(operations, { sync: false }),
        syncedBatch: (operations) => writeBatch(operations, { sync: true }),
        values: valueRows.makeValuesDatabase(valuesSublevel),
        freshness: makeTypedDatabase(freshnessSublevel),
        valid: makeTypedDatabase(validSublevel),
        timestamps: makeTypedDatabase(timestampsSublevel),
        global: makeTypedDatabase(globalSublevel),
        journal: valueRows.keepsEveryRow
            ? Object.assign(makeTypedDatabase(journalSublevel), { keepsEveryRow: true })
            : makeTypedDatabase(journalSublevel),
    };
}

/**
 * How a root database stores what it holds. A Node database keeps every value row
 * inline and counts nothing; a browser database keeps large value rows in the shared
 * `blobs` table and counts its stored bytes (`docs/specs/skrynia-local-storage-limit.md`).
 *
 * @typedef {{ kind: 'node', valueRows: import('./value_blobs').ValueRows } | { kind: 'browser', valueRows: import('./value_blobs').ValueRows, storage: import('./stored_bytes_open').BrowserStorage }} DatabaseLayout
 */

/**
 * Root database class with replica-pointer awareness.
 *
 * Maintains a cached `_meta/current_replica` pointer (always "x" or "y").
 * All active, replica-derived runtime state is represented by `_computed`.
 *
 * `_computed` is an *injection* of the durable database into memory: every
 * field can be reconstructed by opening the replica's sublevels and reading
 * its persisted metadata (version, identifiers_keys_map, last_node_index).
 * Because of this, `setCurrentReplicaPointer` and `clearReplicaStorage`
 * rebuild `_computed` from the on-disk state each time.
 *
 * Ephemeral, in-process-only state (such as `_pendingAllocations` for
 * concurrent identifier allocation) lives directly on the class, NOT inside
 * `_computed`, so it is never discarded on a pointer switch.
 */
class RootDatabaseClass {
    /**
     * The underlying Level database instance.
     * @private
     * @type {RootLevelType}
     */
    db;

    /**
     * @private
     * @type {Version}
     */
    version;

    /**
     * Root-level `_meta` sublevel used to persist the replica pointer.
     * @private
     */
    _rootMetaSublevel;

    /**
     * The replica whose writes delete the `mirror` marker (`replica_mirror.js`).
     * @private
     * @type {import('./replica_mirror').MirrorWatch}
     */
    _mirrorWatch;

    /**
     * Whether the `mirror` marker on disk no longer describes the inactive replica, but
     * a full storage refused its delete when this database opened: it is not trusted.
     * @type {boolean}
     */
    _staleMirrorMarker = false;

    /**
      * @private
      * @type {import('../../../random/seed').NonDeterministicSeed}
      */
    _seed;

    /**
      * How this database stores its rows.
      * @private
      * @type {DatabaseLayout}
      */
    _layout;

    /**
      * Active-replica state that is an injection from the durable database.
      * Reconstructed on every replica switch / reopen — never holds ephemeral data.
      * @private
      * @type {ActiveReplicaComputed}
      */
    _computed;

    /**
      * Monotonic counter for the next available node index.
      * Volatile — lives outside `_computed` so it is never discarded on a
      * pointer switch (but is reset from _computed.lastNodeIndex + 1 on
      * every rebuild).
      * @private
      * @type {number}
      */
    _nextNodeIndex;

    /**
      * Identifier reservations for keys claimed by in-flight (not-yet-committed)
      * operations but not yet in the committed `identifierLookup`.
      * Lives outside `_computed` because it is purely ephemeral — it must NOT
      * be reconstructed from a database snapshot.
      *
      * A reservation is multi-owner: `waiters` counts the live operations which
      * hold the reservation, and the entry disappears only when the last of them
      * releases it. One operation may therefore join a reservation another live
      * operation made instead of allocating a second identifier for the same key.
      *
      * The properties that a reservation carries are:
      * - the identifier is the identifier the key will carry once some operation
      *   holding it commits;
      * - `waiters` is the number of live operations still holding it, and the
      *   entry is present exactly while that number is positive.
      *
      * The proof of those properties is guaranteed by:
      * - `_allocateKeyIdentifier`: satisfies the first property because it either
      *   mints a fresh identifier from the monotonic counter or adopts the
      *   identifier of the entry it finds, so the entry's identifier is always the
      *   one its holders will publish; satisfies the second property because it
      *   stores `waiters: 1` for a new entry and increments it for a join, and it
      *   never stores a non-positive count.
      * - `releaseIdentifierReservations`: satisfies the second property because it
      *   decrements the count of each released key and deletes the entry, together
      *   with its `_pendingAllocationsById` reverse entry, exactly when the count
      *   reaches zero.
      * @private
      * @type {Map<string, PendingAllocation>}
      */
    _pendingAllocations;

    /**
      * Reverse map of _pendingAllocations: identifierString → keyString.
      * Maintained alongside the forward map for O(1) collision checks during
      * identifier reservation — never iterate _pendingAllocations.values().
      * An entry exists exactly while the corresponding forward reservation exists,
      * so a joined reservation contributes no new reverse entry.
      * @private
      * @type {Map<string, string>}
      */
    _pendingAllocationsById;

    /**
     * @constructor
     * @param {RootLevelType} db - The Level database instance
     * @param {Version} version - The current application version
     * @param {ReplicaName} currentReplicaName - The initially active replica ("x" or "y")
     * @param {import('../../../random/seed').NonDeterministicSeed} seed - Random seed for fingerprint generation.
     * @param {import('./replica_mirror').MirrorWatch} mirrorWatch - Shared with the
     *   prewrite hook, which deletes the `mirror` marker on a write of the replica it names.
     * @param {DatabaseLayout} layout - How this database stores its rows.
     */
    constructor(db, version, currentReplicaName, seed, mirrorWatch, layout) {
        this.db = db;
        this.version = version;
        this._seed = seed;
        this._mirrorWatch = mirrorWatch;
        this._layout = layout;

        // Root-level _meta sublevel for the replica pointer.
        this._rootMetaSublevel = db.sublevel('_meta', { valueEncoding: declaredValueEncodingForSublevelName('_meta') });

        const namespaceSublevel = this.replicaNamespaceSublevel(currentReplicaName);
        const globalSublevel = this.replicaGlobalSublevel(currentReplicaName);
        this._computed = {
            replicaName: currentReplicaName,
            namespaceSublevel,
            globalSublevel,
            schemaStorage: buildSchemaStorage(namespaceSublevel, globalSublevel, version, layout.valueRows),
            identifierLookup: makeEmptyIdentifierLookup(),
            lastNodeIndex: 0,
            fingerprint: '',
        };

        this._nextNodeIndex = 1;

        // Pending allocations map: purely ephemeral, lives outside _computed
        // because it must not be reconstructed from a database snapshot.
        this._pendingAllocations = new Map();
        this._pendingAllocationsById = new Map();
    }

    /**
     * Get the name of the currently active replica.
     * Synchronous — backed by a cache populated at construction time.
     * @returns {ReplicaName}
     */
    currentReplicaName() {
        return this._computed.replicaName;
    }

    /**
     * @returns {IdentifierLookup}
     */
    cloneActiveIdentifierLookup() {
        return cloneIdentifierLookup(this._computed.identifierLookup);
    }

    /**
     * Return a direct (non-cloned) reference to the active identifier lookup.
     * The caller must treat it as read-only; only `commitTransactionLookup`
     * (called inside `withComputedStateMutex` after a successful flush) may
     * mutate it.
     *
     * This reads `_computed` at call time, so it is safe to call across `await`
     * boundaries. Do NOT capture the returned reference across `await` if a
     * concurrent `setCurrentReplicaPointer` could replace `_computed`.
     * @returns {IdentifierLookup}
     */
    getActiveIdentifierLookup() {
        return this._computed.identifierLookup;
    }

    /**
     * @param {IdentifierLookup} lookup
     * @returns {void}
     */
    replaceActiveIdentifierLookup(lookup) {
        this._computed.identifierLookup = lookup;
    }

    /**
     * @param {import('./types').NodeKeyString} nodeKey
     * @returns {NodeIdentifier | undefined}
     */
    nodeKeyToId(nodeKey) {
        return nodeKeyToIdFromLookup(this._computed.identifierLookup, nodeKey);
    }

    /**
     * @param {NodeIdentifier} nodeIdentifier
     * @returns {import('./types').NodeKeyString | undefined}
     */
    nodeIdToKey(nodeIdentifier) {
        return nodeIdToKeyFromLookup(this._computed.identifierLookup, nodeIdentifier);
    }

    /**
     * Get the database fingerprint.
     * @returns {string}
     */
    getFingerprint() {
        return this._computed.fingerprint;
    }

    /**
     * Allocate a new node identifier using the next available index and the
     * database fingerprint. Returns a deterministic identifier.
     * @returns {NodeIdentifier}
     */
    generateNodeIdentifier() {
        const index = this._nextNodeIndex++;
        return makeNodeIdentifier(this._computed.fingerprint, index);
    }

    /**
     * Get the current allocation watermark (the largest index allocated so
     * far). Used by the transaction commit path to persist the durable
     * `last_node_index`.
     * @returns {number}
     */
    getCurrentAllocationWatermark() {
        return this._nextNodeIndex - 1;
    }

    /**
     * Get the application version known to this database instance.
     * @returns {Version}
     */
    getVersion() {
        return this.version;
    }

    /**
     * Get the committed last node index from in-memory computed state.
     *
     * This is local allocation metadata for the local fingerprint namespace.
     * The local allocator (`generateNodeIdentifier`) issues identifiers with
     * the local database fingerprint, consuming indices from this watermark.
     * Imported host identifiers (with different fingerprints) do not advance
     * it.
     *
     * @returns {number}
     */
    getLastNodeIndex() {
        return this._computed.lastNodeIndex;
    }

    /**
     * Advance the in-memory last node index watermark if the given value
     * is greater than the current one.
     * @param {number} value
     * @returns {void}
     */
    advanceLastNodeIndex(value) {
        this._computed.lastNodeIndex = Math.max(this._computed.lastNodeIndex, value);
    }

    /**
      * Reserve a unique identifier for a node key on behalf of the current
      * in-flight operation, joining an existing reservation for the same key if
      * one is live. Synchronous — no await between the read and write, so
      * JavaScript's single-threaded execution guarantees atomicity.
      *
      * The caller must hold the telescope lock for keyString (see pull.js), which
      * serialises all concurrent allocation attempts for the same key. A pull of the
      * key runs as its own operation inside that telescope (a nested dependency pull
      * included), and the reservation is released when that operation ends
      * (`withUserOperation`'s finally), before the telescope is released, so pulls
      * of one key do not overlap reservations. Every production allocation happens
      * inside a pull's telescope, so in production a reservation is never live when
      * this point is reached. A caller outside a telescope (tests, migration tooling)
      * may still meet one; that is not a locking bug, and the second operation
      * JOINS the reservation: it adopts the reserved identifier and joins the set of
      * its holders rather than minting a second identifier for the same key.
      *
      * What a joining operation shares is the identifier, not the value. The
      * joining operation computes the node's value itself and publishes it under
      * the shared identifier, exactly as it would have under a freshly minted one;
      * whichever of the two operations commits last writes the value the node then
      * carries. A holder which commits before a joiner publishes the
      * key-to-identifier mapping itself, and the joiner's own commit re-publishes
      * the same mapping, which `serializeTransactionLookup` and
      * `commitTransactionLookup` both treat as idempotent. A holder which rolls
      * back releases only its own hold, so the reservation and its identifier
      * survive for the remaining holders, and the identifier is published by
      * whichever of them commits.
      *
      * Node identifiers are derived from a monotonic counter and the database
      * fingerprint, so collisions are impossible. No retry loop is needed.
      *
      * @param {string} keyString - Serialized node key string.
      * @param {() => NodeIdentifier} makeIdentifier - Synchronous identifier factory.
      * @param {IdentifierLookup} committedLookup - The committed lookup (used for correctness assertion only).
      * @returns {NodeIdentifier} The reserved identifier, which a joiner shares with the operations already holding it.
      */
    _allocateKeyIdentifier(keyString, makeIdentifier, committedLookup) {
        const reservation = this._pendingAllocations.get(keyString);
        if (reservation !== undefined) {
            reservation.waiters += 1;
            return nodeIdentifierFromString(reservation.identifier);
        }

        const candidate = makeIdentifier();
        const candidateStr = nodeIdentifierToString(candidate);

        // With fingerprint-prefixed identifiers, collisions are impossible
        // within a single database. These checks exist as correctness
        // assertions only.
        if (committedLookup.idToKey.get(candidateStr) !== undefined) {
            throw new Error(
                `BUG: identifier collision with committed lookup: ${candidateStr}`
            );
        }
        if (this._pendingAllocationsById.has(candidateStr)) {
            throw new Error(
                `BUG: identifier collision with pending allocation: ${candidateStr}`
            );
        }

        this._pendingAllocations.set(keyString, { identifier: candidateStr, waiters: 1 });
        this._pendingAllocationsById.set(candidateStr, keyString);
        return candidate;
    }

    /**
      * Give up this operation's hold on each identifier reservation it took,
      * whether it made the reservation or joined one. Called in the finally block
      * after commit success or failure, so a hold is given up exactly once per
      * operation that took it.
      *
      * A reservation survives until its last holder gives it up, so an operation
      * which joined another operation's reservation keeps the identifier reserved
      * even when the operation that originally allocated it commits or rolls back.
      *
      * @param {Set<string>} ownedKeys - Key strings this operation holds a reservation on.
      * @returns {void}
      */
    releaseIdentifierReservations(ownedKeys) {
        for (const keyString of ownedKeys) {
            const reservation = this._pendingAllocations.get(keyString);
            if (reservation === undefined) {
                continue;
            }
            reservation.waiters -= 1;
            if (reservation.waiters === 0) {
                this._pendingAllocations.delete(keyString);
                this._pendingAllocationsById.delete(reservation.identifier);
            }
        }
    }

    /**
     * Write an empty identifiers_keys_map, initial last_node_index, and
     * fingerprint for a fresh replica. Used by makeRootDatabase to ensure
     * loadIdentifierLookupFromGlobal never encounters a missing map.
     * @returns {Promise<void>}
     */
    async writeEmptyIdentifierLookup() {
        await this._computed.globalSublevel.put(IDENTIFIERS_KEY, []);
        await this._computed.globalSublevel.put(LAST_NODE_INDEX_KEY, 0);
        const fingerprint = this.generateFingerprint();
        await this._computed.globalSublevel.put('fingerprint', fingerprint);
        this._computed.fingerprint = fingerprint;
    }

    /**
     * Generate a new random database fingerprint, without storing it.
     * @returns {string}
     */
    generateFingerprint() {
        return random.basicString({ seed: this._seed });
    }

    /**
     * Load identifier lookup, last_node_index, and fingerprint from the
     * active replica's global sublevel. Called on database open and replica
     * switch for versioned replicas.
     * @returns {Promise<void>}
     */
    async initializeActiveIdentifierLookup() {
        this._computed.identifierLookup = await loadIdentifierLookupFromGlobal(
            this._computed.globalSublevel,
            `active replica '${this.currentReplicaName()}'`
        );
        const rawLastNodeIndex = await this._computed.globalSublevel.get(LAST_NODE_INDEX_KEY);
        if (typeof rawLastNodeIndex === 'number' && Number.isInteger(rawLastNodeIndex) && rawLastNodeIndex >= 0) {
            this._computed.lastNodeIndex = rawLastNodeIndex;
            this._nextNodeIndex = rawLastNodeIndex + 1;
        } else {
            throw new MissingIdentifierLookupError(
                `active replica '${this.currentReplicaName()}' has a version but missing or invalid last_node_index`
            );
        }
        const storedFingerprint = await this._computed.globalSublevel.get('fingerprint');
        this._computed.fingerprint = requireValidFingerprint(
            storedFingerprint,
            `active replica '${this.currentReplicaName()}' global metadata`
        );
    }

    /**
     * Load only the active replica's fingerprint, for a projection rebuild of a replica
     * whose identifier map is damaged. The in-memory lookup stays empty.
     * @returns {Promise<void>}
     */
    async initializeFingerprintOnly() {
        this._computed.identifierLookup = makeEmptyIdentifierLookup();
        const storedFingerprint = await this._computed.globalSublevel.get('fingerprint');
        this._computed.fingerprint = requireValidFingerprint(
            storedFingerprint,
            `active replica '${this.currentReplicaName()}' global metadata`
        );
    }

    /**
     * Load the last_node_index from the active replica's global sublevel.
     * Throws if a versioned replica has missing or invalid last_node_index.
     * Returns 0 only for genuinely fresh (un-versioned) replicas.
     * @param {boolean} hasVersion - Whether the replica has a version entry.
     * @returns {Promise<number>}
     */
    async loadLastNodeIndex(hasVersion) {
        const value = await this._computed.globalSublevel.get(LAST_NODE_INDEX_KEY);
        if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
            return value;
        }
        if (hasVersion) {
            throw new MissingIdentifierLookupError(
                `active replica '${this.currentReplicaName()}' has a version but missing or invalid last_node_index`
            );
        }
        return 0;
    }

    /**
     * @param {ReplicaName} name
     * @returns {Promise<IdentifierLookup>}
     */
    async loadIdentifierLookupForReplica(name) {
        return loadIdentifierLookupFromGlobal(
            this.replicaGlobalSublevel(name),
            `replica '${name}'`
        );
    }

    /**
     * Get the name of the inactive (other) replica.
     * @returns {ReplicaName}
     */
    otherReplicaName() {
        const current = this._computed.replicaName;
        if (current === 'x') {
            return 'y';
        }
        if (current === 'y') {
            return 'x';
        }
        return assertNeverReplicaName(current);
    }

    /**
     * Persist a new active replica pointer in `_meta/current_replica`.
     * On success, refreshes in-memory active replica and active identifier lookup
     * so subsequent calls in the same process immediately observe the cutover.
     * Throws `InvalidReplicaPointerError` for unrecognised names.
     * Throws `SwitchReplicaError` if persisting or refreshing active state fails.
     *
     * The pointer is written in one batch with the `mirror` marker naming the replica it
     * leaves (`replica_mirror.js`): that replica holds what it held while it was active,
     * so it is a faithful projection of its own Journal until something writes it.
     *
     * With `carryRenderBase`, the caller asserts that the replica the pointer moves to
     * is the projection of a Journal that extends the one the replica it leaves holds,
     * which a synchronization staged by `publishSyncStaged` ensures; the render base then
     * follows the pointer (`render/incremental.js` `carriedRenderBase`). Otherwise the
     * next checkpoint renders in full.
     *
     * With `abandonLeftReplica`, the caller asserts that the replica the pointer leaves
     * must never be trusted again (a projection rebuild leaves the damaged replica), so
     * the same write drops the `mirror` marker instead of recording that replica as a
     * faithful mirror.
     * @param {ReplicaName} name
     * @param {{carryRenderBase?: boolean, abandonLeftReplica?: boolean}} [options]
     * @returns {Promise<void>}
     */
    async setCurrentReplicaPointer(name, options = {}) {
        if (name === 'x') {
            // x is valid
        } else if (name === 'y') {
            // y is valid
        } else {
            assertNeverReplicaName(name);
        }
        try {
            const leaving = this._computed.replicaName;
            // The rendered checkpoint shows the replica the pointer named; once it names
            // another, the Journal records since the render no longer vouch for the
            // difference, so the next checkpoint renders in full, unless the caller
            // vouches that they still do.
            const carried = options.carryRenderBase === true && leaving !== name
                ? await carriedRenderBase(this, leaving, name)
                : undefined;
            await this._deleteRenderBase();
            const namespaceSublevel = this.replicaNamespaceSublevel(name);
            const globalSublevel = this.replicaGlobalSublevel(name);
            const schemaStorage = buildSchemaStorage(namespaceSublevel, globalSublevel, this.version, this._layout.valueRows);
            const hasVersion = await globalSublevel.get('version');
            let identifierLookup;
            let lastNodeIndex;
            let fingerprint;
            if (hasVersion === undefined) {
                identifierLookup = makeEmptyIdentifierLookup();
                lastNodeIndex = 0;
                // Carry forward the existing fingerprint so the machine-local
                // fingerprint is preserved across replica switches.
                fingerprint = this._computed.fingerprint;
                // Write an empty map, initial last_node_index, and fingerprint.
                await globalSublevel.put(IDENTIFIERS_KEY, []);
                await globalSublevel.put(LAST_NODE_INDEX_KEY, 0);
                if (!fingerprint) {
                    fingerprint = this.generateFingerprint();
                }
                await globalSublevel.put('fingerprint', fingerprint);
            } else {
                identifierLookup = await loadIdentifierLookupFromGlobal(
                    globalSublevel,
                    `replica '${name}'`
                );
                const rawLastNodeIndex = await globalSublevel.get(LAST_NODE_INDEX_KEY);
                if (typeof rawLastNodeIndex === 'number' && Number.isInteger(rawLastNodeIndex) && rawLastNodeIndex >= 0) {
                    lastNodeIndex = rawLastNodeIndex;
                } else {
                    throw new MissingIdentifierLookupError(
                        `replica '${name}' has a version but missing or invalid last_node_index`
                    );
                }
                const storedFingerprint = await globalSublevel.get('fingerprint');
                fingerprint = requireValidFingerprint(
                    storedFingerprint,
                    `replica '${name}' global metadata`
                );
            }
            /** @type {Array<*>} */
            const pointerOperations = [
                { type: 'put', sublevel: this._rootMetaSublevel, key: 'current_replica', value: name },
            ];
            if (leaving === name || options.abandonLeftReplica === true) {
                pointerOperations.push({ type: 'del', sublevel: this._rootMetaSublevel, key: MIRROR_KEY });
            } else {
                pointerOperations.push({
                    type: 'put',
                    sublevel: this._rootMetaSublevel,
                    key: MIRROR_KEY,
                    value: mirrorMarkerValue(leaving, await this._rawTextInSublevel(leaving, JOURNAL_STATE_INNER_KEY)),
                });
            }
            if (carried !== undefined) {
                pointerOperations.push({
                    type: 'put',
                    sublevel: this.db.sublevel(RENDER_STATE_SUBLEVEL, { valueEncoding: TEXT_VALUE_ENCODING }),
                    key: RENDER_BASE_KEY,
                    value: carried,
                });
            }
            await this.db.batch(pointerOperations);
            // That batch wrote or deleted the marker, so a stale one is gone.
            this._staleMirrorMarker = false;
            // The watch starts only once the pointer batch is written, so a write of the
            // replica being left that raced this batch would keep the marker. This relies on
            // the pointer moving while no other write is in flight, as under the
            // synchronization lock a staged synchronization holds.
            this._mirrorWatch.replica = leaving === name ? undefined : leaving;
            this._computed = {
                replicaName: name,
                namespaceSublevel,
                globalSublevel,
                schemaStorage,
                identifierLookup,
                lastNodeIndex,
                fingerprint,
                };
            this._nextNodeIndex = lastNodeIndex + 1;
        } catch (err) {
            throw new SwitchReplicaError(name, err);
        }
    }

    /**
     * Get the SchemaStorage for the currently active replica.
     * Reflects the currently cached active replica pointer.
     *
     * This reads `_computed` at call time — it is safe to call across `await`
     * boundaries. Do NOT capture the returned reference across `await` if a
     * concurrent `setCurrentReplicaPointer` could replace `_computed`.
     * @returns {ReplicaStorage}
     */
    getSchemaStorage() {
        return this._computed.schemaStorage;
    }

    /**
     * Get the SchemaStorage for an explicit replica, without changing the active pointer.
     * Used by migration to access both source and target replicas simultaneously.
     * Throws `InvalidReplicaPointerError` for unrecognised names.
     * @param {ReplicaName} name
     * @returns {SchemaStorage}
     */
    schemaStorageForReplica(name) {
        return buildSchemaStorage(
            this.replicaNamespaceSublevel(name),
            this.replicaGlobalSublevel(name),
            this.version,
            this._layout.valueRows
        );
    }

    /**
     * Get the app version string stored in the currently active replica's global sublevel.
     * Returns undefined if no version has been recorded yet (fresh database).
     * @returns {Promise<Version | undefined>}
     */
    async getGlobalVersion() {
        const value = await this._computed.globalSublevel.get('version');
        return typeof value === 'string' ? stringToVersion(value) : undefined;
    }

    /**
     * Write the app version string into the currently active replica's global sublevel.
     * @param {Version} version
     * @returns {Promise<void>}
     */
    async setGlobalVersion(version) {
        await this._computed.globalSublevel.put('version', version);
    }

    /**
     * Clear all keys in a specific replica's namespace sublevel, then rebuild its
     * SchemaStorage so the version-initialisation state is reset.
     * The `schemaStorageForReplica` call immediately after this method will return
     * the freshly built storage; any reference obtained before this call is stale
     * and must be discarded.
     * Throws `InvalidReplicaPointerError` for unrecognised names.
     * @param {ReplicaName} name
     * @returns {Promise<void>}
     */
    async clearReplicaStorage(name) {
        const namespaceSublevel = this.replicaNamespaceSublevel(name);
        const globalSublevel = this.replicaGlobalSublevel(name);
        // A range clear removes keys without a Journal record, so the next checkpoint
        // must reconcile the whole replica.
        await this._deleteRenderBase();
        await namespaceSublevel.clear();
        if (this.currentReplicaName() === name) {
            this._computed = {
                replicaName: name,
                namespaceSublevel,
                globalSublevel,
                schemaStorage: buildSchemaStorage(namespaceSublevel, globalSublevel, this.version, this._layout.valueRows),
                identifierLookup: makeEmptyIdentifierLookup(),
                lastNodeIndex: 0,
                fingerprint: this._computed.fingerprint,
                };
            this._nextNodeIndex = 1;
        }
    }

    /**
     * @param {ReplicaName} name
     * @returns {SchemaSublevelType}
     */
    replicaNamespaceSublevel(name) {
        if (name === 'x' || name === 'y') {
            return this.db.sublevel(name, { valueEncoding: declaredValueEncodingForSublevelName(name) });
        }
        return assertNeverReplicaName(name);
    }

    /**
     * @param {ReplicaName} name
     * @returns {GlobalSublevelType}
     */
    replicaGlobalSublevel(name) {
        return this.replicaNamespaceSublevel(name).sublevel('global', { valueEncoding: declaredValueEncodingForSublevelName('global') });
    }

    /**
     * The raw `journal` sublevel of one replica.
     *
     * A reader which needs ordered range iteration over a writer's own record keys, such
     * as the streaming synchronization/reset source, reads this sublevel rather than the
     * typed `journal` wrapper: the wrapper exposes point reads and key iteration, and the
     * range iterator lives on the sublevel the wrapper wraps. On a Node database, none of
     * whose rows is ever dropped, it says so (`keepsEveryRow`), so its readers make no
     * seek for range stubs (`journal_store/dropped_rows.js`).
     * @param {ReplicaName} name
     * @returns {JournalSublevelType & { keepsEveryRow: boolean }}
     */
    replicaJournalSublevel(name) {
        /** @type {JournalSublevelType} */
        const sublevel = this.replicaNamespaceSublevel(name).sublevel('journal', { valueEncoding: declaredValueEncodingForSublevelName('journal') });
        return Object.assign(sublevel, { keepsEveryRow: this._layout.valueRows.keepsEveryRow });
    }

    /**
     * The staging storage one synchronization builds into before cutover.
     *
     * The staged target mirrors a replica's own sublevel names, so the same
     * lowering writes both the active replica and the staged one. The name is a
     * constant which names a role rather than a peer, so no persisted sublevel
     * name or key carries a transport locator.
     *
     * @returns {SchemaStorage}
     */
    syncStagingStorage() {
        return syncStagingStorageHelper(this.db, this._layout.valueRows);
    }

    /**
     * Discard a staged synchronization target.
     *
     * A staging sublevel holds only inactive state, so clearing it is a supported
     * way to abandon a staging attempt.
     *
     * @returns {Promise<void>}
     */
    async clearSyncStaging() {
        return clearSyncStagingHelper(this.db);
    }

    /**
     * Iterates over all raw key/value pairs belonging to one top-level LevelDB
     * sublevel.  Unlike `_rawEntries()`, this method only reads the requested
     * sublevel (via abstract-level's built-in range scoping) instead of scanning
     * the entire database and filtering by prefix.
     *
     * Each yielded key is the full root-level key (e.g. `!x!!values!...` or
     * `!_meta!current_replica`) reconstructed by prepending `!<sublevelName>!` to the
     * key returned by the sublevel iterator.
     *
     * The range of one top-level sublevel spans its nested sublevels too, and the
     * nested sublevels do not all store values the same way, so the iterator reads
     * every value as text and `decodeRawValue` applies the encoding the key's own
     * sublevel was declared with.
     *
     * @param {string} sublevelName - Top-level sublevel name (e.g. "x", "_meta").
     * @returns {AsyncIterable<[string, unknown]>}
     */
    async *_rawEntriesForSublevel(sublevelName) {
        /** @type {SchemaSublevelType} */
        const sublevel = this.db.sublevel(sublevelName, { valueEncoding: TEXT_VALUE_ENCODING });
        for await (const [key, value] of sublevel.iterator()) {
            const rawKey = `!${sublevelName}!` + String(key);
            yield [rawKey, decodeRawValue(rawKey, String(value))];
        }
    }

    /**
     * Iterate over raw keys (no values) in a named top-level LevelDB sublevel.
     * Like _rawEntriesForSublevel() but skips value decoding for callers that
     * only need the key stream (e.g. listSourceKeys / listTargetKeys in the
     * unification adapters).  Each yielded key is the full root-level key
     * (e.g. `!x!!values!...`) reconstructed by prepending `!<sublevelName>!`.
     *
     * @param {string} sublevelName - Top-level sublevel name (e.g. "x", "_meta").
     * @returns {AsyncIterable<string>}
     */
    async *_rawKeysForSublevel(sublevelName) {
        /** @type {SchemaSublevelType} */
        const sublevel = this.db.sublevel(sublevelName, { valueEncoding: TEXT_VALUE_ENCODING });
        for await (const key of sublevel.keys()) { yield `!${sublevelName}!` + String(key); }
    }

    /**
     * A fresh opaque token naming one recorded checkpoint render.
     * @returns {string}
     */
    _newRenderToken() {
        return random.basicString({ seed: this._seed });
    }

    /**
     * The stored text of one key in a named sublevel, undecoded.
     * @param {string} sublevelName
     * @param {string} innerKey
     * @returns {Promise<string | undefined>}
     */
    async _rawTextInSublevel(sublevelName, innerKey) {
        /** @type {SchemaSublevelType} */
        const sublevel = this.db.sublevel(sublevelName, { valueEncoding: TEXT_VALUE_ENCODING });
        const text = await sublevel.get(unsafeStringToNodeIdentifier(innerKey));
        return text === undefined ? undefined : String(text);
    }

    /**
     * The `mirror` marker (`replica_mirror.js`), if one is recorded and readable.
     * @returns {Promise<import('./replica_mirror').MirrorMarker | undefined>}
     */
    async _mirrorMarker() {
        return parseMirrorMarker(await this._rootMetaSublevel.get(MIRROR_KEY));
    }

    /**
     * Whether the inactive replica is still exactly what it was when the pointer left
     * it: the `mirror` marker names it, and its Journal state is the one recorded then.
     * @returns {Promise<boolean>}
     */
    async inactiveReplicaIsFaithful() {
        if (this._staleMirrorMarker) {
            return false;
        }
        const marker = await this._mirrorMarker();
        const inactive = this.otherReplicaName();
        if (marker === undefined || marker.replica !== inactive) {
            return false;
        }
        return marker.state === mirrorStateMark(await this._rawTextInSublevel(inactive, JOURNAL_STATE_INNER_KEY));
    }

    /**
     * Start watching the replica the `mirror` marker names, or drop a marker that no
     * longer describes the inactive replica. Called when the database opens, before this
     * build writes anything, so a Journal state an older build wrote without the hook is
     * noticed before this build's own writes could be mistaken for it.
     * @returns {Promise<void>}
     */
    async _watchFaithfulInactiveReplica() {
        const raw = await this._rootMetaSublevel.get(MIRROR_KEY);
        if (raw === undefined) {
            return;
        }
        if (await this.inactiveReplicaIsFaithful()) {
            this._mirrorWatch.replica = this.otherReplicaName();
            return;
        }
        // A full storage may refuse the delete: the marker then stays on disk, but this
        // process no longer trusts it, and the next open deletes it again.
        await this._rootMetaSublevel.del(MIRROR_KEY).catch((error) => {
            if (!isStorageFullError(error)) throw error;
            this._staleMirrorMarker = true;
        });
    }

    /**
     * Copy raw replica keys from one replica to the other, byte for byte: each named
     * inner key is put with the source's stored text, or deleted where the source has
     * none. Writes go through the root database, so the `mirror` marker of the target is
     * dropped.
     *
     * @param {ReplicaName} from
     * @param {ReplicaName} to
     * @param {Iterable<string>} innerKeys - Keys inside the replica namespace, such as
     *   `!values!<identifier>`.
     * @returns {Promise<number>} How many keys were copied.
     */
    async copyReplicaKeys(from, to, innerKeys) {
        const keys = [...innerKeys];
        /** @type {SchemaSublevelType} */
        const source = this.db.sublevel(from, { valueEncoding: TEXT_VALUE_ENCODING });
        for (let start = 0; start < keys.length; start += REPLICA_COPY_BATCH_SIZE) {
            const chunk = keys.slice(start, start + REPLICA_COPY_BATCH_SIZE);
            // One read for the whole chunk: in a browser every separate read is a
            // transaction of its own, and one change can name every node below it.
            const texts = await source.getMany(chunk.map(unsafeStringToNodeIdentifier));
            /** @type {Array<*>} */
            const batch = chunk.map((innerKey, index) => {
                const text = texts[index];
                const key = unsafeStringToNodeIdentifier('!' + to + '!' + innerKey);
                return text === undefined
                    ? { type: 'del', key }
                    : { type: 'put', key, value: String(text), valueEncoding: TEXT_VALUE_ENCODING };
            });
            await this.db.batch(batch);
        }
        return keys.length;
    }

    /**
     * Make `to` a byte-for-byte copy of `from`: clear it, then copy every key.
     *
     * @param {ReplicaName} from
     * @param {ReplicaName} to
     * @returns {Promise<number>} How many keys were copied.
     */
    async copyWholeReplica(from, to) {
        await this.replicaNamespaceSublevel(to).clear();
        /** @type {SchemaSublevelType} */
        const source = this.db.sublevel(from, { valueEncoding: TEXT_VALUE_ENCODING });
        /** @type {Array<*>} */
        let batch = [];
        let copied = 0;
        for await (const [innerKey, text] of source.iterator()) {
            batch.push({
                type: 'put',
                key: unsafeStringToNodeIdentifier('!' + to + '!' + String(innerKey)),
                value: String(text),
                valueEncoding: TEXT_VALUE_ENCODING,
            });
            copied += 1;
            if (batch.length >= REPLICA_COPY_BATCH_SIZE) {
                await this.db.batch(batch);
                batch = [];
            }
        }
        if (batch.length > 0) {
            await this.db.batch(batch);
        }
        return copied;
    }

    /** @returns {Promise<string | undefined>} */
    async _renderBase() {
        const state = this.db.sublevel(RENDER_STATE_SUBLEVEL, { valueEncoding: TEXT_VALUE_ENCODING });
        const value = await state.get(RENDER_BASE_KEY);
        return value === undefined ? undefined : String(value);
    }

    /**
     * @param {string} text
     * @returns {Promise<void>}
     */
    async _putRenderBase(text) {
        const state = this.db.sublevel(RENDER_STATE_SUBLEVEL, { valueEncoding: TEXT_VALUE_ENCODING });
        await state.put(RENDER_BASE_KEY, text);
    }

    /** @returns {Promise<void>} */
    async _deleteRenderBase() {
        const state = this.db.sublevel(RENDER_STATE_SUBLEVEL, { valueEncoding: TEXT_VALUE_ENCODING });
        await state.del(RENDER_BASE_KEY);
    }

    /**
     * Read a single raw value from a named sublevel by its inner key.
     * The innerKey is the portion of the raw LevelDB key after the
     * "!{sublevelName}!" prefix.  Returns undefined if not found.
     *
     * @param {string} sublevelName - Top-level sublevel name (e.g. "x", "_meta").
     * @param {string} innerKey - Key within the sublevel.
     * @returns {Promise<unknown | undefined>}
     */
    async _rawGetInSublevel(sublevelName, innerKey) {
        /** @type {SchemaSublevelType} */
        const sublevel = this.db.sublevel(sublevelName, { valueEncoding: TEXT_VALUE_ENCODING });
        const rawKey = `!${sublevelName}!${innerKey}`;
        const text = await sublevel.get(unsafeStringToNodeIdentifier(innerKey));
        if (text === undefined) {
            return undefined;
        }
        return decodeRawValue(rawKey, String(text));
    }

    /**
     * Iterate over all raw key/value pairs in the root LevelDB instance.
     * Yields every entry stored at the root level, including all sublevel-prefixed keys.
     * Used by renderToFilesystem to produce a complete snapshot.
     *
     * The whole key space spans sublevels which do not all store values the same
     * way, so every value is read as text and decoded with the encoding its own
     * sublevel was declared with.
     *
     * The checkpoint renderer's own bookkeeping (`render/incremental.js`) records what
     * the last checkpoint rendered. It describes the database rather than being part of
     * it, so it is not yielded.
     *
     * @returns {AsyncIterable<[string, unknown]>}
     */
    async *_rawEntries() {
        const bookkeeping = ['!' + RENDER_STATE_SUBLEVEL + '!'];
        for await (const [key, value] of this.db.iterator({ valueEncoding: TEXT_VALUE_ENCODING })) {
            const rawKey = String(key);
            if (bookkeeping.some((prefix) => rawKey.startsWith(prefix))) {
                continue;
            }
            yield [rawKey, decodeRawValue(rawKey, String(value))];
        }
    }

    /**
     * Write a raw key/value pair directly into the root LevelDB instance,
     * bypassing the sublevel abstraction, using sync:false for performance.
     * Used by fs_to_db unification adapter for individual key writes.
     *
     * The value is stored with the encoding the key's own sublevel was declared
     * with, so a value written here is the value a reader of that sublevel reads
     * back unchanged.
     *
     * Call _rawSync() once after all bulk unification writes are done to
     * ensure the writes are flushed to durable storage.
     *
     * The `unsafeStringToNodeIdentifier` conversion is required to satisfy the JSDoc
     * static typing expectations: `this.db` is documented as using
     * `NodeIdentifier` keys, so its `put` method is typed to require a
     * `NodeIdentifier`. At runtime `unsafeStringToNodeIdentifier` is effectively a
     * no-op, so the raw sublevel-prefixed key passes through unchanged.
     *
     * @param {string} key
     * @param {unknown} value
     * @returns {Promise<void>}
     */
    async _rawPut(key, value) {
        // Pass sync:false to avoid per-write fsyncs during bulk unification.
        // classic-level supports sync at runtime; abstract-level's AbstractPutOptions
        // is a "weak type" (all-optional properties) so TypeScript requires at least
        // one recognised property to be present. keyEncoding:undefined is a valid
        // AbstractPutOptions property and satisfies the weak-type check without
        // changing runtime behaviour.
        const { valueEncoding, value: storedValue } = encodeRawValue(key, value);
        // The encoding travels on the operation itself rather than on the call's options:
        // with a prewrite hook installed (`installReplicaWriteHook`) LevelDB turns a `put`
        // into a one-operation batch, and an operation's own encoding is the one setting
        // no layer between here and the store can drop.
        await this.db.batch(
            [{ type: 'put', key: unsafeStringToNodeIdentifier(key), value: storedValue, valueEncoding }],
            { sync: false, keyEncoding: undefined }
        );
    }

    /**
     * Delete a raw key directly from the root LevelDB instance,
     * bypassing the sublevel abstraction, using sync:false for performance.
     * Mirrors _rawPut(): used by fs_to_db unification adapter for individual
     * key deletes.
     *
     * Call _rawSync() once after all bulk unification writes are done to
     * ensure the writes are flushed to durable storage.
     *
     * @param {string} key
     * @returns {Promise<void>}
     */
    async _rawDel(key) {
        // Pass sync:false to avoid per-write fsyncs during bulk unification.
        // See _rawPut() for the keyEncoding:undefined weak-type-check workaround.
        await this.db.batch(
            [{ type: 'del', key: unsafeStringToNodeIdentifier(key) }],
            { sync: false, keyEncoding: undefined }
        );
    }

    /**
     * Force a single LevelDB fsync after a bulk unification pass.
     *
     * All writes issued by the unification adapters use sync:false (no per-write
     * fsync) for performance.  This method submits a batch with sync:true, which
     * causes LevelDB to flush the WAL up to and including all preceding writes.
     * The batch deletes a key nothing ever writes, so it modifies no data: a batch
     * with no operations never reaches LevelDB, and would flush nothing.
     *
     * Must be called once after all unification writes are complete.
     *
     * @returns {Promise<void>}
     */
    async _rawSync() {
        // keyEncoding:undefined is included so the options object has at least one
        // recognised AbstractBatchOptions property, satisfying TypeScript's weak-type
        // check without changing runtime behaviour.
        const opts = { keyEncoding: undefined, sync: true };
        await this.db.batch([{ type: 'del', key: unsafeStringToNodeIdentifier('sync') }], opts);
    }

    /**
     * Writes many raw key/value pairs directly into the root LevelDB instance
     * using chunked batches. Chunking keeps large restores efficient without
     * building one huge batch object in memory; an empty input array simply
     * results in no batch writes.
     * @param {Array<{ key: string, value: * }>} entries
     * @returns {Promise<void>}
     */
    async _rawPutAll(entries) {
        /**
         * Converts a plain raw-entry object into a LevelDB batch put operation,
         * applying the JSDoc-level NodeIdentifier wrapper expected by this.db and
         * the encoding the key's own sublevel was declared with.
         * @param {{ key: string, value: * }} entry
         * @returns {{ type: 'put', key: DatabaseKey, value: *, valueEncoding: import('./sublevel_encoding').SublevelValueEncoding }}
         */
        function makePutOp(entry) {
            const { valueEncoding, value } = encodeRawValue(entry.key, entry.value);
            return {
                type: 'put',
                key: unsafeStringToNodeIdentifier(entry.key),
                value,
                valueEncoding,
            };
        }

        for (let i = 0; i < entries.length; i += RAW_BATCH_CHUNK_SIZE) {
            const chunk = entries.slice(i, i + RAW_BATCH_CHUNK_SIZE);
            await this.db.batch(chunk.map(makePutOp));
        }
    }

    /**
     * Deletes a list of raw LevelDB keys in a single batch.
     * Callers are responsible for chunking (keeping the array ≤ RAW_BATCH_CHUNK_SIZE).
     * Used by FS→DB unification to remove stale keys without clearing the
     * entire sublevel.
     *
     * @param {string[]} keys - Full raw LevelDB keys to delete.
     * @returns {Promise<void>}
     */
    async _rawDeleteKeys(keys) {
        await this.db.batch(keys.map(k => ({ type: 'del', key: unsafeStringToNodeIdentifier(k) })));
    }

    /**
     * What a browser database stores (`stored_bytes.js`), or `undefined` for a Node
     * database, which counts nothing.
     * @returns {import('./stored_bytes').StoredBytesUsage | undefined}
     */
    storedBytesUsage() {
        return this._layout.kind === 'browser' ? this._layout.storage.usage() : undefined;
    }

    /**
     * The blob rows of a browser database and the stubs that name them
     * (`stored_bytes_open.js`), or `undefined` for a Node database, which has none.
     * @returns {import('./stored_bytes_open').BrowserStorage | undefined}
     */
    browserStorage() {
        return this._layout.kind === 'browser' ? this._layout.storage : undefined;
    }

    /**
     * Delete the blobs no stub names (`stored_bytes_open.js`). A Node database has none.
     * The caller holds the exclusive ("holiday") lock.
     * @returns {Promise<import('./stored_bytes_open').CollectedBlobs>}
     */
    async collectUnusedBlobs() {
        return this._layout.kind === 'browser'
            ? await this._layout.storage.collectUnusedBlobs()
            : { removedBlobs: 0, indexChanged: 0, damagedRows: [], deletesStopped: false };
    }

    /**
     * Whether what this instance read when it opened still describes the database: the
     * stored replica pointer names the replica it opened with, and that replica holds
     * the fingerprint it read. Another instance's synchronization or reset can move the
     * pointer or rebuild the replica, so a holder that keeps one instance open between
     * steps of its own checks this under the exclusive lock before each step.
     * @returns {Promise<boolean>}
     */
    async matchesStoredActiveReplica() {
        const pointer = await this._rootMetaSublevel.get('current_replica');
        if (pointer !== this._computed.replicaName) return false;
        return (await this._computed.globalSublevel.get('fingerprint')) === this._computed.fingerprint;
    }

    /**
     * Close the database connection.
     * @returns {Promise<void>}
     */
    async close() {
        if (this._layout.kind === 'browser') {
            this._layout.storage.detach();
        }
        await this.db.close();
    }
}


/**
 * @typedef {import('../../../level_database').LevelDatabase} LevelDatabase
 */

/**
 * @typedef {import('../../../subprocess/command').Command} Command
 */

/**
 * @typedef {import('../../../logger').Logger} Logger
 */

/**
 * @typedef {import('../../../filesystem/reader').FileReader} FileReader
 */

/**
 * @typedef {import('../../../filesystem/checker').FileChecker} FileChecker
 */

/**
 * @typedef {object} RootDatabaseCapabilities
 * @property {LevelDatabase} levelDatabase - The Level database capability
 * @property {Command} git - A command instance for Git operations.
 * @property {Logger} logger - A logger instance.
 * @property {FileReader} reader - A file reader instance.
 * @property {FileChecker} checker - A file checker instance.
 * @property {import('../../../random/seed').NonDeterministicSeed} seed - Random seed capability for fingerprint generation.
 */


/**
 * Watch every write of a replica, atomically with the write.
 *
 * The hook runs inside the batch LevelDB is about to commit. A write of the replica the
 * `mirror` marker names deletes the marker in the same batch, because that replica is
 * then no longer what it was when the pointer left it (`replica_mirror.js`). Nothing
 * else is recorded: a checkpoint learns what changed from the Journal
 * (`render/incremental.js`).
 *
 * @param {RootLevelType} db
 * @param {import('./replica_mirror').MirrorWatch} mirrorWatch
 * @returns {void}
 */
function installReplicaWriteHook(db, mirrorWatch) {
    const meta = db.sublevel('_meta', { valueEncoding: declaredValueEncodingForSublevelName('_meta') });
    db.hooks.prewrite.add((operation, batch) => {
        if (mirrorWatch.replica === undefined || Reflect.get(operation, KEEPS_REPLICA_MEANING) === true) {
            return;
        }
        const prefix = operation.sublevel === undefined || operation.sublevel === null ? '' : operation.sublevel.prefix;
        const rawKey = prefix + String(operation.key);
        // The watch is not cleared here: a batch that fails leaves the marker on disk,
        // and every later write of that replica must still delete it.
        if (isReplicaRawKey(rawKey) && rawKey.startsWith('!' + mirrorWatch.replica + '!')) {
            batch.add({ type: 'del', key: MIRROR_KEY, sublevel: meta });
        }
    });
    // A range clear removes keys without passing through the write hook, so it cannot
    // record them. Every clear of a sublevel is forwarded to the root database's
    // `clear`, so a clear which may reach the rendered replica first drops the render
    // base (the next checkpoint renders in full) and a clear which may reach the replica
    // the `mirror` marker names drops the marker. Dropping them before clearing keeps a
    // crash between the two safe. Clearing the other replica leaves the base: the base
    // follows the pointer there only once that replica is the projection of a Journal
    // extending the rendered one (`render/incremental.js` `carriedRenderBase`).
    const state = db.sublevel(RENDER_STATE_SUBLEVEL, { valueEncoding: TEXT_VALUE_ENCODING });
    const clear = db.clear.bind(db);
    /** @type {typeof db.clear} */
    const clearing = async (/** @type {Parameters<typeof clear>[0]} */ options = {}) => {
        const base = await state.get(RENDER_BASE_KEY);
        if (base !== undefined && clearMayReach(options, [renderedReplicaOf(String(base)) ?? 'x', renderedReplicaOf(String(base)) ?? 'y'])) {
            await state.del(RENDER_BASE_KEY);
        }
        if (mirrorWatch.replica !== undefined && clearMayReach(options, [mirrorWatch.replica])) {
            await meta.del(MIRROR_KEY);
        }
        return await clear(options);
    };
    db.clear = clearing;
}

/**
 * The replica a recorded render base renders, if it names one.
 *
 * @param {string} text
 * @returns {string | undefined}
 */
function renderedReplicaOf(text) {
    try {
        const parsed = JSON.parse(text);
        return typeof parsed?.replica === 'string' ? parsed.replica : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Whether a root-level clear may remove a key of one of the named replicas, judged from
 * its bounds. A sublevel's clear is forwarded with the bounds `!name!` and `!name"`, so
 * a clear of any other top-level sublevel is known not to; a bound that is missing or
 * not text is taken to reach everything.
 *
 * @param {unknown} options
 * @param {ReadonlyArray<string>} replicas
 * @returns {boolean}
 */
function clearMayReach(options, replicas) {
    if (typeof options !== 'object' || options === null) {
        return true;
    }
    /** @param {unknown} bound */
    const text = (bound) => (typeof bound === 'string' ? bound : undefined);
    const lowerBound = 'gte' in options ? options.gte : 'gt' in options ? options.gt : undefined;
    const upperBound = 'lte' in options ? options.lte : 'lt' in options ? options.lt : undefined;
    const lower = lowerBound === undefined || lowerBound === null ? '' : text(lowerBound);
    const upper = upperBound === undefined || upperBound === null ? undefined : text(upperBound);
    if (lower === undefined || (upperBound !== undefined && upperBound !== null && upper === undefined)) {
        return true;
    }
    return replicas.some((replica) => {
        const first = '!' + replica + '!';
        const last = '!' + replica + '"';
        return (upper === undefined || upper >= first) && lower <= last;
    });
}

/**
 * Factory function to create a RootDatabase instance.
 *
 * On first open, initialises `_meta/current_replica` to `"x"` for a fresh database.
 *
 * For an existing database without a `current_replica` pointer (legacy or
 * partially-initialised), defaults to `"x"` and writes the pointer so future
 * opens are consistent.
 *
 * Throws if the stored `current_replica` value is not `"x"` or `"y"`.
 *
 * With `forProjectionRebuild`, an active replica whose identifier map or
 * `last_node_index` is damaged still opens, with an empty in-memory lookup: those
 * keys are derived state which the projection rebuild reconstructs from the Journal
 * (`database-lifecycle.md` §11), and the rebuild never reads them. The replica's
 * fingerprint must still be valid. No other caller passes it.
 *
 * With `plainRead`, it opens only to read what the database holds: it loads no byte
 * count, mends no index or marker, loads no identifier map and writes nothing, not
 * even a missing pointer (the active replica is then `x`, as a first open would make
 * it), so a browser whose storage is full can always read it. Only reading the stored
 * version passes it (`stored_version.js`), and nothing may write through it.
 *
 * @param {RootDatabaseCapabilities} capabilities - The capabilities required to create the database
 * @param {string} databasePath - Path to the database directory
 * @param {{forProjectionRebuild?: boolean, plainRead?: boolean}} [options]
 * @returns {Promise<RootDatabaseClass>}
 */
async function makeRootDatabase(capabilities, databasePath, options = {}) {
    const version = stringToVersion(await getVersion(capabilities));
    /** @type {RootLevelType} */
    const db = capabilities.levelDatabase.initialize(databasePath);
    // Every write of a replica key drops the `mirror` marker of the replica it writes
    // (`replica_mirror.js`). A checkpoint learns what changed from the Journal.
    const mirrorWatch = makeMirrorWatch();
    installReplicaWriteHook(db, mirrorWatch);
    // The Level capability says which kind of database it opens; only a browser's
    // stores large value rows as blobs and counts its bytes.
    // Its reads record what they use, for the drop pass (`access_times.js`).
    const accessTimes = accessTimesOfLevel(capabilities.levelDatabase);
    /** @type {DatabaseLayout} */
    const layout = capabilities.levelDatabase.databaseKind === 'browser'
        ? { kind: 'browser', valueRows: sharedBlobValueRows(db, accessTimes), storage: installBrowserStorage(db, accessTimes, versionToString(version)) }
        : { kind: 'node', valueRows: inlineValueRows() };

    // Try several times to open the database.
    for (const attempt of [1, 2, 3, 4, 5]) {
        try {
            await db.open();
            break; // Success, exit the retry loop
        } catch (error) {
            if (attempt === 5) {
                // Final attempt failed, rethrow the error
                throw error instanceof Error ? error : new Error(String(error));
            }
            capabilities.logger.logDebug(
                { databasePath, attempt, error, message: error instanceof Error ? error.message : String(error) },
                `Attempt ${attempt} to open database failed. Retrying...`
            );
        }
    }

    // Any failure after the open releases the LevelDB handle, so a later open in this
    // process (a retried startup, a restore or the projection rebuild) is not refused
    // by its lock. Closing an already closed handle is harmless.
    try {
        if (options.plainRead === true) {
            return await openForPlainRead(capabilities, db, version, mirrorWatch, layout);
        }
        if (layout.kind === 'browser') {
            await layout.storage.attach();
            const damaged = layout.storage.damagedStubRows();
            if (damaged.length > 0) {
                capabilities.logger.logError(
                    { rows: damaged, deletesStopped: layout.storage.deletesStopped() },
                    'Values rows look like stubs but are none; the blobs they may name are kept until they are mended in Settings (a bug)'
                );
            }
        }
        return await initializeOpenedRootDatabase(capabilities, db, version, mirrorWatch, layout, options);
    } catch (error) {
        if (layout.kind === 'browser') {
            layout.storage.detach();
        }
        await db.close();
        throw error;
    }
}

/**
 * The part of `makeRootDatabase` with `plainRead` after LevelDB has opened: the root
 * database on the replica the pointer names, with nothing loaded or written.
 * @param {RootDatabaseCapabilities} capabilities
 * @param {RootLevelType} db
 * @param {Version} version
 * @param {ReturnType<typeof makeMirrorWatch>} mirrorWatch
 * @param {DatabaseLayout} layout
 * @returns {Promise<RootDatabaseClass>}
 */
async function openForPlainRead(capabilities, db, version, mirrorWatch, layout) {
    const rootMetaSublevel = db.sublevel('_meta', { valueEncoding: declaredValueEncodingForSublevelName('_meta') });
    const storedReplica = await rootMetaSublevel.get('current_replica');
    if (storedReplica !== undefined && storedReplica !== 'x' && storedReplica !== 'y') {
        throw new InvalidReplicaPointerError(storedReplica);
    }
    return new RootDatabaseClass(db, version, storedReplica ?? 'x', capabilities.seed, mirrorWatch, layout);
}

/**
 * The part of `makeRootDatabase` after LevelDB has opened.
 * @param {RootDatabaseCapabilities} capabilities
 * @param {RootLevelType} db
 * @param {Version} version
 * @param {ReturnType<typeof makeMirrorWatch>} mirrorWatch
 * @param {DatabaseLayout} layout
 * @param {{forProjectionRebuild?: boolean}} options
 * @returns {Promise<RootDatabaseClass>}
 */
async function initializeOpenedRootDatabase(capabilities, db, version, mirrorWatch, layout, options) {
    const rootMetaSublevel = db.sublevel('_meta', { valueEncoding: declaredValueEncodingForSublevelName('_meta') });
    const storedReplica = await rootMetaSublevel.get('current_replica');

    if (storedReplica === undefined) {
        const replicaName = 'x';
        // Construct the RootDatabase before writing anything so _computed
        // has the correct sublevel handles for the fresh replica.
        const rootDatabase = new RootDatabaseClass(db, version, replicaName, capabilities.seed, mirrorWatch, layout);
        const hasVersion = await rootDatabase.getGlobalVersion();
        if (hasVersion === undefined) {
            // Write all active-replica metadata first, then write the
            // replica pointer last as the crash-atomic commit step.  If a
            // crash occurs before the pointer write, the next open sees no
            // storedReplica and re-initialises cleanly.
            await rootDatabase.writeEmptyIdentifierLookup();
            await rootMetaSublevel.put('current_replica', replicaName);
            return rootDatabase;
        }
        // Version exists but no current_replica pointer — the active
        // metadata survived a crash that occurred after the metadata
        // writes but before the pointer write in a previous session.
        // Load what is there and write the pointer.
        await rootDatabase.initializeActiveIdentifierLookup();
        await rootMetaSublevel.put('current_replica', replicaName);
        return rootDatabase;
    }
    if (storedReplica !== 'x' && storedReplica !== 'y') {
        await db.close();
        throw new InvalidReplicaPointerError(storedReplica);
    }

    const rootDatabase = new RootDatabaseClass(db, version, storedReplica, capabilities.seed, mirrorWatch, layout);
    // Before this build writes anything, notice a write an older build made to the
    // inactive replica without the hook (`replica_mirror.js`).
    await rootDatabase._watchFaithfulInactiveReplica();
    try {
        await rootDatabase.initializeActiveIdentifierLookup();
    } catch (error) {
        const derivedDamage = isMalformedIdentifierLookupError(error) || isMissingIdentifierLookupError(error);
        if (options.forProjectionRebuild !== true || !derivedDamage) {
            throw error;
        }
        await rootDatabase.initializeFingerprintOnly();
    }
    return rootDatabase;
}

/**
 * Type guard for RootDatabase.
 * @param {unknown} object
 * @returns {object is RootDatabaseClass}
 */
function isRootDatabase(object) {
    return object instanceof RootDatabaseClass;
}

/** @typedef {RootDatabaseClass} RootDatabase */

module.exports = { GRAPH_SCHEME_KEY,
    makeRootDatabase,
    isRootDatabase,
    isInvalidReplicaPointerError,
    isSwitchReplicaError,
    isSchemaBatchVersionError,
    isMalformedIdentifierLookupError,
    MissingIdentifierLookupError,
    isMissingIdentifierLookupError,
    LAST_NODE_INDEX_KEY,
    RAW_BATCH_CHUNK_SIZE,
    RAW_BATCH_TEXT_LENGTH,
};
