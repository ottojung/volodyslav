/**
 * What the retained replay state keeps of each node's head record: its header.
 *
 * A head header is every field of the head `ValueEvent` or `DeleteEvent` except the
 * payload, together with the SHA-256 of the record's canonical text. The ordinary
 * commit path reads only header fields — the kind, id and authority time decide a
 * new head against the incumbent, the node identifier keeps the identity index, and
 * the hash is what the node shard stores as `headHash` — so it never needs the
 * payload, and a cold start keeps no copy of any current value.
 *
 * The rare steps that do read payloads (a full projection, sync, reset, migration
 * repair, maintenance) hold the head records beside the state for their own
 * duration, in `RetainedReplayState.headRecords`, and `fullHeadsOf` turns the
 * headers back into the oracle's `HeadSelection` view from them.
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/records').DeleteEvent} DeleteEvent */
/** @typedef {import('../journal/records').ValueEvent} ValueEvent */
/** @typedef {import('../journal/types').NodeKey} NodeKey */
/** @typedef {import('../journal/oracle/heads').HeadSelection} HeadSelection */

const { createHash } = require("node:crypto");
const {
    HeadSelectionClass,
    encodeJournalRecord,
    isDeleteEvent,
    isValueEvent,
    journalRecordIdToString,
    makeDeleteEvent,
    makeJournalProjectionError,
    makeJournalSourceReadError,
    makeValueEvent,
    tryDecodeJournalRecord,
} = require("../journal");

/**
 * The properties that this class carries are:
 * - every field equals the same field of one valid `ValueEvent`, the head record
 *   of `node`, and there is no payload field;
 * - `recordHash` is the SHA-256 (hex) of that record's canonical text, which is the
 *   text the Journal stores for it.
 *
 * The proof of those properties is guaranteed by:
 * - This class can only be introduced through these functions:
 *   - `headHeaderOf(record)`: copies the fields of a `ValueEvent` and hashes
 *     `encodeJournalRecord(record)` itself.
 *   - `headHeaderWithHash(record, hash)`: copies the fields of a `ValueEvent`; its
 *     callers are `headHeaderOf`, which computes the hash, and `readHeadHeader`
 *     in the shard reader, which passes the shard's hash only after checking it
 *     against the record's stored text.
 *   - `decodeHeadHeader(value)`: copies the fields of the stand-in record that
 *     `encodeHeadHeader` wrote from a header, which are that header's own fields,
 *     and keeps the hash that header carried. Its only caller decodes the
 *     in-memory text `serializeRetainedReplayState` produced.
 */
class ValueHeadHeaderClass {
    /** @type {"value"} */
    kind = "value";

    /**
     * @param {ValueEvent} record
     * @param {string} recordHash
     */
    constructor(record, recordHash) {
        this.id = record.id;
        this.context = record.context;
        this.authorityTime = record.authorityTime;
        this.node = record.node;
        this.nodeIdentifier = record.nodeIdentifier;
        this.createdAt = record.createdAt;
        this.modifiedAt = record.modifiedAt;
        this.reason = record.reason;
        this.recordHash = recordHash;
        Object.freeze(this);
    }
}

/**
 * The properties that this class carries are the ones `ValueHeadHeaderClass`
 * carries, for a `DeleteEvent` head record. The proof is the same list of
 * introduction functions, which build this class exactly when the record is a
 * `DeleteEvent`.
 */
class DeleteHeadHeaderClass {
    /** @type {"delete"} */
    kind = "delete";

    /**
     * @param {DeleteEvent} record
     * @param {string} recordHash
     */
    constructor(record, recordHash) {
        this.id = record.id;
        this.context = record.context;
        this.authorityTime = record.authorityTime;
        this.node = record.node;
        this.reason = record.reason;
        this.recordHash = recordHash;
        Object.freeze(this);
    }
}

/** @typedef {ValueHeadHeaderClass} ValueHeadHeader */
/** @typedef {DeleteHeadHeaderClass} DeleteHeadHeader */
/** @typedef {ValueHeadHeader | DeleteHeadHeader} HeadHeader */

/**
 * One node's retained head: the node key it was first admitted under and its
 * current head header. It is the header form of the oracle's `HeadSelection`, and
 * like it is replaced, never changed, when a greater candidate arrives.
 */
class RetainedHeadClass {
    /**
     * @param {NodeKey} nodeKey
     * @param {HeadHeader} winner
     */
    constructor(nodeKey, winner) {
        this.nodeKey = nodeKey;
        this.winner = winner;
        Object.freeze(this);
    }
}

/** @typedef {RetainedHeadClass} RetainedHead */

/**
 * @param {unknown} value
 * @returns {value is ValueHeadHeader}
 */
function isValueHeadHeader(value) {
    return value instanceof ValueHeadHeaderClass;
}

