"use strict";

/**
 * Regression tests for the acceptance of the values this repository's own
 * computors produce.
 *
 * The record layer holds a payload as opaque JSON: it keeps what `JSON.stringify`
 * writes for the value it is given, so it accepts the live value a computor
 * returned and the value parsed back out of a persisted record alike. The graph's
 * value check (`computedValueViolation`) is the executable form of the
 * `ComputedValue` member typedefs, and the graph applies it to both
 * representations too: to a computor's live result, and to a payload a Journal
 * projection lowers into the graph. A shape which admits only one of those two
 * representations rejects values the repository produces itself.
 *
 * Every fixture below is the output of the real computor named in the test, taken
 * by calling the computor's own entry point. A hand-written JSON-round-tripped
 * fixture cannot catch this class of defect, because the round-tripped form is
 * exactly the form which already passed.
 */

const {
    makeAuthorityTime,
    makeJournalFrontierFromText,
    encodeJournalRecord,
    makeValueEvent,
    tryDecodeJournalRecord,
} = require("../src/generators/incremental_graph/journal");

const { computedValueViolation } = require("../src/generators/incremental_graph/database");

const { DateTime } = require("luxon");
const { fromISOString, isDateTime } = require("../src/datetime");

const entryDescriptionComputor = require("../src/generators/individual/entry_description/wrapper")
    .computor;
const { metaEventsComputor } = require("./meta_events_test_computor");
const eventContextComputor = require("../src/generators/individual/event_context/wrapper")
    .computor;
const eventTranscriptionComputorFactory = require("../src/generators/individual/event_transcription/wrapper")
    .makeComputor;

const { stubLogger } = require("./stubs");

const CREATOR = {
    name: "tester",
    uuid: "0f6c1a1e-0000-4000-8000-000000000000",
    version: "1.0.0",
    hostname: "host.example",
};

const SERIALIZED_DIARY_EVENT = {
    id: "aaaaaaaaa:1",
    date: "2020-01-01T09:00:00.000Z",
    original: "today I ate a sandwich",
    input: "today I ate a sandwich",
    creator: CREATOR,
};

const SERIALIZED_PLAIN_EVENT = {
    id: "aaaaaaaaa:2",
    date: "2020-01-01T10:00:00.000Z",
    original: "the sky is blue",
    input: "the sky is blue",
    creator: CREATOR,
};

const NOW = "2020-01-02T00:00:00.000Z";
const WRITER = "aaaaaaaaa";

/** @type {import("../src/generators/incremental_graph/database/types").ComputedValue} */
let diarised;

beforeAll(async () => {
    diarised = { type: "all_events", events: [SERIALIZED_DIARY_EVENT] };
    const meta = await metaEventsComputor([diarised], undefined, []);
    const transcribed = await eventTranscriptionComputorFactory({ logger: loggerStub() })(
        [
            { type: "event", value: SERIALIZED_PLAIN_EVENT },
            {
                type: "transcription",
                value: {
                    text: "the sky is blue",
                    transcriber: { name: "whisper", creator: "someone" },
                    creator: CREATOR,
                },
            },
        ],
        undefined,
        [{}, "2020-01/01/aaaaaaaaa:2/sky.wav"]
    );
    transcribedEvent = transcribed;
    metaEvents = meta;
    eventContexts = await eventContextComputor([meta], undefined, []);
});

/** @type {unknown} */
let metaEvents;
/** @type {unknown} */
let eventContexts;
/** @type {unknown} */
let transcribedEvent;

function loggerStub() {
    const capabilities = {};
    stubLogger(capabilities);
    return capabilities.logger;
}

/**
 * A value record built from `payload`, or the validation error the record layer
 * returns for it. Each call uses a distinct record identity so two records in one
 * test never claim one identity.
 * @param {object} node
 * @param {unknown} payload
 * @param {string} id
 * @returns {object}
 */
