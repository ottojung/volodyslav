/**
 * Journal well-formedness over a streaming source.
 *
 * `validateJournalReplica` (`well_formedness.js`) decides the well-formedness rules over
 * a replica held in memory. Whole-history maintenance reads its history from durable
 * storage instead, and `$id-9304516876420351` asks it not to hold the complete Journal
 * in RAM, so this module decides the same rules while walking a `JournalSource` once,
 * one record at a time. The rules themselves are the same functions; what differs is
 * where each one finds the retained facts it compares a record against:
 *
 * - contiguity is decided by the source's own readers, which refuse a hole;
 * - allocator monotonicity needs the writer's previous watermark, one number;
 * - a reference names one `ValueEvent` by coordinate, which is read by that coordinate.
 *   A bounded cache keeps recently named occurrences, without their payloads, because no
 *   reference rule reads a payload; and
 * - causal closure compares an event with the running maxima of each writer at the
 *   coordinate the event's context claims. A writer's contexts never decrease along its
 *   own stream, so one cursor per observed writer, moving forward beside the walk of the
 *   observing writer, reaches every claimed coordinate in order. A context which does
 *   decrease is malformed; the cursor then starts again from the writer's first record,
 *   so the rule still compares with the exact maxima at the claimed coordinate.
 *
 * With W writers the walk therefore holds at most W cursors of one entry each, the
 * bounded cache and the record at hand. It reads each writer's stream once for itself
 * and once for each other writer which observed it, so its time stays O(H·W).
 */

const { LRUCache } = require("lru-cache");
const { nextCausalIndexEntry, validateEventContextIndexed } = require("./context_closure");
const { makeValueEvent, isInvalidateEvent, isSemanticEvent, isValidateEvent, isValueEvent, isWriterStateRecord } = require("./records");
const { makeJournalReplica } = require("./replica");
const { validateRecordReferences, validateWatermarkStep } = require("./well_formedness");
const {
    ZERO_JOURNAL_SEQUENCE,
    compareJournalSequence,
    journalAuthorToString,
    journalRecordIdToString,
    makeJournalFrontier,
} = require("./types");

/** @typedef {import('./errors').AnyJournalError} JournalError */
/** @typedef {import('./context_closure').CausalIndexEntry} CausalIndexEntry */
/** @typedef {import('./oracle/record_source').JournalSource} JournalSource */
/** @typedef {import('./oracle/record_source').PrefixReader} PrefixReader */
/** @typedef {import('./records').JournalRecord} JournalRecord */
/** @typedef {import('./records').SemanticEvent} SemanticEvent */
/** @typedef {import('./types').JournalAuthor} JournalAuthor */
/** @typedef {import('./types').JournalFrontier} JournalFrontier */
/** @typedef {import('./types').JournalRecordId} JournalRecordId */
/** @typedef {import('./types').JournalSequence} JournalSequence */

/** How many referenced occurrences are remembered between two records. */
const REMEMBERED_OCCURRENCES = 4096;

/**
 * Reads the one retained record at a coordinate, or `undefined` when there is none.
 * @callback ReadRecordAt
 * @param {JournalAuthor} author
 * @param {JournalSequence} sequence
 * @returns {Promise<JournalRecord | JournalError | undefined>}
 */

/** @typedef {LRUCache<string, JournalRecord>} OccurrenceCache */

/**
 * The part of a retained record the reference rules read: a `ValueEvent` without its
 * payload, and any other record as it is.
 * @param {JournalRecord} record
 * @returns {JournalRecord | JournalError}
 */
function withoutPayload(record) {
    return isValueEvent(record)
        ? makeValueEvent(record, record.nodeIdentifier, null, record.createdAt, record.modifiedAt, record.reason)
        : record;
}

/**
 * The value occurrences one record names.
 * @param {JournalRecord} record
 * @returns {Array<JournalRecordId>}
 */
function namedOccurrences(record) {
    if (isValidateEvent(record)) {
        const named = [record.value];
        for (const entry of record.basis) {
            if (entry.value !== "unknown") {
                named.push(entry.value);
            }
        }
        return named;
    }
    if (isInvalidateEvent(record) && record.scope.kind !== "node") {
        return [record.scope.value];
    }
    return [];
}

/**
 * Read every occurrence a record names into the index the reference rules resolve
 * references against.
 * @param {JournalRecord} record
 * @param {OccurrenceCache} remembered
 * @param {ReadRecordAt} readRecordAt
 * @returns {Promise<Map<string, JournalRecord> | JournalError>}
 */
async function indexNamedOccurrences(record, remembered, readRecordAt) {
    /** @type {Map<string, JournalRecord>} */
    const index = new Map();
    for (const id of namedOccurrences(record)) {
        const name = journalRecordIdToString(id);
        const known = remembered.get(name);
        if (known !== undefined) {
            index.set(name, known);
            continue;
        }
        const read = await readRecordAt(id.author, id.sequence);
        if (read === undefined) {
            continue;
        }
        const occurrence = read instanceof Error ? read : withoutPayload(read);
        if (occurrence instanceof Error) {
            return occurrence;
        }
        index.set(name, occurrence);
        if (isValueEvent(occurrence)) {
            remembered.set(name, occurrence);
        }
    }
    return index;
}

/**
 * One observed writer's running causal maxima, at a coordinate which moves forward.
 */
class ObservedWriterCursor {
    /**
     * @param {JournalSource} source
     * @param {JournalAuthor} author
     */
    constructor(source, author) {
        this.source = source;
        this.author = author;
        /** @type {PrefixReader} */
        this.reader = source.prefixReaderOf(author);
        /** @type {JournalSequence} */
        this.position = ZERO_JOURNAL_SEQUENCE;
        /** @type {CausalIndexEntry | undefined} */
        this.maximum = undefined;
    }

