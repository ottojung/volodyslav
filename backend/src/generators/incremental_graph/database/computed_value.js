/**
 * Runtime validation of the `ComputedValue` union.
 *
 * The union and its eighteen member typedefs are declared in `./types.js`. This
 * module is the executable form of that declaration: one closed shape per union
 * member, keyed by the member's `type` discriminant. The discriminant set is
 * derived from these shapes, so a tag can never exist without the member shape
 * behind it and a member shape can never exist without its tag.
 *
 * A shape declares every representation of its member which the repository
 * produces, because the graph checks a value in two of them: the live value a
 * computor returned, and the value parsed back out of persisted text, which is
 * what a value arriving from the Journal is. Declaring one representation of a
 * nominal member, or of a member whose declared type admits `undefined`, would
 * reject half of the values the repository itself produces.
 *
 * The Journal holds a node value as opaque JSON and never checks its shape. The
 * graph checks it where a value enters the graph: a computor's result
 * (`../recompute.js`), a migration's rewritten value (`../migration_codec.js`),
 * and every value a Journal projection lowers into a replica's `values` sublevel
 * — on synchronization, reset, bootstrap, rebuild and recovery
 * (`requireComputedValue`). A merge node's value is what its rule makes of
 * changes the rule itself checks. Nothing downstream re-validates a value, so a value
 * whose inner member does not match its declared union member would be consumed
 * as the real value it claims to be; that is why each of these entries checks it.
 */

/** @typedef {import('./types').ComputedValue} ComputedValue */

const { DateTime } = require("luxon");
const { isEventId } = require("../../../event").id;
const { isDateTime } = require("../../../datetime");

/** @typedef {import("./shape").Shape} Shape */

const {
    arrayOfShape,
    closedObjectShape,
    constantShape,
    isPlainRecord,
    nullableShape,
    numberShape,
    oneOfShape,
    openObjectShape,
    stringOrUndefinedShape,
    stringRecordShape,
    stringShape,
} = require("./shape");

/**
 * The shape of a member which is a nominal value of a declared class. The
 * `instanceof` check is what makes the value the nominal type the typedef names;
 * the closed object check behind it states the members that type declares, so a
 * member which is not one of them is still rejected rather than carried.
 * @param {(value: unknown) => boolean} isInstance
 * @param {string} label
 * @param {Shape} [members]
 * @returns {Shape}
 */
function nominalShape(isInstance, label, members) {
    return (value, path) => {
        if (!isInstance(value)) {
            return `${path} must be ${label}`;
        }
        return members === undefined ? undefined : members(value, path);
    };
}

/** @type {Shape} */
function luxonDateTimeShape(value, path) {
    return DateTime.isDateTime(value) ? undefined : `${path} must be a Luxon date and time`;
}

/**
 * An entry as it is stored. It must have what listing and merging the entries need,
 * a text id and a text date, and whatever else it has is kept as it is.
 *
 * Entries are the user's data and are as old as the application: earlier releases
 * wrote creators without a `hostname`, and entries with the members `type`,
 * `description` and `modifiers`, and every release reads the entries it holds without
 * checking them. So an entry is checked in full only when it is added
 * (`event/serialization.js` `tryValidateEvent`), and an older one never makes the
 * graph refuse the list which holds it, or a value computed from it.
 */
const SERIALIZED_EVENT = openObjectShape({
    id: stringShape,
    date: stringShape,
});

/**
 * An `EventId` in the two representations the graph checks. The live
 * value is the nominal `EventId` its typedef names, carrying `identifier` and the
 * brand member which makes the type nominal. The persisted value is what
 * `JSON.stringify` writes for it, which is the `identifier` alone: the brand
 * member's value is `undefined`, so no member is written for it.
 */
const EVENT_ID = oneOfShape([
    nominalShape(
        isEventId,
        "an EventId",
        closedObjectShape({
            identifier: stringShape,
            __brand: constantShape(undefined),
        })
    ),
    closedObjectShape({ identifier: stringShape }),
]);

/**
 * A `DateTime` in the two representations the graph checks, for the
 * same reason as `EVENT_ID`: live it is the nominal `DateTime` wrapping a Luxon
 * date and time, and persisted it is the one ISO instant string that Luxon
 * writes for that wrapper.
 */
const DATE_TIME = oneOfShape([
    nominalShape(
        isDateTime,
        "a DateTime",
        closedObjectShape({
            __brand: constantShape(undefined),
            _luxonDateTime: luxonDateTimeShape,
        })
    ),
    closedObjectShape({ _luxonDateTime: stringShape }),
]);

