/**
 * Domain-specific query helpers for the generators interface.
 */

/** @typedef {import('../../event').Event} Event */
/** @typedef {import('../../event').SerializedEvent} SerializedEvent */
/** @typedef {import('../incremental_graph/database/types').CaloriesEntry} CaloriesEntry */
/** @typedef {import('../incremental_graph/database/types').EventTranscriptionEntry} EventTranscriptionEntry */
/** @typedef {import('../incremental_graph').IncrementalGraph} IncrementalGraph */
/** @typedef {import('./types').GeneratorsCapabilities} GeneratorsCapabilities */

/**
 * @typedef {object} InterfaceQueryAccess
 * @property {() => GeneratorsCapabilities} _getCapabilities
 * @property {() => Promise<IncrementalGraph>} ensureInitialized
 * @property {() => IncrementalGraph} _requireInitializedGraph
 */

const { deletedEntries, event: { isEventNotFoundError } } = require('../individual');
const { deserialize } = require('../../event');
const { withGraph } = require('./graph_access');
const { defaultOfNeverSetNode } = require('./user_set_nodes');

/**
 * Pull one node of the interface's open graph. A node which only a user sets and
 * nobody has set gives its default and stays unmaterialized.
 * @param {InterfaceQueryAccess} interfaceInstance
 * @param {string} head
 * @param {Array<import('../incremental_graph/types').ConstValue>} [args]
 * @returns {Promise<import('../incremental_graph/types').ComputedValue>}
 */
async function pullNode(interfaceInstance, head, args = []) {
    return await withGraph(interfaceInstance, async (graph) =>
        await defaultOfNeverSetNode(graph, head, args) ?? await graph.pull(head, args)
    );
}

/**
 * @param {InterfaceQueryAccess} interfaceInstance
 * @param {string} eventId
 * @returns {Promise<CaloriesEntry>}
 */
async function internalGetCaloriesForEventId(interfaceInstance, eventId) {
    const result = await pullNode(interfaceInstance, "calories", [eventId]);
    if (result.type !== "calories") {
        throw new Error(`Expected calories entry but got type: ${result.type}`);
    }
    return result;
}

/**
 * @param {InterfaceQueryAccess} interfaceInstance
 * @param {string} eventId
 * @param {string} audioPath
 * @returns {Promise<EventTranscriptionEntry>}
 */
async function internalGetEventTranscriptionForAudioPath(
    interfaceInstance,
    eventId,
    audioPath
) {
    const result = await pullNode(interfaceInstance, "event_transcription", [eventId, audioPath]);
    if (result.type !== "event_transcription") {
        throw new Error(
            `Expected event_transcription entry but got type: ${result.type}`
        );
    }
    return result;
}

/**
 * @param {InterfaceQueryAccess} interfaceInstance
 * @param {string} eventId
 * @returns {Promise<import('../incremental_graph/database/types').BasicContextEntry>}
 */
async function internalGetBasicContextForEventId(interfaceInstance, eventId) {
    const result = await pullNode(interfaceInstance, "basic_context", [eventId]);
    if (result.type !== "basic_context") {
        throw new Error(`Expected basic_context entry but got type: ${result.type}`);
    }
    return result;
}

/**
 * @param {InterfaceQueryAccess} interfaceInstance
 * @param {Event} event
 * @returns {Promise<Array<Event>>}
 */
async function internalGetEventBasicContext(interfaceInstance, event) {
    const eventContextEntry = await pullNode(interfaceInstance, "event_context");

    if (!eventContextEntry || eventContextEntry.type !== "event_context") {
        return [event];
    }

    const eventIdStr = event.id.identifier;
    const contextEntry = eventContextEntry.contexts.find(
        (context) => context.eventId === eventIdStr
    );

    if (!contextEntry) {
        return [event];
    }

    return contextEntry.context;
}

/**
 * @param {InterfaceQueryAccess} interfaceInstance
 * @returns {Promise<import('../../config/structure').Config | null>}
 */
async function internalGetConfig(interfaceInstance) {
    const result = await pullNode(interfaceInstance, "config");
    if (result.type !== "config") {
        throw new Error(`Expected config entry but got type: ${result.type}`);
    }
    return result.config;
}

/**
 * Returns the current diary summary from the incremental graph.
 * @param {InterfaceQueryAccess} interfaceInstance
 * @returns {Promise<import('../incremental_graph/database/types').DiaryMostImportantInfoSummaryEntry>}
 */
