/**
 * Type definitions for Database capabilities.
 */

/** @typedef {import('../../../filesystem/checker').FileChecker} FileChecker */
/** @typedef {import('../../../filesystem/creator').FileCreator} FileCreator */
/** @typedef {import('../../../filesystem/reader').FileReader} FileReader */
/** @typedef {import('../../../logger').Logger} Logger */
/** @typedef {import('../../../level_database').LevelDatabase} LevelDatabase */
/** @typedef {import('../../../environment').Environment} Environment */
/** @typedef {import('../../../subprocess/command').Command} Command */

class NodeKeyStringClass {
    /**
     * @private
     * @type {undefined}
     */
    __brand;
    constructor() {
        if (this.__brand !== undefined) {
            throw new Error("NodeKeyString cannot be instantiated");
        }
    }
}

/**
 * @param {string} _value
 * @returns {_value is NodeKeyString}
 */
function castToNodeKeyString(_value) {
    return true;
}

/**
 * @param {string} nodeKeyStr
 * @returns {NodeKeyString}
 */
function stringToNodeKeyString(nodeKeyStr) {
    if (castToNodeKeyString(nodeKeyStr)) {
        return nodeKeyStr;
    }
    throw new Error("Invalid node key string");
}

/**
 * @param {NodeKeyString} nodeKeyString
 * @returns {string}
 */
function nodeKeyStringToString(nodeKeyString) {
    if (typeof nodeKeyString === "string") {
        return nodeKeyString;
    }
    throw new Error("Invalid node key string type");
}

/**
 * A serialized node key string for storage.
 * @typedef {NodeKeyStringClass} NodeKeyString
 */

class NodeIdentifierClass {
    /**
     * @private
     * @type {undefined}
     */
    __brand;
    constructor() {
        if (this.__brand !== undefined) {
            throw new Error("NodeIdentifier cannot be instantiated");
        }
    }
}

/**
 * @param {unknown} value
 * @returns {value is NodeIdentifier}
 */
function castToNodeIdentifierUnsafe(value) {
    return typeof value === "string";
}

/**
 * Unsafe nominal cast from string to NodeIdentifier.
 * @param {unknown} nodeIdentifierStr
 * @returns {NodeIdentifier}
 */
function unsafeStringToNodeIdentifier(nodeIdentifierStr) {
    if (castToNodeIdentifierUnsafe(nodeIdentifierStr)) {
        return nodeIdentifierStr;
    }
    throw new Error("Invalid node identifier string");
}

/**
 * Convert a string to a NodeIdentifier.
 * @param {string} nodeIdentifierStr
 * @returns {NodeIdentifier}
 */
function stringToNodeIdentifier(nodeIdentifierStr) {
    return unsafeStringToNodeIdentifier(nodeIdentifierStr);
}

/**
 * @param {NodeIdentifier} nodeIdentifier
 * @returns {string}
 */
function nodeIdentifierToString(nodeIdentifier) {
    if (typeof nodeIdentifier === "string") {
        return nodeIdentifier;
    }
    throw new Error("Invalid node identifier type");
}

/**
 * Opaque persisted identifier for a materialized graph node.
 * @typedef {NodeIdentifierClass} NodeIdentifier
 */

class NodeNameClass {
    /**
     * @private
     * @type {undefined}
     */
    __brand;
    constructor() {
        if (this.__brand !== undefined) {
            throw new Error("NodeName cannot be instantiated");
        }
    }
}

/**
 * @param {string} _value
 * @returns {_value is NodeName}
 */
function castToNodeName(_value) {
    return true;
}

/**
 * @param {string} nodeNameStr
 * @returns {NodeName}
 */
function stringToNodeName(nodeNameStr) {
    if (castToNodeName(nodeNameStr)) {
        return nodeNameStr;
    }
    throw new Error("Invalid node name string");
}

/**
 * @param {NodeName} nodeName
 * @returns {string}
 */
function nodeNameToString(nodeName) {
    if (typeof nodeName === "string") {
        return nodeName;
    }
    throw new Error("Invalid node name type");
}

/**
 * The head/functor part of SchemaPattern.
 * @typedef {NodeNameClass} NodeName
 */

/**
 * @template K, V
 * @typedef {import('level').Level<K, V>} Level
 */

/**
 * Capabilities needed for database operations
 * @typedef {object} DatabaseCapabilities
 * @property {FileChecker} checker - A file checker instance
 * @property {FileCreator} creator - A file creator instance
 * @property {FileReader} reader - A file reader instance
 * @property {Environment} environment - An environment instance
 * @property {Logger} logger - A logger instance
 * @property {LevelDatabase} levelDatabase - A level database instance
 * @property {Command} git - A command instance for Git operations.
 * @property {import('../../../random/seed').NonDeterministicSeed} seed - Random seed capability.
 */

