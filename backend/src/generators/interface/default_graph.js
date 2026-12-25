
const {
    config,
    ontology,
    allEvents,
    deletedEntries,
    sortedEventsDescending,
    sortedEventsAscending,
    lastEntries,
    firstEntries,
    eventsCount,
    metaEvents,
    eventContext,
    event,
    basicContext,
    calories,
    transcription,
    eventTranscription,
    entryDescription,
    eventAudiosList,
    diarySummary,
} = require("../individual");
const { mergeOfNodeDefs } = require("../incremental_graph");

/**
 * @typedef {object} Capabilities
 * @property {import('../../ai/calories').AICalories} aiCalories - A calories estimation capability.
 * @property {import('../../ai/transcription').AITranscription} aiTranscription - An AI transcription capability.
 * @property {import('../../random/seed').NonDeterministicSeed} seed - A random number generator instance.
 * @property {import('../../logger').Logger} logger - A logger instance.
 * @property {import('../../filesystem/reader').FileReader} reader - A file reader instance.
 * @property {import('../../filesystem/writer').FileWriter} writer - A file writer instance.
 * @property {import('../../filesystem/creator').FileCreator} creator - A file creator instance.
 * @property {import('../../filesystem/checker').FileChecker} checker - A file checker instance.
 * @property {import('../../filesystem/deleter').FileDeleter} deleter - A file deleter instance.
 * @property {import('../../filesystem/copier').FileCopier} copier - A file copier instance.
 * @property {import('../../filesystem/appender').FileAppender} appender - A file appender instance.
 * @property {import('../../filesystem/dirscanner').DirScanner} scanner - A directory scanner instance.
 * @property {import('../../subprocess/command').Command} git - A command instance for Git operations.
 * @property {import('../../environment').Environment} environment - An environment instance.
 * @property {import('../../datetime').Datetime} datetime - Datetime utilities.
 * @property {import('../../sleeper').SleepCapability} sleeper - A sleeper instance.
 * @property {import('../../generators').Interface} interface - The incremental graph interface capability.
 */

/**
 * Creates the default graph definition for the incremental graph.
 *
 * The `all_events` node is persisted directly in the incremental graph. It has
 * a merge rule: `InterfaceClass.mergeEntries(entries)` merges entries into it,
 * and its value is what the rule makes of those merges, ordered by entry date
 * then id, so two devices which add entries while offline both keep theirs.
 *
 * The `deleted_entries` node is persisted directly in the incremental graph.
 * It holds the ids of the entries the user has deleted, and has a merge rule
 * too: deleting an entry merges its id in, restoring it merges the id out.
 * Deleting an entry keeps it in `all_events` and adds its id here; every node
 * that shows entries takes `deleted_entries` as an input and leaves those
 * entries out.
 *
 * The `config` node is persisted directly in the incremental graph.
 * `InterfaceClass.setConfig(config)` writes the full config value via the
 * invalidate/recompute path, so recomputes never need to read config from disk.
 * `config`, `ontology` and `diary_most_important_info_summary` are materialized only
 * by setting them: the interface answers a read of one which nobody has set with its
 * default (`user_set_nodes.js`).
 *
 * Graph adjacency:
 *   all_events, deleted_entries -> sorted_events_descending
 *   sorted_events_descending -> sorted_events_ascending   (O(n) reverse)
 *   sorted_events_descending -> last_entries(n)            (O(1) slice, parameterised by n)
 *   sorted_events_ascending  -> first_entries(n)           (O(1) slice, parameterised by n)
 *   all_events, deleted_entries -> events_count           (O(n) filter)
 *   all_events, deleted_entries -> meta_events
 *   meta_events -> event_context
 *   all_events -> event(e)                                 (deleted entries too)
 *   all_events, deleted_entries -> basic_context(e)
 *   basic_context(e) -> calories(e)
 *   transcription(a)                            [standalone, no graph inputs]
 *   event(e) -> event_audios_list(e)
 *   event_audios_list(e), transcription(a) -> event_transcription(e, a)
 *   event(e) -> entry_description(e)
 *   config                                      [standalone, no graph inputs]
 *   ontology                                    [standalone, no graph inputs]
 *
 * @param {Capabilities} capabilities - Various capabilities that computors use.
 * @param {import('../individual/config/wrapper').ConfigBox} configBox
 * @param {import('../individual/diary_most_important_info_summary/wrapper').DiarySummaryBox} diarySummaryBox
 * @param {import('../individual/ontology/wrapper').OntologyBox} ontologyBox
 * @returns {Array<import('../incremental_graph/types').NodeDef>}
 */
