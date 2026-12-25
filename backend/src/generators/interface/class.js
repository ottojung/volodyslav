/**
 * Interface class for direct database operations.
 */

/** @typedef {import('../../event').Event} Event */
/** @typedef {import('../incremental_graph/database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../incremental_graph').IncrementalGraph} IncrementalGraph */
/** @typedef {import('./types').GeneratorsCapabilities} GeneratorsCapabilities */
/** @typedef {import('../individual/config/wrapper').ConfigBox} ConfigBox */
/** @typedef {import('../individual/ontology/wrapper').OntologyBox} OntologyBox */

const {
    internalEnsureInitialized,
    internalIsInitialized,
    internalRequireInitializedGraph,
    internalSynchronizeDatabase,
} = require("./lifecycle");
const {
    internalGetFreshness,
    internalGetSchemaByHead,
    internalGetSchemas,
    internalGetValue,
    internalListMaterializedNodes,
    internalGetCreationTime,
    internalGetModificationTime,
    internalInvalidateGraphNode,
    internalPullGraphNode,
    internalSetConfig,
    internalSetDiarySummary,
    internalSetOntology,
    internalChangeDeletedEntryIds,
    internalMergeEntries,
} = require("./graph_api");
const {
    internalGetAllEvents,
    internalGetDeletedEntryIds,
    internalGetSortedEvents,
    internalGetEventsCount,
    internalGetBasicContextForEventId,
    internalGetCaloriesForEventId,
    internalGetConfig,
    internalGetDiarySummary,
    internalGetOntology,
    internalGetOntologyDuringPull,
    internalGetEvent,
    internalGetEventBasicContext,
    internalGetEventTranscriptionForAudioPath,
    internalIsTranscribed,
    internalEntryDiaryContent,
} = require("./domain_queries");

/** Interface that encapsulates incremental-graph operations. */
class InterfaceClass {
    /**
     * Lazy getter for the capabilities object, captured at construction time.
     * @type {() => GeneratorsCapabilities}
     */
    _getCapabilities;

    /**
     * The live incremental graph, available after ensureInitialized().
     * @type {IncrementalGraph | null}
     */
    _incrementalGraph;

    /**
     * The currently open root database, available after ensureInitialized().
     * @type {RootDatabase | null}
     */
    _database;

    /**
     * Boxed config captured by the config computor.
     * @type {ConfigBox | null}
     */
    _configBox;

    /**
     * Boxed diary summary.
     * @type {import('../individual/diary_most_important_info_summary/wrapper').DiarySummaryBox | null}
     */
    _diarySummaryBox;

    /**
     * Boxed ontology captured by the ontology computor.
     * @type {OntologyBox | null}
     */
    _ontologyBox;

    /**
     * @constructor
     * @param {() => GeneratorsCapabilities} getCapabilities - Lazy getter for capabilities
     */
    constructor(getCapabilities) {
        this._getCapabilities = getCapabilities;
        this._incrementalGraph = null;
        this._database = null;
        this._configBox = null;
        this._diarySummaryBox = null;
        this._ontologyBox = null;
    }

    /**
     * @returns {boolean}
     */
    isInitialized() {
        return internalIsInitialized(this);
    }

    /** @returns {IncrementalGraph} */
    _requireInitializedGraph() {
        return internalRequireInitializedGraph(this);
    }

    /** @returns {Promise<IncrementalGraph>} */
    async ensureInitialized() {
        return await internalEnsureInitialized(this);
    }

    /** @param {{ resetToHostname?: string }} [options] */
    async synchronizeDatabase(options) {
        await internalSynchronizeDatabase(this, options);
    }

    /**
     * Merge entries into `all_events`: each entry is added, or replaces the entry
     * with its id. Entries already held unchanged are left alone.
     * @param {Array<Event>} entries
     * @returns {Promise<void>}
     */
    async mergeEntries(entries) {
        await internalMergeEntries(this, entries);
    }

    /**
     * @param {import('../../config/structure').Config | null} config
     * @returns {Promise<void>}
     */
    async setConfig(config) {
        await internalSetConfig(this, config);
    }