class VersionClass {
    /**
     * @private
     * @type {undefined}
     */
    __brand;
    constructor() {
        if (this.__brand !== undefined) {
            throw new Error("Version cannot be instantiated");
        }
    }
}

/**
 * @param {string} _value
 * @returns {_value is Version}
 */
function castToVersion(_value) {
    return true;
}

/**
 * @param {string} VersionStr
 * @returns {Version}
 */
function stringToVersion(VersionStr) {
    if (castToVersion(VersionStr)) {
        return VersionStr;
    }
    throw new Error("Invalid version string");
}

/**
 * @param {Version} Version
 * @returns {string}
 */
function versionToString(Version) {
    if (typeof Version === "string") {
        return Version;
    }
    throw new Error("Invalid version type");
}

/**
 * @typedef {VersionClass} Version
 */

/**
 * @typedef {import('../../../event').Event} Event
 */

/**
 * @typedef {import('../../../event').SerializedEvent} SerializedEvent
 */

/**
 * @typedef {import('../../../transcribe').Transcription} Transcription
 */

/**
 * @typedef {import('../../individual/meta_events').MetaEvent} MetaEvent
 */

/**
 * @typedef {import('../../individual/event_context/compute').EventContextEntry} ContextEntry
 */

/**
 * @typedef {object} AllEventsEntry
 * @property {'all_events'} type - The type of the entry
 * @property {Array<SerializedEvent>} events - Array of serialized events
 */

/**
 * The ids of the entries the user has deleted. A deleted entry stays in
 * `all_events`; the nodes that show entries leave these ids out.
 * @typedef {object} DeletedEntriesEntry
 * @property {'deleted_entries'} type - The type of the entry
 * @property {Array<string>} ids - Ids of deleted entries, each once, sorted
 */

/**
 * @typedef {object} ConfigEntry
 * @property {'config'} type - The type of the entry
 * @property {import('../../../config/structure').Config | null} config - The configuration or null if not found
 */

/**
 * @typedef {object} MetaEventsEntry
 * @property {'meta_events'} type - The type of the entry
 * @property {Array<MetaEvent>} meta_events - Array of meta events
 */

/**
 * @typedef {object} EventContextDatabaseEntry
 * @property {'event_context'} type - The type of the entry
 * @property {Array<ContextEntry>} contexts - Array of event contexts
 */

/**
 * Full structure of a single event, indexed by event ID.
 * @typedef {object} EventEntry
 * @property {'event'} type - The type of the entry
 * @property {SerializedEvent} value - The serialized event object
 */

/**
 * Basic context for a single event, indexed by event ID.
 * @typedef {object} BasicContextEntry
 * @property {'basic_context'} type - The type of the entry
 * @property {string} eventId - The event ID the context belongs to
 * @property {Array<SerializedEvent>} events - The serialized context events
 */

/**
 * Estimated calorie count for a single event.
 * @typedef {object} CaloriesEntry
 * @property {'calories'} type - The type of the entry
 * @property {number | 'N/A'} value - The estimated number of calories, or 'N/A' when not applicable
 */


/**
 * @typedef {object} TranscriptionError
 * @property {string} message
 */

/**
 * @typedef {Transcription | TranscriptionError} TranscriptionResult
 */

/**
 * AI transcription for a single asset path.
 * @typedef {object} TranscriptionEntry
 * @property {'transcription'} type - The type of the entry
 * @property {TranscriptionResult} value - The transcription payload
 */

/**
 * Combined event and transcription for a specific audio file associated with an event.
 * @typedef {object} EventTranscriptionEntry
 * @property {'event_transcription'} type - The type of the entry
 * @property {Event} event - The associated event
 * @property {TranscriptionResult} transcription - The AI transcription
 */

/**
 * Events sorted by date in descending order (most recent first).
 * @typedef {object} SortedEventsDescendingEntry
 * @property {'sorted_events_descending'} type - The type of the entry
 * @property {Array<SerializedEvent>} events - All serialized events sorted by date descending
 */

/**
 * Events sorted by date in ascending order (oldest first).
 * @typedef {object} SortedEventsAscendingEntry
 * @property {'sorted_events_ascending'} type - The type of the entry
 * @property {Array<SerializedEvent>} events - All serialized events sorted by date ascending
 */

