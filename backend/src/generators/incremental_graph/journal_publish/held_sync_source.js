/**
 * A held synchronization source read key by key from a host's Git snapshot.
 *
 * `incremental-graph-journal-sync.md` §Purpose has the receiver import every missing
 * foreign-writer suffix from one stable held `JournalSnapshot`. The snapshot is defined
 * by its committed writer state: its committed frontier names exactly the records the
 * snapshot's Journal holds. This module builds the `JournalSource` that frontier
 * describes over a held snapshot's key reader, so a record is read only when synchronization
 * pulls it, and a positioned suffix reader opens at the first missing coordinate
 * without reading the retained prefix before it. Nothing of the host's projection is
 * read.
 */

const {
    compareJournalSequence,
    journalAuthorToString,
    journalSequenceAtFrontier,
    journalSequenceToString,
    makeJournalAuthor,
    makeJournalFrontier,
    makeJournalSourceReadError,
    readerOverRecordSupply,
    requireSuccessorJournalSequence,
    successorJournalSequence,
    tryDecodeJournalRecord,
    ZERO_JOURNAL_SEQUENCE,
} = require('../journal');
const {
    GRAPH_SCHEME_KEY,
    isJournalText,
    journalKeyToString,
    journalTextToString,
} = require('../database');
const {
    deserializeWriterState,
    makeJournalRecordKey,
} = require('../journal_store');

/**
 * The one capability the Journal layer needs of a held snapshot: reading named keys of
 * its rendered replica. It names no transport, commit or path, so the Journal layer stays
 * transport-neutral (`$id-4373538486707762`, journal-sync §Semantic API); the Git
 * transport's `HeldGitSnapshot` is one such reader.
 *
 * @typedef {object} HeldKeyReader
 * @property {(requests: ReadonlyArray<{sublevel: string, key: string}>) => Promise<Array<unknown>>} readValues
 */
/** @typedef {import('../journal/oracle/record_source').JournalSource} JournalSource */
/** @typedef {import('../journal/oracle/record_source').PrefixReader} PrefixReader */
/** @typedef {import('../journal/types').JournalAuthor} JournalAuthor */
/** @typedef {import('../journal/types').JournalSequence} JournalSequence */
/** @typedef {import('../journal/emission').CommittedWriterState} CommittedWriterState */

/** The most records one read of a writer's suffix asks the snapshot for. */
const RECORD_READ_CHUNK = 512;

/**
 * The held snapshot as synchronization reads it.
 *
 * @typedef {object} HeldSyncSnapshot
 * @property {unknown} fingerprint
 * @property {unknown} version
 * @property {unknown} graphScheme
 * @property {CommittedWriterState | Error} committed - The snapshot's committed writer
 *   state, or the reason it cannot be read.
 * @property {JournalSource} source - The snapshot's Journal, bounded by `committed`.
 */

/**
 * A reader over `[from, claimed]` of one writer, fetching bounded chunks on demand.
 *
 * @param {HeldKeyReader} held
 * @param {JournalAuthor} author
 * @param {JournalSequence} claimed
 * @param {JournalSequence} from
 * @param {JournalSequence | undefined} startSequence
 * @returns {PrefixReader}
 */
