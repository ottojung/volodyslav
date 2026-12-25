/**
 * Compute the basic context for an event ID from all_events.
 */

const { deserialize } = require("../../../event");
const { getEventBasicContext } = require("../../event_context");
const { makeUnchanged } = require("../../incremental_graph");
const { getSerializedEventForIdOrThrow } = require("../event");

/** @typedef {import('../../../event').SerializedEvent} SerializedEvent */
/** @typedef {import('../../incremental_graph/database/types').BasicContextEntry} BasicContextEntry */
/** @typedef {import('../../incremental_graph/unchanged').Unchanged} Unchanged */

/**
 * Do two lists hold the same entries, each as many times, whatever their order?
 *
 * The context is a set of entries; its order follows `all_events`, which a
 * database written before it had merge records stored in the order entries were added
 * and which is now ordered by date. A context whose entries only changed order is
 * the same context, so it keeps its value and the nodes computed from it, such as
 * the AI calorie estimate, are revalidated rather than computed again.
 * @param {ReadonlyArray<SerializedEvent>} left
 * @param {ReadonlyArray<SerializedEvent>} right
 * @returns {boolean}
 */
function sameEventsInAnyOrder(left, right) {
    if (left.length !== right.length) {
        return false;
    }
    const spelled = (/** @type {ReadonlyArray<SerializedEvent>} */ events) =>
        events.map((event) => JSON.stringify(event)).sort();
    const leftSpelled = spelled(left);
    const rightSpelled = spelled(right);
    return leftSpelled.every((text, index) => text === rightSpelled[index]);
}

/**
 * @param {string} eventId
 * @param {Array<SerializedEvent>} serializedEvents
 * @returns {BasicContextEntry}
 */
function basicContextOf(eventId, serializedEvents) {
    const serializedEvent = getSerializedEventForIdOrThrow(eventId, serializedEvents);
    const allEvents = serializedEvents.map(deserialize);
    const event = allEvents.find(
        (candidate) => candidate.id.identifier === serializedEvent.id
    );
    if (event === undefined) {
        throw new Error(`Event with ID ${serializedEvent.id} not found in all_events`);
    }

    const contextEvents = getEventBasicContext(allEvents, event);
    const contextEventIds = new Set(
        contextEvents.map((candidate) => candidate.id.identifier)
    );
    const contextSerializedEvents = serializedEvents.filter((candidate) =>
        contextEventIds.has(candidate.id)
    );

    return {
        type: "basic_context",
        eventId: eventId,
        events: contextSerializedEvents,
    };
}

/**
 * @param {string} eventId
 * @param {BasicContextEntry | undefined} oldValue
 * @param {Array<SerializedEvent>} serializedEvents
 * @returns {BasicContextEntry | Unchanged}
 */
function computeBasicContextForEventId(eventId, oldValue, serializedEvents) {
    const context = basicContextOf(eventId, serializedEvents);
    return oldValue !== undefined && sameEventsInAnyOrder(oldValue.events, context.events)
        ? makeUnchanged()
        : context;
}

module.exports = {
    basicContextOf,
    computeBasicContextForEventId,
};