/**
 * The first `n` events in descending date order (newest first).
 * A small, fast-to-read subset used to serve the first page of results
 * without pulling the full sorted list from the database.
 * `n` is stored alongside the events so callers can assert the binding.
 * @typedef {object} LastNEntriesEntry
 * @property {'last_entries'} type - The type of the entry
 * @property {number} n - The number of entries requested (binding value)
 * @property {Array<SerializedEvent>} events - At most n events, newest first
 */

/**
 * The first `n` events in ascending date order (oldest first).
 * A small, fast-to-read subset used to serve the first page of results
 * when ascending order is requested, without pulling the full sorted list.
 * `n` is stored alongside the events so callers can assert the binding.
 * @typedef {object} FirstNEntriesEntry
 * @property {'first_entries'} type - The type of the entry
 * @property {number} n - The number of entries requested (binding value)
 * @property {Array<SerializedEvent>} events - At most n events, oldest first
 */

/**
 * The total count of all events in the event log.
 * Derived directly from `all_events` so it is always in sync.
 * @typedef {object} EventsCountEntry
 * @property {'events_count'} type - The type of the entry
 * @property {number} count - Total number of events
 */

/**
 * The list of audio file paths associated with an event.
 * Computed by scanning the event's assets directory.
 * @typedef {object} EventAudiosListEntry
 * @property {'event_audios_list'} type - The type of the entry
 * @property {SerializedEvent} event - The serialized event these audio files belong to
 * @property {string[]} audioPaths - Sorted relative paths (relative to assets root) of audio files
 */

/**
 * The typed description for a specific event.
 * Returns undefined for the description when the event is not a diary entry or has no description.
 * @typedef {object} EntryDescriptionEntry
 * @property {'entry_description'} type - The type of the entry
 * @property {string | undefined} description - The typed description text, or undefined if none
 */

/**
 * The rolling diary summary node. Stores the current structured markdown summary,
 * the max diary entry date incorporated, and a map keyed by diary event ID that
 * stores the most recent processed entry date (ISO string) for each event.
 * @typedef {object} DiaryMostImportantInfoSummaryEntry
 * @property {'diary_most_important_info_summary'} type - The type of the entry
 * @property {string} markdown - The current summary markdown
 * @property {string} summaryDate - ISO date of the max entry date incorporated
 * @property {Record<string, string>} processedEntries - Map of eventId to lastProcessedEntryDateISO
 * @property {string} updatedAt - ISO timestamp of when this summary was last updated
 * @property {string} model - The model used for the last update
 * @property {string} version - Version string for the summary format
 */

/**
 * @typedef {object} OntologyEntry
 * @property {'ontology'} type - The type of the entry
 * @property {import('../../../ontology/structure').Ontology} ontology - The current ontology (empty by default)
 */

/**
 * Database Value Disjoint Union Type
 * @typedef {AllEventsEntry | DeletedEntriesEntry | SortedEventsDescendingEntry | SortedEventsAscendingEntry | LastNEntriesEntry | FirstNEntriesEntry | EventsCountEntry | ConfigEntry | MetaEventsEntry | EventContextDatabaseEntry | EventEntry | BasicContextEntry | CaloriesEntry | TranscriptionEntry | EventTranscriptionEntry | EventAudiosListEntry | EntryDescriptionEntry | DiaryMostImportantInfoSummaryEntry | OntologyEntry} ComputedValue
 */

const { COMPUTED_VALUE_TYPE_TAGS } = require("./computed_value");

/**
 * The `type` discriminant of every member of the `ComputedValue` union, derived
 * from the executable form of the union in `./computed_value.js`.
 *
 * A value which belongs to the union carries exactly one of these tags, so a
 * consumer which must decide whether an untrusted object is a `ComputedValue`
 * reads the discriminant first and then the member shape behind it.
 * @type {ReadonlySet<string>}
 */

/**
 * Freshness state for a materialized node record.
 * @typedef {'up-to-date' | 'potentially-outdated'} Freshness
 */

/**
 * Record storing the creation and last-modification timestamps of a node.
 * Both timestamps are ISO 8601 strings (e.g. "2026-03-07T10:18:20.735Z").
 * @typedef {object} TimestampRecord
 * @property {string} createdAt - ISO string of when the materialized node identity was first created
 * @property {string} modifiedAt - ISO string of when the materialized node record last changed
 */

/**
 * @typedef {readonly [NodeIdentifier, NodeKeyString][]} IdentifiersKeysMap
 */

/**
 * @typedef {ComputedValue | Freshness | NodeIdentifier[] | TimestampRecord | Version | IdentifiersKeysMap | JournalText} DatabaseStoredValue
 */