    /**
     * @param {import('../incremental_graph/database/types').DiaryMostImportantInfoSummaryEntry} value
     * @returns {Promise<void>}
     */
    async setDiarySummary(value) {
        await internalSetDiarySummary(this, value);
    }

    /**
     * @returns {Promise<import('../incremental_graph/database/types').DiaryMostImportantInfoSummaryEntry>}
     */
    async getDiarySummary() {
        return await internalGetDiarySummary(this);
    }

    /**
     * @param {import('../../ontology/structure').Ontology | null} ontology
     * @returns {Promise<void>}
     */
    async setOntology(ontology) {
        await internalSetOntology(this, ontology);
    }

    /**
     * @returns {Promise<import('../../ontology/structure').Ontology>}
     */
    async getOntology() {
        return await internalGetOntology(this);
    }

    /**
     * The ontology, for a computor. Computors run inside a pull and must not call
     * any other method of the interface: those wait for a synchronization, which
     * itself waits for the pull.
     * @returns {Promise<import('../../ontology/structure').Ontology>}
     */
    async getOntologyDuringPull() {
        return await internalGetOntologyDuringPull(this);
    }

    /**
     * @returns {Array<import('../incremental_graph/types').CompiledNode>}
     */
    getSchemas() {
        return internalGetSchemas(this);
    }

    /**
     * @param {string} head
     * @returns {import('../incremental_graph/types').CompiledNode | null}
     */
    getSchemaByHead(head) {
        return internalGetSchemaByHead(this, head);
    }

    /**
     * @returns {Promise<Array<[string, Array<import('../incremental_graph/types').ConstValue>]>>}
     */
    async listMaterializedNodes() {
        return await internalListMaterializedNodes(this);
    }

    /**
     * @param {string} head
     * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
     * @returns {Promise<import('../incremental_graph/types').FreshnessStatus>}
     */
    async getFreshness(head, args = []) {
        return await internalGetFreshness(this, head, args);
    }

    /**
     * @param {string} head
     * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
     * @returns {Promise<import('../incremental_graph/types').ComputedValue | undefined>}
     */
    async getValue(head, args = []) {
        return await internalGetValue(this, head, args);
    }

    /**
     * Pulls one concrete graph node for the graph API.
     * @param {string} head
     * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
     * @returns {Promise<import('../incremental_graph/types').ComputedValue>}
     */
    async pullGraphNode(head, args = []) {
        return await internalPullGraphNode(this, head, args);
    }

    /**
     * Invalidates one concrete graph node for the graph API.
     * @param {string} head
     * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
     * @returns {Promise<void>}
     */
    async invalidateGraphNode(head, args = []) {
        return await internalInvalidateGraphNode(this, head, args);
    }

    /**
     * @param {string} head
     * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
     * @returns {Promise<import('../../datetime').DateTime>}
     */
    async getCreationTime(head, args = []) {
        return await internalGetCreationTime(this, head, args);
    }

    /**
     * @param {string} head
     * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
     * @returns {Promise<import('../../datetime').DateTime>}
     */
    async getModificationTime(head, args = []) {
        return await internalGetModificationTime(this, head, args);
    }

    /**
     * Returns the current configuration from the incremental graph.
     * Reads from the cached `config` graph node instead of performing a
     * full gitstore transaction, making reads significantly faster.
     * @returns {Promise<import('../../config/structure').Config | null>}
     */
    async getConfig() {
        return await internalGetConfig(this);
    }

    /**
     * Returns an async iterator over events in sorted date order.
     *
     * The first up to SORTED_EVENTS_CACHE_SIZE events are yielded from a small
     * dedicated cache node (`last_entries(n)` for descending, `first_entries(n)`
     * for ascending; both pulled with n = SORTED_EVENTS_CACHE_SIZE) which can
     * be read from LevelDB much faster than the full sorted list.  Only if more
     * events exist does the iterator fall through to the complete
     * `sorted_events_descending` / `sorted_events_ascending` node.
     *
     * Events are deserialized lazily — one at a time as the caller advances the
     * iterator — so callers that stop early (e.g. after collecting a single
     * page) never pay to deserialize entries they will not use.
     *
     * @param {'dateAscending'|'dateDescending'} order
     * @returns {AsyncGenerator<Event>}
     */
    async* getSortedEvents(order) {
        yield* internalGetSortedEvents(this, order);
    }

