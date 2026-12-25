/**
 * Individual generators module.
 * Provides generators that compute individual derived data.
 */

const config = require('./config');
const ontology = require('./ontology');
const allEvents = require('./all_events');
const deletedEntries = require('./deleted_entries');
const eventsCount = require('./events_count');
const metaEvents = require('./meta_events');
const eventContext = require('./event_context');
const event = require('./event');
const basicContext = require('./basic_context');
const calories = require('./calories');
const transcription = require('./transcription');
const eventTranscription = require('./event_transcription');
const entryDescription = require('./entry_description');
const diarySummary = require('./diary_most_important_info_summary');

const eventAudiosList = require('./event_audios_list');

module.exports = {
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
};