function valueRecordOf(node, payload, id) {
    return makeValueEvent(
        {
            id: WRITER + ":" + id,
            context: makeJournalFrontierFromText([]),
            authorityTime: makeAuthorityTime(1000, "0"),
            node,
        },
        node.args[0].id + "-abcdefghi",
        payload,
        NOW,
        NOW,
        "compute"
    );
}

const NODE_ENTRY_DESCRIPTION = { head: "entry_description", args: [{ id: 1 }] };
const NODE_META_EVENTS = { head: "meta_events", args: [{ id: 2 }] };
const NODE_EVENT_CONTEXT = { head: "event_context", args: [{ id: 3 }] };
const NODE_EVENT_TRANSCRIPTION = { head: "event_transcription", args: [{ id: 4 }] };

/**
 * The live `event_context` computor output with the first context event's `date`
 * replaced by `date`, leaving every other member of that output exactly as the
 * computor produced it.
 * @param {unknown} date
 * @returns {unknown}
 */
function contextsWithDate(date) {
    const firstEntry = eventContexts.contexts[0];
    const firstEvent = firstEntry.context[0];
    return {
        ...eventContexts,
        contexts: [
            {
                ...firstEntry,
                context: [{ ...firstEvent, date }, ...firstEntry.context.slice(1)],
            },
            ...eventContexts.contexts.slice(1),
        ],
    };
}

describe("the record layer accepts the live output of the entry_description computor", () => {
    test("the computor returns an own description member whose value is undefined", async () => {
        const payload = await entryDescriptionComputor(
            [{ type: "event", value: SERIALIZED_PLAIN_EVENT }]
        );
        expect(Object.prototype.hasOwnProperty.call(payload, "description")).toBe(true);
        expect(payload.description).toBeUndefined();
    });

    test("a value record built from that output is not rejected", async () => {
        const payload = await entryDescriptionComputor(
            [{ type: "event", value: SERIALIZED_PLAIN_EVENT }]
        );
        const record = valueRecordOf(NODE_ENTRY_DESCRIPTION, payload, "1");
        expect(record).not.toBeInstanceOf(Error);
    });

    test("a value record built from the persisted form of that output is not rejected either", async () => {
        const payload = await entryDescriptionComputor(
            [{ type: "event", value: SERIALIZED_PLAIN_EVENT }]
        );
        const record = valueRecordOf(
            NODE_ENTRY_DESCRIPTION,
            JSON.parse(JSON.stringify(payload)),
            "2"
        );
        expect(record).not.toBeInstanceOf(Error);
    });

    test("a description of a member's declared type is still required by the graph, not by the record layer", () => {
        const payload = { type: "entry_description", description: 7 };
        expect(computedValueViolation(payload)).toContain("payload.description must be a string");
        expect(valueRecordOf(NODE_ENTRY_DESCRIPTION, payload, "3")).not.toBeInstanceOf(Error);
    });
});

describe("the record layer accepts the live output of the meta_events computor", () => {
    test("the computor output holds a live event, not a round-tripped one", () => {
        expect(Object.getOwnPropertyNames(metaEvents.meta_events[0].event.id)).toEqual([
            "identifier",
            "__brand",
        ]);
    });

    test("a value record built from that output is not rejected", () => {
        const record = valueRecordOf(NODE_META_EVENTS, metaEvents, "4");
        expect(record).not.toBeInstanceOf(Error);
    });

    test("a value record built from the persisted form of that output is not rejected either", () => {
        const record = valueRecordOf(
            NODE_META_EVENTS,
            JSON.parse(JSON.stringify(metaEvents)),
            "5"
        );
        expect(record).not.toBeInstanceOf(Error);
    });

    test("a meta event which carries an undeclared member is still rejected by the graph", () => {
        const tampered = JSON.parse(JSON.stringify(metaEvents));
        tampered.meta_events[0].surprise = "value";
        expect(computedValueViolation(tampered)).toBeDefined();
        expect(valueRecordOf(NODE_META_EVENTS, tampered, "15")).not.toBeInstanceOf(Error);
    });

    test("a meta event whose entry has members of an older release is accepted by the graph", () => {
        const old = JSON.parse(JSON.stringify(metaEvents));
        delete old.meta_events[0].event.creator.hostname;
        old.meta_events[0].event.modifiers = {};
        expect(computedValueViolation(old)).toBeUndefined();
    });

    test("an object which imitates the live EventId is still rejected by the graph", () => {
        const tampered = JSON.parse(JSON.stringify(metaEvents));
        tampered.meta_events[0].event.id = {
            identifier: tampered.meta_events[0].event.id.identifier,
            __brand: undefined,
        };
        expect(computedValueViolation(tampered)).toBeDefined();
        expect(valueRecordOf(NODE_META_EVENTS, tampered, "17")).not.toBeInstanceOf(Error);
    });
});