    /**
     * Returns the total number of events from the cached `events_count` graph
     * node.  This is O(1) and does not require iterating all events.
     * @returns {Promise<number>}
     */
    async getEventsCount() {
        return await internalGetEventsCount(this);
    }

    /**
     * Returns all events from the incremental graph, deleted ones included.
     * Reads from the cached `all_events` graph node instead of performing a
     * full gitstore transaction, making reads significantly faster.
     * @returns {Promise<Array<Event>>}
     */
    async getAllEvents() {
        return await internalGetAllEvents(this);
    }

    /**
     * Returns the ids of the entries the user has deleted. A deleted entry stays
     * in `getAllEvents()`; the sorted views and the count leave it out.
     * @returns {Promise<Array<string>>}
     */
    async getDeletedEntryIds() {
        return await internalGetDeletedEntryIds(this);
    }

    /**
     * Change the set of deleted entry ids: add `deletedIds`, remove `restoredIds`.
     * @param {Array<string>} deletedIds
     * @param {Array<string>} restoredIds
     * @returns {Promise<void>}
     */
    async changeDeletedEntryIds(deletedIds, restoredIds) {
        await internalChangeDeletedEntryIds(this, deletedIds, restoredIds);
    }

    /**
     * Returns a single event by its ID from the incremental graph, or null if
     * no event with that ID exists.
     * @param {string} eventId
     * @returns {Promise<Event | null>}
     */
    async getEvent(eventId) {
        return await internalGetEvent(this, eventId);
    }

    /**
     * @param {string} eventId
     * @returns {Promise<import('../incremental_graph/database/types').BasicContextEntry>}
     */
    async getBasicContextForEventId(eventId) {
        return await internalGetBasicContextForEventId(this, eventId);
    }

    /**
     * @param {string} eventId
     * @returns {Promise<import('../incremental_graph/database/types').CaloriesEntry>}
     */
    async getCaloriesForEventId(eventId) {
        return await internalGetCaloriesForEventId(this, eventId);
    }

    /**
     * @param {string} eventId
     * @param {string} audioPath - Audio path relative to the assets root
     * @returns {Promise<import('../incremental_graph/database/types').EventTranscriptionEntry>}
     */
    async getEventTranscriptionForAudioPath(eventId, audioPath) {
        return await internalGetEventTranscriptionForAudioPath(
            this,
            eventId,
            audioPath
        );
    }

    /**
     * @param {Event} event
     * @returns {Promise<Array<Event>>}
     */
    async getEventBasicContext(event) {
        return await internalGetEventBasicContext(this, event);
    }

    /**
     * Returns true when the event has at least one materialized transcription,
     * or when it has no audio files at all (nothing to transcribe).
     * Used by the diary-summary pipeline to avoid triggering new AI calls.
     * @param {string} eventId
     * @returns {Promise<boolean>}
     */
    async isTranscribed(eventId) {
        return await internalIsTranscribed(this, eventId);
    }

    /**
     * Returns the combined diary content for a given entry.
     * Pulls the typed description from `entry_description(e)` and the
     * transcribed audio recording from already-materialized `event_transcription(e, a)` nodes.
     * Never triggers new AI transcription calls.
     * @param {string} eventId
     * @returns {Promise<{ typedText: string | undefined, transcribedAudioRecording: string | undefined }>}
     */
    async entryDiaryContent(eventId) {
        return await internalEntryDiaryContent(this, eventId);
    }
}

/** @param {() => GeneratorsCapabilities} getCapabilities */
function makeInterface(getCapabilities) {
    return new InterfaceClass(getCapabilities);
}

/**
 * @param {unknown} object
 * @returns {object is InterfaceClass}
 */
function isInterface(object) {
    return object instanceof InterfaceClass;
}

/** @typedef {InterfaceClass} Interface */

module.exports = {
    makeInterface,
    isInterface,
};