/**
 * A database put operation.
 * @template T
 * @typedef {{ type: 'put', sublevel: SimpleSublevel<T, DatabaseKey>, key: DatabaseKey, value: T }} DatabasePutOperation
 */

/**
 * A database delete operation.
 * @template T
 * @typedef {{ type: 'del', sublevel: SimpleSublevel<T, DatabaseKey>, key: DatabaseKey }} DatabaseDelOperation
 */

/**
 * A Journal sublevel write. Journal keys are opaque strings in a namespace of
 * their own, so they are not `DatabaseKey`s and carry their own operation shape.
 * @typedef {{ type: 'put', sublevel: SimpleSublevel<JournalText, JournalKey>, key: JournalKey, value: JournalText }} JournalPutOperation
 */

/**
 * A Journal sublevel removal.
 * @typedef {{ type: 'del', sublevel: SimpleSublevel<JournalText, JournalKey>, key: JournalKey }} JournalDelOperation
 */

/**
 * A key of the Journal sublevel: the canonical name of one retained record, of one
 * node's current value occurrence, or of the Journal's committed-pair metadata.
 *
 * The properties that this class carries are:
 * - The string is a key of the Journal sublevel's own key space and of no other
 *   sublevel's.
 *
 * The proof of those properties is guaranteed by:
 * - This class can only be introduced through these functions:
 *   - `makeJournalRecordKey(author, sequence)`: satisfies the property because it
 *     builds the key from the `record|` family prefix, a Journal author and a
 *     canonical Journal coordinate.
 *   - `makeJournalOccurrenceKey(node)`: satisfies the property because it builds the
 *     key from the `occurrence|` family prefix and a node's canonical semantic key.
 *   - `makeJournalStateKey()`: satisfies the property because it is the single
 *     `state` key of the metadata family.
 *
 * @typedef {JournalKeyClass} JournalKey
 */

/**
 * The canonical current-format text of one retained Journal record, or the JSON
 * text of Journal metadata (committed state or current occurrence).
 *
 * The properties that this class carries are:
 * - The string is text the Journal sublevel persists and the Journal's own
 *   current-format readers accept.
 *
 * The proof of those properties is guaranteed by:
 * - This class can only be introduced through these functions:
 *   - `stringToJournalText(text)`: satisfies the property because the Journal
 *     sublevel only ever receives its argument, and every producer is
 *     `encodeJournalRecord(record)` or `JSON.stringify(...)` of validated state.
 *
 * @typedef {JournalTextClass} JournalText
 */

class JournalTextClass {
    /**
     * @private
     * @type {undefined}
     */
    __brand;
    constructor() {
        if (this.__brand !== undefined) {
            throw new Error("JournalText cannot be instantiated");
        }
    }
}

/**
 * @param {unknown} value
 * @returns {value is JournalText}
 */
function castToJournalTextUnsafe(value) {
    return typeof value === "string";
}

/**
 * Convert a string to JournalText.
 * @param {string} text
 * @returns {JournalText}
 */
function stringToJournalText(text) {
    if (castToJournalTextUnsafe(text)) {
        return text;
    }
    throw new Error("Invalid journal text");
}

/**
 * Whether a value is Journal text.
 *
 * Journal text is a string, so this is the only test the representation admits.
 *
 * @param {unknown} value
 * @returns {value is JournalText}
 */