    /**
     * Make `maximum` the running maxima of the writer's semantic events at or below
     * `sequence`.
     * @param {JournalSequence} sequence
     * @returns {Promise<JournalError | undefined>}
     */
    async moveTo(sequence) {
        if (compareJournalSequence(sequence, this.position) < 0) {
            await this.close();
            this.reader = this.source.prefixReaderOf(this.author);
            this.position = ZERO_JOURNAL_SEQUENCE;
            this.maximum = undefined;
        }
        while (compareJournalSequence(this.position, sequence) < 0) {
            const record = await this.reader.nextRecord();
            if (record === undefined) {
                return this.reader.failure();
            }
            this.position = record.id.sequence;
            if (isSemanticEvent(record)) {
                this.maximum = nextCausalIndexEntry(this.maximum, record);
            }
        }
        return undefined;
    }

    /** @returns {Promise<void>} */
    async close() {
        await this.reader.close?.();
    }
}

/**
 * The causal index entries one event is compared with: the maxima of its own writer's
 * earlier events, and of each other writer at the coordinate its context claims.
 * @param {SemanticEvent} event
 * @param {CausalIndexEntry | undefined} own
 * @param {JournalSource} source
 * @param {Map<string, ObservedWriterCursor>} cursors
 * @returns {Promise<Map<string, Array<CausalIndexEntry>> | JournalError>}
 */
async function causalIndexFor(event, own, source, cursors) {
    /** @type {Map<string, Array<CausalIndexEntry>>} */
    const byWriter = new Map();
    const ownName = journalAuthorToString(event.id.author);
    if (own !== undefined) {
        byWriter.set(ownName, [own]);
    }
    for (const [author, sequence] of event.context) {
        const name = journalAuthorToString(author);
        if (name === ownName) {
            continue;
        }
        let cursor = cursors.get(name);
        if (cursor === undefined) {
            cursor = new ObservedWriterCursor(source, author);
            cursors.set(name, cursor);
        }
        const failure = await cursor.moveTo(sequence);
        if (failure !== undefined) {
            return failure;
        }
        if (cursor.maximum !== undefined) {
            byWriter.set(name, [cursor.maximum]);
        }
    }
    return byWriter;
}

/**
 * The greatest retained coordinate of each writer of a source.
 * @param {JournalSource} source
 * @returns {JournalFrontier | JournalError}
 */
function sourceFrontier(source) {
    /** @type {Array<[JournalAuthor, JournalSequence]>} */
    const entries = [];
    for (const author of source.writers()) {
        const length = source.retainedLengthOf(author);
        if (length !== undefined) {
            entries.push([author, length]);
        }
    }
    return makeJournalFrontier(entries);
}

/**
 * Validate a retained Journal against every well-formedness rule while streaming it.
 *
 * A Journal is accepted exactly when `validateJournalReplica` accepts the replica of the
 * same records. A storage failure or a hole ends the walk; among the other rules the
 * reported failure is the first of the earliest rule in `validateJournalReplica`'s
 * order, so a Journal with several defects is reported by the same one.
 *
 * @param {JournalSource} source
 * @param {ReadRecordAt} readRecordAt - Reads one record of the same retained Journal.
 * @returns {Promise<JournalError | undefined>}
 */
async function validateJournalSource(source, readRecordAt) {
    const frontier = sourceFrontier(source);
    if (frontier instanceof Error) {
        return frontier;
    }
    // The reference rules resolve a coordinate through the index they are given.
    const unindexed = makeJournalReplica([]);
    if (unindexed instanceof Error) {
        return unindexed;
    }
    /** @type {OccurrenceCache} */
    const remembered = new LRUCache({ max: REMEMBERED_OCCURRENCES });
    /** @type {JournalError | undefined} */
    let monotonicity;
    /** @type {JournalError | undefined} */
    let references;
    /** @type {JournalError | undefined} */
    let closure;
    for (const author of source.writers()) {
        /** @type {Map<string, ObservedWriterCursor>} */
        const cursors = new Map();
        /** @type {number | undefined} */
        let watermark;
        /** @type {CausalIndexEntry | undefined} */
        let own;
        const reader = source.prefixReaderOf(author);
        try {
            for (;;) {
                const record = await reader.nextRecord();
                if (record === undefined) {
                    break;
                }
                if (isWriterStateRecord(record)) {
                    monotonicity ??= validateWatermarkStep(watermark, record);
                    watermark = record.lastNodeIndex;
                    continue;
                }
                if (references === undefined) {
                    const index = await indexNamedOccurrences(record, remembered, readRecordAt);
                    if (index instanceof Error) {
                        return index;
                    }
                    references = validateRecordReferences(record, unindexed, index);
                }
                if (closure === undefined) {
                    const byWriter = await causalIndexFor(record, own, source, cursors);
                    if (byWriter instanceof Error) {
                        return byWriter;
                    }
                    closure = validateEventContextIndexed(record, { byWriter }, frontier);
                }
                own = nextCausalIndexEntry(own, record);
                if (isValueEvent(record)) {
                    const occurrence = withoutPayload(record);
                    if (occurrence instanceof Error) {
                        return occurrence;
                    }
                    remembered.set(journalRecordIdToString(record.id), occurrence);
                }
            }
            const failure = reader.failure();
            if (failure !== undefined) {
                return failure;
            }
        } finally {
            await reader.close?.();
            for (const cursor of cursors.values()) {
                await cursor.close();
            }
        }
    }
    return monotonicity ?? references ?? closure;
}

module.exports = {
    validateJournalSource,
};