describe("the record layer accepts the live output of the event_context computor", () => {
    test("the computor output holds a live event, not a round-tripped one", () => {
        expect(Object.getOwnPropertyNames(eventContexts.contexts[0].context[0].id)).toEqual([
            "identifier",
            "__brand",
        ]);
    });

    test("a value record built from that output is not rejected", () => {
        const record = valueRecordOf(NODE_EVENT_CONTEXT, eventContexts, "6");
        expect(record).not.toBeInstanceOf(Error);
    });

    test("a value record built from the persisted form of that output is not rejected either", () => {
        const record = valueRecordOf(
            NODE_EVENT_CONTEXT,
            JSON.parse(JSON.stringify(eventContexts)),
            "7"
        );
        expect(record).not.toBeInstanceOf(Error);
    });

    test("a context event whose date is not a date is still rejected by the graph", () => {
        const tampered = JSON.parse(JSON.stringify(eventContexts));
        tampered.contexts[0].context[0].date = { _luxonDateTime: { year: 2020 } };
        expect(computedValueViolation(tampered)).toBeDefined();
        expect(valueRecordOf(NODE_EVENT_CONTEXT, tampered, "16")).not.toBeInstanceOf(Error);
    });

    test("an object which imitates the live DateTime is still rejected by the graph", () => {
        const contexts = contextsWithDate({
            __brand: undefined,
            _luxonDateTime: DateTime.fromISO("2020-01-01T09:00:00.000Z"),
        });
        expect(DateTime.isDateTime(contexts.contexts[0].context[0].date._luxonDateTime)).toBe(true);
        expect(isDateTime(contexts.contexts[0].context[0].date)).toBe(false);
        expect(computedValueViolation(contexts)).toBeDefined();
    });
});

describe("the record layer accepts the live output of the event_transcription computor", () => {
    test("a value record built from that output is not rejected", () => {
        const record = valueRecordOf(NODE_EVENT_TRANSCRIPTION, transcribedEvent, "8");
        expect(record).not.toBeInstanceOf(Error);
    });

    test("a value record built from the persisted form of that output is not rejected either", () => {
        const record = valueRecordOf(
            NODE_EVENT_TRANSCRIPTION,
            JSON.parse(JSON.stringify(transcribedEvent)),
            "9"
        );
        expect(record).not.toBeInstanceOf(Error);
    });

    test("a transcription error result is still accepted on the live event", () => {
        const record = valueRecordOf(
            NODE_EVENT_TRANSCRIPTION,
            { type: "event_transcription", event: transcribedEvent.event, transcription: { message: "no audio" } },
            "10"
        );
        expect(record).not.toBeInstanceOf(Error);
    });
});