/**
 * A live `Event` as it stands inside a computed value: its identifier and its
 * date are the nominal objects the `Event` typedef at `../../../event/structure`
 * declares, so a computor which returns a deserialized event is inside its
 * rights, and the persisted form of the same event is accepted beside it because
 * the graph checks that form too when a projection lowers a persisted payload.
 * Like `SERIALIZED_EVENT`, it keeps whatever else the entry has.
 */
const EVENT = openObjectShape({
    id: EVENT_ID,
    date: DATE_TIME,
});

const META_EVENT = closedObjectShape({
    action: constantShape("add"),
    event: EVENT,
});

const META_EVENT_DELETE = closedObjectShape({
    action: constantShape("delete"),
    event: EVENT,
});

const META_EVENT_EDIT = closedObjectShape({
    action: constantShape("edit"),
    event: EVENT,
});

const CONTEXT_ENTRY = closedObjectShape({
    eventId: stringShape,
    context: arrayOfShape(EVENT),
});

/**
 * A transcription must have its text. Who made it is kept as it is, because a
 * transcription is an expensive AI result, and the first ones (March 2026) name a
 * creator without a `hostname`.
 */
const TRANSCRIPTION = openObjectShape({
    text: stringShape,
});

const TRANSCRIPTION_ERROR = closedObjectShape({
    message: stringShape,
});

const TRANSCRIPTION_RESULT = oneOfShape([TRANSCRIPTION, TRANSCRIPTION_ERROR]);

const SHORTCUT = closedObjectShape(
    { pattern: stringShape, replacement: stringShape },
    { description: stringShape }
);

const CONFIG = closedObjectShape({
    help: stringShape,
    shortcuts: arrayOfShape(SHORTCUT),
});

const ONTOLOGY_TYPE_ENTRY = closedObjectShape({
    name: stringShape,
    description: stringShape,
});

const ONTOLOGY_MODIFIER_ENTRY = closedObjectShape(
    { name: stringShape, description: stringShape },
    { only_for_type: stringShape }
);

const ONTOLOGY = closedObjectShape({
    types: arrayOfShape(ONTOLOGY_TYPE_ENTRY),
    modifiers: arrayOfShape(ONTOLOGY_MODIFIER_ENTRY),
});

/**
 * The closed shape of every member of the `ComputedValue` union, keyed by that
 * member's `type` discriminant. Each shape declares exactly the members its
 * typedef at `./types.js` declares, so adding a union member without a shape and
 * adding a shape without a union member are both unrepresentable here.
 * @type {ReadonlyMap<string, Shape>}
 */
