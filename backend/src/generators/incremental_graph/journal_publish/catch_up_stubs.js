/**
 * The replica catch-up's keys with the active replica's dropped rows carried along
 * (`docs/specs/skrynia-local-storage-limit.md`, "The stub").
 *
 * A dropped row is absent from its key, or holds a header stub, and a range stub beside
 * the records stands for it (`journal_store/journal_stub.js`). Copying a record key byte
 * for byte copies the absence or the header stub, so the range stub that gives them
 * meaning has to travel with them. For every record key the catch-up copies that the
 * active replica holds only inside a range:
 * - the range stub covering it is copied too;
 * - when the inactive replica holds that record as a full row, the row stays as it is,
 *   because a full row and the range it is in stand for the same record.
 *
 * A range stub that would land beside a different range stub of the inactive replica
 * covering some of the same coordinates, or a header stub that no range covers, cannot
 * be carried: the caller then copies the whole replica.
 */

const {
    overlapsDroppedRange, rangesOfJournal, recordRowAt, sequenceOfRecordKey,
} = require('../journal_store');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/root_database').ReplicaName} ReplicaName */

const JOURNAL_INNER_PREFIX = '!journal!';
const RECORD_KEY_PREFIX = 'record|';

/**
 * The writer and coordinate an inner key names, when it is a record key.
 * @param {string} innerKey
 * @returns {{ author: string, sequence: bigint } | undefined}
 */
function recordOfInnerKey(innerKey) {
    if (!innerKey.startsWith(JOURNAL_INNER_PREFIX + RECORD_KEY_PREFIX)) return undefined;
    const keyText = innerKey.slice(JOURNAL_INNER_PREFIX.length);
    const sequence = sequenceOfRecordKey(keyText);
    if (sequence === undefined) return undefined;
    return { author: keyText.slice(RECORD_KEY_PREFIX.length, keyText.lastIndexOf('|')), sequence };
}

/**
 * `keys` with every range stub of `active` covering a record key among them added, and
 * every record key that `active` holds only inside a range and `inactive` holds as a
 * full row taken out; `undefined` when a range cannot be carried.
 * @param {RootDatabase} database
 * @param {ReplicaName} active
 * @param {ReplicaName} inactive
 * @param {Iterable<string>} keys - Inner keys of the replica namespace.
 * @returns {Promise<Set<string> | undefined>}
 */
async function withCoveringRangeStubs(database, active, inactive, keys) {
    const activeRanges = rangesOfJournal(database.schemaStorageForReplica(active).journal);
    const inactiveRanges = rangesOfJournal(database.schemaStorageForReplica(inactive).journal);
    /** @type {Set<string>} */
    const out = new Set();
    /** @type {Set<string>} */
    const carried = new Set();
    for (const innerKey of keys) {
        const record = recordOfInnerKey(innerKey);
        if (record === undefined) {
            out.add(innerKey);
            continue;
        }
        const row = await recordRowAt(activeRanges, record.author, record.sequence);
        if (row.status === 'record' || row.status === 'absent') {
            out.add(innerKey);
            continue;
        }
        const range = row.range;
        if (range === undefined) return undefined;
        const held = await recordRowAt(inactiveRanges, record.author, record.sequence);
        if (held.status !== 'record') out.add(innerKey);
        if (carried.has(range.key)) continue;
        const own = await database._rawTextInSublevel(inactive, JOURNAL_INNER_PREFIX + range.key);
        if (own === undefined && await overlapsDroppedRange(inactiveRanges, range.author, range.from, range.to)) {
            return undefined;
        }
        carried.add(range.key);
    }
    for (const key of carried) out.add(JOURNAL_INNER_PREFIX + key);
    return out;
}

module.exports = {
    withCoveringRangeStubs,
};