/**
 * @param {unknown} value
 * @returns {value is DeleteHeadHeader}
 */
function isDeleteHeadHeader(value) {
    return value instanceof DeleteHeadHeaderClass;
}

/**
 * The SHA-256 of a head record's canonical text.
 * @param {ValueEvent | DeleteEvent} record
 * @returns {string}
 */
function headRecordHash(record) {
    return createHash("sha256").update(encodeJournalRecord(record), "utf8").digest("hex");
}

/**
 * @param {ValueEvent | DeleteEvent} record
 * @param {string} recordHash - A hash already checked to be `headRecordHash(record)`
 *   or the record's stored text's.
 * @returns {HeadHeader}
 */
function headHeaderWithHash(record, recordHash) {
    return isValueEvent(record)
        ? new ValueHeadHeaderClass(record, recordHash)
        : new DeleteHeadHeaderClass(record, recordHash);
}

/**
 * @param {ValueEvent | DeleteEvent} record
 * @returns {HeadHeader}
 */
function headHeaderOf(record) {
    return headHeaderWithHash(record, headRecordHash(record));
}

/**
 * Thrown when a header cannot be written back as record text. Every header's
 * fields come from a record that already passed the record constructors, so the
 * constructors accept them again; this error marks that invariant broken.
 */
class HeadHeaderEncodingError extends Error {
    /** @param {string} detail */
    constructor(detail) {
        super("a retained head header cannot be encoded: " + detail);
        this.name = "HeadHeaderEncodingError";
    }
}

/**
 * The in-memory text form of a header: the record text with a `null` payload, and
 * the hash. It is used only by `serializeRetainedReplayState`, which nothing
 * persists; the node shards store the head's id and hash alone.
 *
 * @param {HeadHeader} header
 * @returns {{record: string, hash: string}}
 */
function encodeHeadHeader(header) {
    const fields = {
        id: header.id, context: header.context,
        authorityTime: header.authorityTime, node: header.node,
    };
    const standIn = isValueHeadHeader(header)
        ? makeValueEvent(
            fields, header.nodeIdentifier, null, header.createdAt, header.modifiedAt, header.reason
        )
        : makeDeleteEvent(fields, header.reason);
    if (standIn instanceof Error) {
        throw new HeadHeaderEncodingError(standIn.message);
    }
    return { record: encodeJournalRecord(standIn), hash: header.recordHash };
}

/**
 * Read back the text `encodeHeadHeader` wrote.
 *
 * @param {unknown} value
 * @returns {HeadHeader | JournalError}
 */
function decodeHeadHeader(value) {
    const text = typeof value === "object" && value !== null ? Reflect.get(value, "record") : undefined;
    const hash = typeof value === "object" && value !== null ? Reflect.get(value, "hash") : undefined;
    if (typeof text !== "string" || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
        return makeJournalSourceReadError("a retained head header is malformed");
    }
    const record = tryDecodeJournalRecord(text);
    if (record instanceof Error) {
        return record;
    }
    if (isValueEvent(record) && record.payload === null) {
        return new ValueHeadHeaderClass(record, hash);
    }
    if (isDeleteEvent(record)) {
        return new DeleteHeadHeaderClass(record, hash);
    }
    return makeJournalSourceReadError("a retained head header is not a value or delete header");
}

/**
 * @param {NodeKey} nodeKey
 * @param {HeadHeader} winner
 * @returns {RetainedHead}
 */
function makeRetainedHead(nodeKey, winner) {
    return new RetainedHeadClass(nodeKey, winner);
}

/**
 * Rebuild the oracle's head view of a state from the head records it holds.
 *
 * @param {ReadonlyMap<string, RetainedHead>} heads
 * @param {ReadonlyMap<string, ValueEvent | DeleteEvent> | undefined} headRecords
 * @returns {Map<string, HeadSelection> | JournalError}
 */
function fullHeadsOf(heads, headRecords) {
    if (headRecords === undefined) {
        return makeJournalProjectionError(
            "the retained replay state holds head headers only, so this step must load " +
                "the head records first", ""
        );
    }
    /** @type {Map<string, HeadSelection>} */
    const full = new Map();
    for (const [nodeKeyString, head] of heads) {
        const record = headRecords.get(journalRecordIdToString(head.winner.id));
        if (record === undefined || isValueEvent(record) !== isValueHeadHeader(head.winner)) {
            return makeJournalProjectionError(
                "the head record of a retained head is not loaded", nodeKeyString
            );
        }
        full.set(nodeKeyString, new HeadSelectionClass(head.nodeKey, record));
    }
    return full;
}

module.exports = {
    decodeHeadHeader,
    encodeHeadHeader,
    fullHeadsOf,
    headHeaderOf,
    headHeaderWithHash,
    headRecordHash,
    isDeleteHeadHeader,
    isValueHeadHeader,
    makeRetainedHead,
};