function heldRangeReader(held, author, claimed, from, startSequence) {
    const name = journalAuthorToString(author);
    /** @type {Array<unknown>} */
    let buffered = [];
    /** @type {Array<string>} */
    let bufferedKeys = [];
    /** @type {JournalSequence | undefined} */
    let next = compareJournalSequence(from, claimed) > 0 ? undefined : from;
    // A positioned reader is often asked for one record only, so the first read asks for
    // one record and each later read for twice as many, up to the chunk bound: a stream
    // of k records costs O(log k) Git calls and never reads more than twice what it uses.
    let chunk = 1;
    const fill = async () => {
        /** @type {Array<string>} */
        const keys = [];
        const want = chunk;
        chunk = Math.min(chunk * 2, RECORD_READ_CHUNK);
        while (next !== undefined && keys.length < want) {
            const key = makeJournalRecordKey(author, next);
            if (key instanceof Error) {
                return key;
            }
            keys.push(journalKeyToString(key));
            next = compareJournalSequence(next, claimed) >= 0
                ? undefined
                : requireSuccessorJournalSequence(next);
        }
        buffered = await held.readValues(keys.map((key) => ({ sublevel: 'journal', key })));
        bufferedKeys = keys;
        return undefined;
    };
    return readerOverRecordSupply(name, async () => {
        if (buffered.length === 0) {
            if (next === undefined) {
                return undefined;
            }
            const failure = await fill();
            if (failure !== undefined) {
                return failure;
            }
        }
        const value = buffered.shift();
        const key = bufferedKeys.shift();
        if (value === undefined) {
            return makeJournalSourceReadError(
                'the held snapshot commits record ' + String(key) + ' but does not hold it'
            );
        }
        if (!isJournalText(value)) {
            return makeJournalSourceReadError('the held snapshot record ' + String(key) + ' is not text');
        }
        const record = tryDecodeJournalRecord(journalTextToString(value));
        if (record instanceof Error) {
            return record;
        }
        const expected = makeJournalRecordKey(author, record.id.sequence);
        if (expected instanceof Error || journalKeyToString(expected) !== key) {
            return makeJournalSourceReadError(
                'the held snapshot key ' + String(key) + ' disagrees with the record it stores'
            );
        }
        return record;
    }, claimed, startSequence);
}

/**
 * The `JournalSource` a committed frontier describes over a held snapshot.
 *
 * @param {HeldKeyReader} held
 * @param {Iterable<[JournalAuthor, JournalSequence]>} frontier - The committed
 *   frontier, one coordinate per writer.
 * @returns {JournalSource}
 */
function makeHeldJournalSource(held, frontier) {
    /** @type {Map<string, JournalSequence>} */
    const lengths = new Map();
    for (const [author, sequence] of frontier) {
        if (compareJournalSequence(sequence, ZERO_JOURNAL_SEQUENCE) > 0) {
            lengths.set(journalAuthorToString(author), sequence);
        }
    }
    /** @type {Array<JournalAuthor>} */
    const writers = [];
    for (const name of [...lengths.keys()].sort()) {
        const author = makeJournalAuthor(name);
        if (!(author instanceof Error)) {
            writers.push(author);
        }
    }
    const first = requireSuccessorJournalSequence(ZERO_JOURNAL_SEQUENCE);
    return {
        writers: () => writers,
        retainedLengthOf(author) {
            return lengths.get(journalAuthorToString(author));
        },
        prefixReaderOf(author) {
            const claimed = lengths.get(journalAuthorToString(author));
            if (claimed === undefined) {
                return readerOverRecordSupply(journalAuthorToString(author), async () => undefined, ZERO_JOURNAL_SEQUENCE);
            }
            return heldRangeReader(held, author, claimed, first, undefined);
        },
        suffixReaderOf(author, fromSequence) {
            const claimed = lengths.get(journalAuthorToString(author));
            if (claimed === undefined) {
                return readerOverRecordSupply(
                    journalAuthorToString(author), async () => undefined, ZERO_JOURNAL_SEQUENCE, fromSequence
                );
            }
            return heldRangeReader(held, author, claimed, fromSequence, fromSequence);
        },
    };
}

/**
 * Read the held snapshot's metadata and committed writer state, and build its source.
 *
 * Costs one Git call for the four metadata keys; records are read later, only as
 * synchronization pulls them.
 *
 * @param {HeldKeyReader} held
 * @returns {Promise<HeldSyncSnapshot>}
 */
async function readHeldSyncSnapshot(held) {
    const [fingerprint, version, graphScheme, stateText] = await held.readValues([
        { sublevel: 'global', key: 'fingerprint' },
        { sublevel: 'global', key: 'version' },
        { sublevel: 'global', key: GRAPH_SCHEME_KEY },
        { sublevel: 'journal', key: 'state' },
    ]);
    /** @type {CommittedWriterState | Error} */
    let committed;
    if (!isJournalText(stateText) || typeof fingerprint !== 'string') {
        committed = makeJournalSourceReadError(
            'the held snapshot has no committed writer state, so it is not a Journal snapshot'
        );
    } else {
        try {
            committed = deserializeWriterState(JSON.parse(journalTextToString(stateText)), fingerprint);
        } catch (error) {
            committed = makeJournalSourceReadError(
                'the held snapshot writer state is malformed: ' +
                    (error instanceof Error ? error.message : String(error))
            );
        }
    }
    const empty = makeJournalFrontier([]);
    const frontier = committed instanceof Error ? empty : committed.committedFrontier;
    const source = makeHeldJournalSource(held, frontier instanceof Error ? [] : frontier);
    return { fingerprint, version, graphScheme, committed, source };
}