function isJournalText(value) {
    return typeof value === 'string';
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isJournalTextString(value) {
    return typeof value === "string";
}

/**
 * @param {JournalText} text
 * @returns {string}
 */
function journalTextToString(text) {
    if (isJournalTextString(text)) {
        return text;
    }
    throw new Error("Invalid journal text type");
}

class JournalKeyClass {
    /**
     * @private
     * @type {undefined}
     */
    __brand;
    constructor() {
        if (this.__brand !== undefined) {
            throw new Error("JournalKey cannot be instantiated");
        }
    }
}

/**
 * @param {unknown} value
 * @returns {value is JournalKey}
 */
function castToJournalKeyUnsafe(value) {
    return typeof value === "string";
}

/**
 * Convert a string to a JournalKey.
 * @param {string} journalKey
 * @returns {JournalKey}
 */
function stringToJournalKey(journalKey) {
    if (castToJournalKeyUnsafe(journalKey)) {
        return journalKey;
    }
    throw new Error("Invalid journal key");
}

/**
 * @param {JournalKey} journalKey
 * @returns {string}
 */
function journalKeyToString(journalKey) {
    if (isJournalKeyString(journalKey)) {
        return journalKey;
    }
    throw new Error("Invalid journal key type");
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isJournalKeyString(value) {
    return typeof value === "string";
}

/**
 * @param {unknown} value
 * @returns {value is JournalKey}
 */
function isJournalKey(value) {
    return castToJournalKeyUnsafe(value);
}

/**
 * @template L, K, V
 * @typedef {import('abstract-level').AbstractBatchPutOperation<L, K, V>} AbstractBatchPutOperation
 */

/**
 * @template L, K
 * @typedef {import('abstract-level').AbstractBatchDelOperation<L, K>} AbstractBatchDelOperation
 */

/**
 * A batch operation for the database.
 * @typedef {DatabasePutOperation<ComputedValue> | DatabasePutOperation<Freshness> | DatabasePutOperation<NodeIdentifier[]> | DatabasePutOperation<TimestampRecord> | DatabasePutOperation<Version> | DatabasePutOperation<IdentifiersKeysMap> | DatabaseDelOperation<ComputedValue> | DatabaseDelOperation<Freshness> | DatabaseDelOperation<NodeIdentifier[]> | DatabaseDelOperation<TimestampRecord> | DatabaseDelOperation<Version> | DatabaseDelOperation<IdentifiersKeysMap> | JournalPutOperation | JournalDelOperation} DatabaseBatchOperation
 */

class SchemaPatternClass {
    /**
     * @private
     * @type {undefined}
     */
    __brand;
    constructor() {
        if (this.__brand !== undefined) {
            throw new Error("SchemaPattern cannot be instantiated");
        }
    }
}

/**
 * @param {string} _value
 * @returns {_value is SchemaPattern}
 */
function castToSchemaPattern(_value) {
    return true;
}

/**
 * @param {string} schemaPatternStr
 * @returns {SchemaPattern}
 */
function stringToSchemaPattern(schemaPatternStr) {
    if (castToSchemaPattern(schemaPatternStr)) {
        return schemaPatternStr;
    }
    throw new Error("Invalid schema pattern string");
}

/**
 * @param {SchemaPattern} schemaPattern
 * @returns {string}
 */
function schemaPatternToString(schemaPattern) {
    if (typeof schemaPattern === "string") {
        return schemaPattern;
    }
    throw new Error("Invalid schema pattern type");
}

/**
 * An expression string pattern used in node definitions.
 * @typedef {SchemaPatternClass} SchemaPattern
 */


/**
 * @template F
 * @template K
 * @template V
 * @typedef {import('abstract-level').AbstractLevel<F, K, V>} AbstractLevel
 */

/**
 * @template D
 * @template F
 * @template K
 * @template V
 * @typedef {import('abstract-level').AbstractSublevel<D, F, K, V>} AbstractSublevel
 */

/**
 * @typedef {NodeIdentifier | 'version' | 'identifiers_keys_map' | JournalKey} DatabaseKey
 */

/**
 * @typedef {string | Buffer<ArrayBufferLike> | Uint8Array<ArrayBufferLike>} SublevelFormat
 */

/**
 * @typedef {Level<DatabaseKey, DatabaseStoredValue>} RootLevelType
 */

/**
 * @typedef {AbstractSublevel<RootLevelType, SublevelFormat, DatabaseKey, DatabaseStoredValue>} SchemaSublevelType
 */

/**
 * @typedef {AbstractSublevel<SchemaSublevelType, SublevelFormat, string, Version | IdentifiersKeysMap | number | string>} GlobalSublevelType
 */

/**
 * @template T
 * @template [K=DatabaseKey]
 * @typedef {AbstractSublevel<AbstractSublevel<RootLevelType, SublevelFormat, DatabaseKey, DatabaseStoredValue>, SublevelFormat, K, T>} SimpleSublevel
 */

module.exports = {
    COMPUTED_VALUE_TYPE_TAGS,
    versionToString,
    stringToVersion,
    VersionClass,
    nodeIdentifierToString,
    stringToNodeIdentifier,
    unsafeStringToNodeIdentifier,
    NodeIdentifierClass,
    JournalKeyClass,
    JournalTextClass,
    stringToJournalText,
    journalTextToString,
    isJournalText,
    stringToJournalKey,
    journalKeyToString,
    isJournalKey,
    nodeNameToString,
    stringToNodeName,
    NodeNameClass,
    nodeKeyStringToString,
    stringToNodeKeyString,
    NodeKeyStringClass,
    schemaPatternToString,
    stringToSchemaPattern,
    SchemaPatternClass,
};
