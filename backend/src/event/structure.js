const { serialize, deserialize, tryDeserialize, tryValidateEvent } = require('./serialization');
const { fromISOString, isDateTime } = require('../datetime');
const {
    isTryDeserializeError,
    isMissingFieldError,
    isInvalidTypeError,
    isInvalidValueError,
    isInvalidStructureError,
    isNestedFieldError,
    isUnrecognizedFieldError,
} = require('./errors');

/**
 * @typedef Modifiers
 * @type {Record<string, string>}
 */

/** @typedef {import('../creator').Creator} Creator */

/**
 * @typedef Event
 * @type {Object}
 * @property {import('./id').EventId} id - Unique identifier for the event.
 * @property {import('../datetime').DateTime} date - The date of the event.
 * @property {string} original - The original input of the event.
 * @property {string} input - The processed input of the event.
 * @property {Creator} creator - Who created the event.
 */

/**
 * @typedef SerializedEvent
 * @type {Object}
 * @property {string} id - Unique identifier for the event.
 * @property {string} date - The date of the event.
 * @property {string} original - The original input of the event.
 * @property {string} input - The processed input of the event.
 * @property {Creator} creator - Who created the event.
 */

/**
 * The text of an event date: its local time with milliseconds and its offset.
 *
 * A live event holds a `DateTime`. An event inside a stored graph value, such as
 * `meta_events`, holds the persisted form of that `DateTime`, an object whose
 * `_luxonDateTime` is the ISO text Luxon wrote for it (`computed_value.js`
 * `DATE_TIME`). Both give the same text for the same date.
 * @param {unknown} date
 * @returns {string | undefined} undefined for a value which is neither form
 */
function dateTextOf(date) {
    if (isDateTime(date)) {
        return date.toISOString();
    }
    if (typeof date === "object" && date !== null && "_luxonDateTime" in date && typeof date._luxonDateTime === "string") {
        const parsed = fromISOString(date._luxonDateTime);
        return parsed.isValid ? parsed.toISOString() : undefined;
    }
    return undefined;
}

/**
 * Are two event dates the same date? They are when they are the same local time
 * at the same offset: the same instant written with another offset is another
 * date, because the event shows its local time. Comparing the objects themselves
 * would make an event read again from storage differ from itself, and a live
 * event differ from the same event inside a stored value.
 * @param {unknown} date1
 * @param {unknown} date2
 * @returns {boolean}
 */
function sameDate(date1, date2) {
    if (date1 === date2) {
        return true;
    }
    const text1 = dateTextOf(date1);
    return text1 !== undefined && text1 === dateTextOf(date2);
}

/**
 * Checks if two events are equal by comparing all their properties.
 * @param {Event} event1 - First event
 * @param {Event} event2 - Second event
 * @returns {boolean} True if events are equal
 */
function equal(event1, event2) {
   return (
        event1.id.identifier === event2.id.identifier &&
        sameDate(event1.date, event2.date) &&
        event1.original === event2.original &&
        event1.input === event2.input &&
        JSON.stringify(event1.creator) === JSON.stringify(event2.creator)
    );
}

module.exports = {
    serialize,
    deserialize,
    tryDeserialize,
    tryValidateEvent,
    isTryDeserializeError,
    isMissingFieldError,
    isInvalidTypeError,
    isInvalidValueError,
    isInvalidStructureError,
    isNestedFieldError,
    isUnrecognizedFieldError,
    equal,
};