/**
 * Whether the held snapshot holds what its committed writer state names, by the
 * Journal-metadata part of the reconciliation the ordinary path runs on a scanned source
 * (`readJournalSource`): the last record of every writer its committed frontier names
 * must be present, and the record of its own writer at the sequence after its committed
 * head must be absent. A snapshot that fails either is not imported from its commit; the
 * ordinary path then reads it and reports the real error. One read of W + 1 keys.
 *
 * Own-writer records further past the head with none at the next sequence are not
 * looked for here; the ordinary path finds them by the writer's greatest retained key.
 *
 * @param {HeldKeyReader} held
 * @param {CommittedWriterState} committed
 * @returns {Promise<boolean>}
 */
async function heldSnapshotHoldsItsCommittedState(held, committed) {
    /** @type {Array<string>} */
    const heads = [];
    for (const [author, sequence] of committed.committedFrontier) {
        if (compareJournalSequence(sequence, ZERO_JOURNAL_SEQUENCE) <= 0) continue;
        const key = makeJournalRecordKey(author, sequence);
        if (key instanceof Error) return false;
        heads.push(journalKeyToString(key));
    }
    const next = successorJournalSequence(committed.writerHead);
    if (next instanceof Error) return false;
    const beyond = makeJournalRecordKey(committed.localWriter, next);
    if (beyond instanceof Error) return false;
    const values = await held.readValues(
        [...heads, journalKeyToString(beyond)].map((key) => ({ sublevel: 'journal', key }))
    );
    return values.slice(0, heads.length).every((value) => value !== undefined) &&
        values[heads.length] === undefined;
}

/**
 * Whether the held snapshot commits at least one record.
 *
 * @param {CommittedWriterState} committed
 * @returns {boolean}
 */
function heldSnapshotRetainsRecords(committed) {
    for (const [, sequence] of committed.committedFrontier) {
        if (compareJournalSequence(sequence, ZERO_JOURNAL_SEQUENCE) > 0) return true;
    }
    return false;
}

/**
 * The most foreign records a synchronization reads from a host's commit. Git finds each
 * key by its path in the commit, scanning the key's directory, and the synchronization
 * reads an imported record more than once, so the snapshot's value cache
 * (`database/held_git_snapshot.js`) must hold the whole import for each record to cost one
 * lookup. A larger import, such as a first synchronization with a host's whole history,
 * is merged from a worktree checkout instead, which reads the host's tree once.
 */
const HELD_IMPORT_BOUND = 4096;

/**
 * How many foreign records a synchronization would import: for every writer other than
 * the receiver's own, how far the source's committed frontier is ahead of the
 * receiver's. One coordinate per writer, read from the two committed writer states.
 *
 * @param {import('../journal/types').JournalAuthor} localWriter
 * @param {import('../journal/types').JournalFrontier} receiverFrontier
 * @param {import('../journal/types').JournalFrontier} sourceFrontier
 * @returns {bigint}
 */
function pendingForeignRecords(localWriter, receiverFrontier, sourceFrontier) {
    const local = journalAuthorToString(localWriter);
    let pending = BigInt(0);
    for (const [author, sequence] of sourceFrontier) {
        if (journalAuthorToString(author) === local) continue;
        const retained = journalSequenceAtFrontier(receiverFrontier, author);
        if (compareJournalSequence(sequence, retained) > 0) {
            pending += BigInt(journalSequenceToString(sequence)) - BigInt(journalSequenceToString(retained));
        }
    }
    return pending;
}

module.exports = {
    HELD_IMPORT_BOUND,
    pendingForeignRecords,
    heldSnapshotHoldsItsCommittedState,
    heldSnapshotRetainsRecords,
    makeHeldJournalSource,
    readHeldSyncSnapshot,
};