async function internalGetDiarySummary(interfaceInstance) {
    const result = await pullNode(interfaceInstance, "diary_most_important_info_summary");
    if (result.type !== "diary_most_important_info_summary") {
        throw new Error(`Expected diary_most_important_info_summary entry but got type: ${result.type}`);
    }
    return result;
}

/**
 * @param {InterfaceQueryAccess} interfaceInstance
 * @returns {Promise<import('../../ontology/structure').Ontology>}
 */
async function internalGetOntology(interfaceInstance) {
    const result = await pullNode(interfaceInstance, "ontology");
    if (result.type !== "ontology") {
        throw new Error(`Expected ontology entry but got type: ${result.type}`);
    }
    return result.ontology;
}

/**
 * Reads the ontology for a computor, which runs inside a pull: the pull holds the
 * graph and its locks, so the value is read without acquiring them again.
 * @param {InterfaceQueryAccess} interfaceInstance
 * @returns {Promise<import('../../ontology/structure').Ontology>}
 */
async function internalGetOntologyDuringPull(interfaceInstance) {
    const graph = interfaceInstance._requireInitializedGraph();
    const value = await graph.unsafeGetValue("ontology") ?? await defaultOfNeverSetNode(graph, "ontology", []);
    if (value === undefined || value.type !== "ontology") {
        throw new Error(`Expected ontology entry but got type: ${value?.type}`);
    }
    return value.ontology;
}

/**
 * Compare two entries by the text of their dates: by the clock time each entry
 * shows, in the time zone it was made in.
 * @param {SerializedEvent} left
 * @param {SerializedEvent} right
 * @returns {number}
 */
function compareShownDates(left, right) {
    if (left.date === right.date) {
        return 0;
    }
    return left.date < right.date ? -1 : 1;
}

/**
 * Returns an async iterator over the entries which are not deleted, by the date
 * they show, then id.
 *
 * The list is read from `all_events` and `deleted_entries` each time and is kept
 * nowhere else: the Journal keeps every value a node computes, so a node holding the
 * list would write all of it again after each change. `all_events` already holds its
 * entries by instant, then id (`individual/all_events/merge.js`), so the sort finds
 * them in order, but for entries made in different time zones close to each other.
 *
 * Each event is deserialized only when the caller advances the iterator, so a
 * caller which takes one page does not pay for the rest.
 *
 * @param {InterfaceQueryAccess} interfaceInstance
 * @param {'dateAscending'|'dateDescending'} order
 * @returns {AsyncGenerator<Event>}
 */
async function* internalGetSortedEvents(interfaceInstance, order) {
    if (order !== "dateAscending" && order !== "dateDescending") {
        throw new Error(
            `internalGetSortedEvents: unsupported order value: ${JSON.stringify(order)}. ` +
            `Expected 'dateAscending' or 'dateDescending'.`
        );
    }

    const shown = await withGraph(interfaceInstance, async (graph) => {
        const allEvents = await graph.pull("all_events");
        if (allEvents.type !== "all_events") {
            throw new Error(`Expected all_events entry but got type: ${allEvents.type}`);
        }
        const deletedIds = deletedEntries.deletedIdsOf(await graph.pull("deleted_entries"), "getSortedEvents");
        // Sorted in a copy: the list belongs to the graph's stored value.
        return [...deletedEntries.visibleEvents(allEvents.events, deletedIds)].sort(compareShownDates);
    });
    if (order === "dateDescending") {
        shown.reverse();
    }
    for (const serialized of shown) {
        yield deserialize(serialized);
    }
}

/**
 * Returns the total number of events from the cached `events_count` graph
 * node.  This is O(1) and does not require iterating all events.
 *
 * @param {InterfaceQueryAccess} interfaceInstance
 * @returns {Promise<number>}
 */
async function internalGetEventsCount(interfaceInstance) {
    const result = await pullNode(interfaceInstance, "events_count");
    if (result.type !== "events_count") {
        throw new Error(`Expected events_count entry but got type: ${result.type}`);
    }
    return result.count;
}

/**
 * @param {InterfaceQueryAccess} interfaceInstance
 * @returns {Promise<Array<Event>>}
 */
async function internalGetAllEvents(interfaceInstance) {
    const result = await pullNode(interfaceInstance, "all_events");
    if (result.type !== "all_events") {
        throw new Error(`Expected all_events entry but got type: ${result.type}`);
    }
    return result.events.map(deserialize);
}

/**
 * The ids of the entries the user has deleted.
 * @param {InterfaceQueryAccess} interfaceInstance
 * @returns {Promise<Array<string>>}
 */