function createDefaultGraphDefinition(capabilities, configBox, diarySummaryBox, ontologyBox) {
    return [
        {
            output: "config",
            inputs: [],
            computor: config.makeComputor(configBox, capabilities),
            isDeterministic: false,
            hasSideEffects: false,
        },
        {
            output: "ontology",
            inputs: [],
            computor: ontology.makeComputor(ontologyBox, capabilities),
            isDeterministic: false,
            hasSideEffects: false,
        },
        {
            output: "all_events",
            inputs: [],
            computor: allEvents.computor,
            merge: allEvents.merge,
            isDeterministic: false,
            hasSideEffects: false,
        },
        {
            output: "deleted_entries",
            inputs: [],
            computor: deletedEntries.computor,
            merge: deletedEntries.merge,
            isDeterministic: false,
            hasSideEffects: false,
        },
        {
            output: "sorted_events_descending",
            inputs: ["all_events", "deleted_entries"],
            /**
             * Sorts all events by date descending (most recent first) using a
             * Schwartzian transform: parse each date string once, sort by the
             * parsed values, then extract the serialized events.  This avoids
             * repeated fromISOString() calls inside the sort comparator.
             */
            computor: sortedEventsDescending.computor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "sorted_events_ascending",
            inputs: ["sorted_events_descending"],
            /**
             * Derives ascending order from the already-sorted descending list
             * with a simple O(n) reverse, avoiding a second O(n log n) sort.
             */
            computor: sortedEventsAscending.computor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "last_entries(n)",
            inputs: ["sorted_events_descending"],
            /**
             * Parameterised cache node: caches the first `n` events from the
             * descending-sorted list (i.e. the most-recent n events).  The
             * binding value `n` is passed at pull time; the iterator always
             * uses n = SORTED_EVENTS_CACHE_SIZE.  A small entry can be read
             * from LevelDB very quickly, enabling the common first-page
             * request to bypass the full sorted list entirely.
             */
            computor: lastEntries.computor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "first_entries(n)",
            inputs: ["sorted_events_ascending"],
            /**
             * Parameterised cache node: caches the first `n` events from the
             * ascending-sorted list (i.e. the oldest n events).  Mirrors
             * last_entries(n) for the ascending-order case.
             */
            computor: firstEntries.computor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "events_count",
            inputs: ["all_events", "deleted_entries"],
            /**
             * Caches the total number of events so consumers can access the
             * count without iterating all events.  Currently used by the
             * event iterator to perform cache boundary checks when serving
             * paginated results.
             */
            computor: eventsCount.computor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "meta_events",
            inputs: ["all_events", "deleted_entries"],
            computor: metaEvents.computor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "event_context",
            inputs: ["meta_events"],
            computor: eventContext.computor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "event(e)",
            inputs: ["all_events"],
            computor: event.computor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "basic_context(e)",
            inputs: ["all_events", "deleted_entries"],
            computor: basicContext.computor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "calories(e)",
            inputs: ["basic_context(e)"],
            computor: calories.makeComputor(capabilities),
            isDeterministic: false,
            hasSideEffects: true,
        },
        {
            output: "transcription(a)",
            inputs: [],
            computor: transcription.makeComputor(capabilities),
            isDeterministic: false,
            hasSideEffects: true,
        },
        {
            output: "event_audios_list(e)",
            inputs: ["event(e)"],
            computor: eventAudiosList.makeComputor(capabilities),
            isDeterministic: false,
            hasSideEffects: true,
        },
        {
            output: "event_transcription(e, a)",
            inputs: ["event(e)", "transcription(a)"],
            computor: eventTranscription.makeComputor(capabilities),
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "entry_description(e)",
            inputs: ["event(e)"],
            computor: entryDescription.computor,
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "diary_most_important_info_summary",
            inputs: [],
            computor: diarySummary.makeComputor(diarySummaryBox),
            isDeterministic: false,
            hasSideEffects: false,
        },
    ];
}

/**
 * The merge rule of each node of the default graph, for an operation on the
 * database which runs no computor (a synchronization, a reset, a restore or a
 * projection rebuild) and so builds the graph's node definitions only for their
 * merge rules.
 * @param {Capabilities} capabilities
 * @returns {import('../incremental_graph').MergeOf}
 */
function defaultGraphMergeOf(capabilities) {
    return mergeOfNodeDefs(createDefaultGraphDefinition(
        capabilities,
        config.makeBox(),
        diarySummary.makeBox(),
        ontology.makeBox()
    ));
}

module.exports = {
    createDefaultGraphDefinition,
    defaultGraphMergeOf,
};