const COMPUTED_VALUE_MEMBER_SHAPES = new Map([
    ["all_events", closedObjectShape({
        type: constantShape("all_events"),
        events: arrayOfShape(SERIALIZED_EVENT),
    })],
    ["deleted_entries", closedObjectShape({
        type: constantShape("deleted_entries"),
        ids: arrayOfShape(stringShape),
    })],
    ["config", closedObjectShape({
        type: constantShape("config"),
        config: nullableShape(CONFIG),
    })],
    ["meta_events", closedObjectShape({
        type: constantShape("meta_events"),
        meta_events: arrayOfShape(oneOfShape([META_EVENT, META_EVENT_DELETE, META_EVENT_EDIT])),
    })],
    ["event_context", closedObjectShape({
        type: constantShape("event_context"),
        contexts: arrayOfShape(CONTEXT_ENTRY),
    })],
    ["event", closedObjectShape({
        type: constantShape("event"),
        value: SERIALIZED_EVENT,
    })],
    ["basic_context", closedObjectShape({
        type: constantShape("basic_context"),
        eventId: stringShape,
        events: arrayOfShape(SERIALIZED_EVENT),
    })],
    ["calories", closedObjectShape({
        type: constantShape("calories"),
        value: oneOfShape([numberShape, constantShape("N/A")]),
    })],
    ["transcription", closedObjectShape({
        type: constantShape("transcription"),
        value: TRANSCRIPTION_RESULT,
    })],
    ["event_transcription", closedObjectShape({
        type: constantShape("event_transcription"),
        event: EVENT,
        transcription: TRANSCRIPTION_RESULT,
    })],
    // The graph has no nodes of the next four types any more: the entry list is read
    // from `all_events`. A database or a checkpoint of a release which had them still
    // holds their values, and is read before the migration deletes them.
    ["sorted_events_descending", closedObjectShape({
        type: constantShape("sorted_events_descending"),
        events: arrayOfShape(SERIALIZED_EVENT),
    })],
    ["sorted_events_ascending", closedObjectShape({
        type: constantShape("sorted_events_ascending"),
        events: arrayOfShape(SERIALIZED_EVENT),
    })],
    ["last_entries", closedObjectShape({
        type: constantShape("last_entries"),
        n: numberShape,
        events: arrayOfShape(SERIALIZED_EVENT),
    })],
    ["first_entries", closedObjectShape({
        type: constantShape("first_entries"),
        n: numberShape,
        events: arrayOfShape(SERIALIZED_EVENT),
    })],
    ["events_count", closedObjectShape({
        type: constantShape("events_count"),
        count: numberShape,
    })],
    ["event_audios_list", closedObjectShape({
        type: constantShape("event_audios_list"),
        event: SERIALIZED_EVENT,
        audioPaths: arrayOfShape(stringShape),
    })],
    ["entry_description", closedObjectShape(
        { type: constantShape("entry_description") },
        { description: stringOrUndefinedShape }
    )],
    ["diary_most_important_info_summary", closedObjectShape({
        type: constantShape("diary_most_important_info_summary"),
        markdown: stringShape,
        summaryDate: stringShape,
        updatedAt: stringShape,
        model: stringShape,
        version: stringShape,
    }, {
        processedEntries: stringRecordShape(stringShape),
        // What the first release with diary summaries (March 2026) had in place of
        // `processedEntries`. A summary which has it counts no entry as processed, so
        // the next run folds the entries in again.
        processedTranscriptions: stringRecordShape(stringShape),
    })],
    ["ontology", closedObjectShape({
        type: constantShape("ontology"),
        ontology: ONTOLOGY,
    })],
]);

/**
 * The `type` discriminant of every member of the `ComputedValue` union, derived
 * from the member shapes so the two cannot drift apart.
 * @type {ReadonlySet<string>}
 */
const COMPUTED_VALUE_TYPE_TAGS = new Set(COMPUTED_VALUE_MEMBER_SHAPES.keys());

/**
 * Why an untrusted value is not a current-version `ComputedValue`, or
 * `undefined` when it is one.
 *
 * The graph checks a value in two representations of one declared value: the
 * live value a computor returned, and the value parsed back out of a persisted
 * record, which is what a Journal projection lowers. A shape therefore declares every
 * representation of a member which the repository actually produces, and still
 * rejects everything else.
 * @param {unknown} value
 * @returns {string | undefined}
 */
function computedValueViolation(value) {
    if (!isPlainRecord(value)) {
        return "payload must be an object";
    }
    const tag = value["type"];
    if (typeof tag !== "string") {
        return "payload has no string type discriminant";
    }
    const shape = COMPUTED_VALUE_MEMBER_SHAPES.get(tag);
    if (shape === undefined) {
        return "payload names no member of the current ComputedValue union: " + JSON.stringify(tag);
    }
    return shape(value, "payload");
}

/**
 * @param {unknown} value
 * @returns {value is ComputedValue}
 */
function isComputedValue(value) {
    return computedValueViolation(value) === undefined;
}

class InvalidComputedValueError extends Error {
    /**
     * @param {string} violation
     */
    constructor(violation) {
        super("not a valid current-version computed value: " + violation);
        this.name = "InvalidComputedValueError";
        this.violation = violation;
    }
}

/**
 * @param {unknown} object
 * @returns {object is InvalidComputedValueError}
 */
function isInvalidComputedValueError(object) {
    return object instanceof InvalidComputedValueError;
}

/**
 * The value, as the `ComputedValue` it is, where the graph accepts a value it did
 * not compute itself: a value a Journal projection lowers into the graph, or a
 * migration's rewritten value. A value which is not one is a defect of whoever
 * wrote it, so the write it was going to be part of is abandoned.
 * @param {unknown} value
 * @returns {ComputedValue}
 * @throws {InvalidComputedValueError}
 */
function requireComputedValue(value) {
    if (!isComputedValue(value)) {
        throw new InvalidComputedValueError(computedValueViolation(value) ?? "rejected");
    }
    return value;
}

module.exports = {
    COMPUTED_VALUE_MEMBER_SHAPES,
    COMPUTED_VALUE_TYPE_TAGS,
    computedValueViolation,
    isComputedValue,
    isInvalidComputedValueError,
    requireComputedValue,
};