async function internalGetDeletedEntryIds(interfaceInstance) {
    const result = await pullNode(interfaceInstance, "deleted_entries");
    if (result.type !== "deleted_entries") {
        throw new Error(`Expected deleted_entries entry but got type: ${result.type}`);
    }
    return result.ids;
}

/**
 * @param {InterfaceQueryAccess} interfaceInstance
 * @param {string} eventId
 * @returns {Promise<Event | null>}
 */
async function internalGetEvent(interfaceInstance, eventId) {
    try {
        const result = await pullNode(interfaceInstance, "event", [eventId]);
        if (result.type !== "event") {
            throw new Error(`Expected event entry but got type: ${result.type}`);
        }
        return deserialize(result.value);
    } catch (error) {
        if (isEventNotFoundError(error)) {
            return null;
        }
        throw error;
    }
}

/**
 * Returns true when the event with the given ID has at least one materialized
 * transcription, or when it has no audio files at all (in which case there is
 * nothing to transcribe and the entry is ready to be summarized).
 *
 * This is used by the diary-summary pipeline to decide whether to include an
 * entry without triggering new AI transcription calls.
 *
 * @param {InterfaceQueryAccess} interfaceInstance
 * @param {string} eventId
 * @returns {Promise<boolean>}
 */
async function internalIsTranscribed(interfaceInstance, eventId) {
    return await withGraph(interfaceInstance, async (graph) => {
        // The list the graph holds is used as it is, up to date or not: it is not up to
        // date after any change of the entry list, and bringing it up to date would
        // write into the Journal for every recording nobody has had transcribed, on
        // every run of the pipeline. What decides here, the transcriptions, is current,
        // and an entry which passes has its list brought up to date with its content.
        const audioListResult = await graph.getValue("event_audios_list", [eventId])
            ?? await graph.pull("event_audios_list", [eventId]);
        if (audioListResult.type !== "event_audios_list") {
            throw new Error(`Expected event_audios_list entry but got type: ${audioListResult.type}`);
        }

        // No audio files: nothing to transcribe, entry is ready.
        if (audioListResult.audioPaths.length === 0) {
            return true;
        }

        // At least one audio path must have an up-to-date transcription.
        for (const audioPath of audioListResult.audioPaths) {
            const freshness = await graph.getFreshness("transcription", [audioPath]);
            if (freshness === "up-to-date") {
                return true;
            }
        }

        return false;
    });
}

/**
 * Returns the combined diary content for a given entry.
 *
 * Pulls `entry_description(e)` for the typed text and, for each audio that
 * already has a materialized `transcription(a)`, pulls
 * `event_transcription(e, a)` for the transcribed audio recording text.
 *
 * Audio files whose transcription is not up-to-date are skipped so that this
 * method never triggers new AI transcription calls.
 *
 * @param {InterfaceQueryAccess} interfaceInstance
 * @param {string} eventId
 * @returns {Promise<{ typedText: string | undefined, transcribedAudioRecording: string | undefined }>}
 */
async function internalEntryDiaryContent(interfaceInstance, eventId) {
    return await withGraph(interfaceInstance, async (graph) => {
        // Pull the typed description.
        const descriptionResult = await graph.pull("entry_description", [eventId]);
        if (descriptionResult.type !== "entry_description") {
            throw new Error(`Expected entry_description entry but got type: ${descriptionResult.type}`);
        }
        const typedText = descriptionResult.description;

        // Pull materialized transcriptions, combining multiple into one string.
        const audioListResult = await graph.pull("event_audios_list", [eventId]);
        if (audioListResult.type !== "event_audios_list") {
            throw new Error(`Expected event_audios_list entry but got type: ${audioListResult.type}`);
        }

        /** @type {string[]} */
        const transcribedParts = [];
        for (const audioPath of audioListResult.audioPaths) {
            const freshness = await graph.getFreshness("transcription", [audioPath]);
            if (freshness !== "up-to-date") {
                continue;
            }
            const transcriptionResult = await graph.pull("event_transcription", [eventId, audioPath]);
            if (transcriptionResult.type !== "event_transcription") {
                continue;
            }
            const { transcription } = transcriptionResult;
            if (!("message" in transcription) && transcription.text && transcription.text.trim() !== "") {
                transcribedParts.push(transcription.text);
            }
        }

        const transcribedAudioRecording = transcribedParts.length > 0
            ? transcribedParts.join("\n")
            : undefined;

        return { typedText, transcribedAudioRecording };
    });
}

module.exports = {
    pullNode,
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
};
