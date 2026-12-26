
const {
    config,
    ontology,
    allEvents,
    deletedEntries,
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
 * @property {import('../../level_database').LevelDatabase} levelDatabase - Which kind of database this installation keeps.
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
 * The entry list itself is no node: `all_events` holds the entries in order, so the
 * interface reads the list from it (`domain_queries.js` `internalGetSortedEvents`).
 * Every value a node computes is written into the Journal, which keeps it forever,
 * so a node holding the list would store the whole list again on each view of it.
 *
 * The `config` node is persisted directly in the incremental graph.
 * `InterfaceClass.setConfig(config)` writes the full config value via the
 * invalidate/recompute path, so recomputes never need to read config from disk.
 * `config`, `ontology` and `diary_most_important_info_summary` are materialized only
 * by setting them: the interface answers a read of one which nobody has set with its
 * default (`user_set_nodes.js`).
 *
 * Graph adjacency:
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
 * `calories(e)` also reads `ontology` without taking it as an input, which its
 * definition declares as a hidden read. A node declares how its computor uses its old
 * value where it uses it only to compare or not at all, so a pull needs no dropped old
 * value for it (`incremental_graph/types.js`, `NodeDef`).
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
            output: "events_count",
            inputs: ["all_events", "deleted_entries"],
            /**
             * Caches the total number of events so consumers can access the
             * count without iterating all events.
             */
            computor: eventsCount.computor,
            oldValueUse: "ignored",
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
            oldValueUse: "ignored",
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "event(e)",
            inputs: ["all_events"],
            computor: event.computor,
            oldValueUse: "compared",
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
            hiddenReads: ["ontology"],
            oldValueUse: "ignored",
            isDeterministic: false,
            hasSideEffects: true,
        },
        {
            output: "transcription(a)",
            inputs: [],
            computor: transcription.makeComputor(capabilities),
            oldValueUse: "ignored",
            isDeterministic: false,
            hasSideEffects: true,
        },
        {
            output: "event_audios_list(e)",
            inputs: ["event(e)"],
            computor: eventAudiosList.makeComputor(capabilities),
            oldValueUse: "ignored",
            isDeterministic: false,
            hasSideEffects: true,
        },
        {
            output: "event_transcription(e, a)",
            inputs: ["event(e)", "transcription(a)"],
            computor: eventTranscription.makeComputor(capabilities),
            oldValueUse: "ignored",
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "entry_description(e)",
            inputs: ["event(e)"],
            computor: entryDescription.computor,
            oldValueUse: "ignored",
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