describe("a record built from a live nominal value keeps its meaning when the caller changes its own", () => {
    /**
     * Mutate `target`, or report that a frozen target refused the assignment.
     * A frozen property in a sloppy-mode test file is silently ignored, and in
     * strict mode throws, so both outcomes are recorded rather than assumed.
     * @param {object} target
     * @param {string} member
     * @param {unknown} value
     * @returns {string}
     */
    function mutate(target, member, value) {
        try {
            target[member] = value;
        } catch (err) {
            return "threw " + String(err);
        }
        return "assigned";
    }

    test("a later change to the caller's EventId does not reach the stored record", () => {
        const liveEventId = metaEvents.meta_events[0].event.id;
        const record = valueRecordOf(NODE_META_EVENTS, metaEvents, "20");
        expect(record).not.toBeInstanceOf(Error);
        const encoding = encodeJournalRecord(record);

        const outcome = mutate(liveEventId, "identifier", "TAMPERED:9999");

        expect(liveEventId.identifier).toBe("aaaaaaaaa:1");
        expect(record.payload.meta_events[0].event.id.identifier).toBe("aaaaaaaaa:1");
        expect(encodeJournalRecord(record)).toBe(encoding);
        expect(outcome).toBe("threw TypeError: Cannot assign to read only property 'identifier' of object '#<EventIdClass>'");
    });

    test("a later change to the caller's DateTime does not reach the stored record", () => {
        const liveDate = fromISOString("2020-01-01T09:00:00.000Z");
        const record = valueRecordOf(NODE_EVENT_CONTEXT, contextsWithDate(liveDate), "21");
        expect(record).not.toBeInstanceOf(Error);
        const encoding = encodeJournalRecord(record);

        const outcome = mutate(liveDate, "_luxonDateTime", DateTime.fromISO("1999-12-31T23:59:59.000Z", { setZone: true }));

        expect(liveDate.toISOString()).toBe("1999-12-31T23:59:59.000Z");
        expect(record.payload.contexts[0].context[0].date).toEqual({ _luxonDateTime: "2020-01-01T09:00:00.000Z" });
        expect(Object.isFrozen(record.payload.contexts[0].context[0].date)).toBe(true);
        expect(encodeJournalRecord(record)).toBe(encoding);
        expect(outcome).toBe("assigned");
    });

    test("the record holds the EventId as the JSON it persists, frozen, not the caller's object", () => {
        const record = valueRecordOf(NODE_META_EVENTS, metaEvents, "22");
        expect(record).not.toBeInstanceOf(Error);
        expect(record.payload.meta_events[0].event.id).toEqual({ identifier: "aaaaaaaaa:1" });
        expect(record.payload.meta_events[0].event.id).not.toBe(metaEvents.meta_events[0].event.id);
        expect(Object.isFrozen(record.payload.meta_events[0].event.id)).toBe(true);
    });
});

describe("a value record survives the persisted text and replays back through the record layer", () => {
    test.each([
        ["entry_description", NODE_ENTRY_DESCRIPTION, "11"],
        ["meta_events", NODE_META_EVENTS, "12"],
        ["event_context", NODE_EVENT_CONTEXT, "13"],
        ["event_transcription", NODE_EVENT_TRANSCRIPTION, "14"],
    ])("the %s record replays from its own persisted text", async (tag, node, id) => {
        const payload = await livePayloadOf(tag);
        const record = valueRecordOf(node, payload, id);
        expect(record).not.toBeInstanceOf(Error);
        const read = tryDecodeJournalRecord(encodeJournalRecord(record));
        expect(read).not.toBeInstanceOf(Error);
    });
});

/**
 * The live computed value the named union member's own computor produces.
 * @param {string} tag
 * @returns {Promise<unknown>}
 */
async function livePayloadOf(tag) {
    if (tag === "entry_description") {
        return entryDescriptionComputor([{ type: "event", value: SERIALIZED_PLAIN_EVENT }]);
    }
    if (tag === "meta_events") {
        return metaEvents;
    }
    if (tag === "event_context") {
        return eventContexts;
    }
    return transcribedEvent;
}
