/**
 * The keys in which a replica differs from an earlier copy of itself, from the Journal
 * records between the two.
 *
 * A replica is the projection of its Journal (`$id-6180473925618407`). An earlier copy of
 * it — the inactive replica the pointer last left, or the rendered checkpoint tree — is
 * the projection of an earlier Journal. When that earlier Journal is a prefix of the
 * current one, the two copies differ only where the records between the two committed
 * frontiers reach: the records themselves, the rows, occurrence entries and
 * retained-state shards of the nodes those records name and of every node downstream of
 * one in the schema DAG, the validity rows of those nodes' inputs, and the replica's
 * single-key metadata (identifier map, allocator index, Journal state, retained-state
 * metadata). Every other key is the same in both, because a node outside that closure has
 * the same selected occurrence, the same admitted proofs and the same input occurrences
 * in both Journals (the argument `journal_retained/retained.js` `affectedClosure` makes
 * for one projection cut, over the union of the cuts between the two Journals).
 *
 * This module names exactly those keys. It reads the records between the two frontiers
 * and nothing before them, so its work is proportional to the change. A key the two
 * copies already agree on may be named too, which is safe for every caller (each one
 * rewrites a named key from the current replica); missing a key is not, which is why the
 * closure is taken over every node the retained state names.
 *
 * It answers `undefined` when the earlier copy cannot be vouched for as the projection of
 * a prefix: its version, graph scheme or fingerprint differs, a committed state does not
 * read, the two name different local writers, a writer's frontier went back, or the
 * record at the earlier frontier is not the same record in both. The single-key metadata
 * is named whatever the records are, because a transaction which only allocates
 * identifiers rewrites the identifier map and the allocator index without a record
 * (`graph_state.js` `withUserOperation`).
 */

const {
    GRAPH_SCHEME_KEY,
    IDENTIFIERS_KEY,
    LAST_NODE_INDEX_KEY,
    journalKeyToString,
    nodeIdentifierToString,
} = require('../database');
const {
    compareJournalSequence,
    isJournalError,
    isWriterStateRecord,
    journalAuthorToString,
    journalSequenceAtFrontier,
    nodeKeyToCanonicalString,
    successorJournalSequence,
    suffixReaderOf,
    ZERO_JOURNAL_SEQUENCE,
} = require('../journal');
const {
    JOURNAL_RETAINED_STATE_KEY,
    makeJournalOccurrenceKeyOfCanonical,
    makeJournalRecordKey,
    readJournalSource,
    retainedShardKeyText,
} = require('../journal_store');

/** @typedef {ReturnType<import('../database/root_database').RootDatabase['replicaJournalSublevel']>} JournalSublevel */
/** @typedef {import('../database/identifier_lookup').IdentifierLookup} IdentifierLookup */
/** @typedef {import('../journal/emission').CommittedWriterState} CommittedWriterState */
/** @typedef {import('../journal/types').JournalAuthor} JournalAuthor */
/** @typedef {import('../journal/types').JournalSequence} JournalSequence */

/** The replica-level metadata keys no Journal record writes. */
const REPLICA_METADATA_KEYS = ['!global!version', '!global!' + GRAPH_SCHEME_KEY, '!global!fingerprint'];

/** The single keys a publication, or a transaction that only allocates, may rewrite. */
const PUBLICATION_SINGLE_KEYS = [
    '!global!' + IDENTIFIERS_KEY,
    '!global!' + LAST_NODE_INDEX_KEY,
    '!journal!state',
    '!journal!' + journalKeyToString(JOURNAL_RETAINED_STATE_KEY),
];

/**
 * The highest coordinate a committed writer state retains for one writer: the local
 * writer's head for the local writer, the committed frontier for every other.
 *
 * @param {CommittedWriterState} state
 * @param {JournalAuthor} author
 * @returns {JournalSequence}
 */
function retainedThrough(state, author) {
    const frontier = journalSequenceAtFrontier(state.committedFrontier, author);
    if (journalAuthorToString(author) !== journalAuthorToString(state.localWriter)) {
        return frontier;
    }
    return compareJournalSequence(state.writerHead, frontier) > 0 ? state.writerHead : frontier;
}

/**
 * Every writer either committed state names.
 *
 * @param {CommittedWriterState} first
 * @param {CommittedWriterState} second
 * @returns {Array<JournalAuthor>}
 */
function writersOf(first, second) {
    /** @type {Map<string, JournalAuthor>} */
    const writers = new Map();
    for (const state of [first, second]) {
        writers.set(journalAuthorToString(state.localWriter), state.localWriter);
        for (const [author] of state.committedFrontier) {
            writers.set(journalAuthorToString(author), author);
        }
    }
    return [...writers.values()];
}

/**
 * The inner key of one Journal record.
 *
 * @param {JournalAuthor} author
 * @param {JournalSequence} sequence
 * @returns {string | undefined}
 */
function recordInnerKey(author, sequence) {
    const key = makeJournalRecordKey(author, sequence);
    return key instanceof Error ? undefined : '!journal!' + journalKeyToString(key);
}

/**
 * Every node downstream of `touched` in the schema DAG, `touched` included.
 *
 * @param {Iterable<string>} nodeKeyStrings
 * @param {ReadonlySet<string>} touched
 * @param {(nodeKeyString: string) => ReadonlyArray<string>} currentInputKeysOfNode
 * @returns {Set<string>}
 */
function downstreamClosure(nodeKeyStrings, touched, currentInputKeysOfNode) {
    /** @type {Set<string>} */
    const closure = new Set(touched);
    if (touched.size === 0) {
        return closure;
    }
    /** @type {Map<string, string[]>} */
    const dependents = new Map();
    for (const node of nodeKeyStrings) {
        for (const input of currentInputKeysOfNode(node)) {
            const existing = dependents.get(input);
            if (existing === undefined) dependents.set(input, [node]);
            else existing.push(node);
        }
    }
    const pending = [...touched];
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
        for (const dependent of dependents.get(current) ?? []) {
            if (!closure.has(dependent)) {
                closure.add(dependent);
                pending.push(dependent);
            }
        }
    }
    return closure;
}

/**
 * @typedef {object} SuffixKeysRequest
 * @property {CommittedWriterState} fromState - The earlier copy's committed writer state.
 * @property {(innerKey: string) => Promise<string | undefined>} fromText - The text the
 *   earlier copy holds for an inner key, in the form `toText` gives it.
 * @property {CommittedWriterState} toState - The current replica's committed writer state.
 * @property {(innerKey: string) => Promise<string | undefined>} toText - The text the
 *   current replica holds for an inner key.
 * @property {JournalSublevel} toJournal - The current replica's raw journal sublevel.
 * @property {() => Promise<IdentifierLookup | undefined>} fromIdentifiers - The earlier
 *   copy's identifier map, read only when some node changed.
 * @property {() => Promise<IdentifierLookup | undefined>} toIdentifiers - The current
 *   replica's identifier map, read only when some node changed.
 * @property {() => Promise<Iterable<string> | undefined>} nodeKeyStrings - Every node the
 *   current retained state names, over which the downstream closure is taken; asked for
 *   only when some record names a node.
 * @property {(nodeKeyString: string) => ReadonlyArray<string>} currentInputKeysOfNode
 */

/**
 * @typedef {object} SuffixKeys
 * @property {Set<string>} keys - The inner keys in which the two copies may differ.
 * @property {number} records - Journal records read between the two frontiers.
 * @property {number} nodes - Nodes in the closure.
 */

/**
 * The inner keys in which the current replica may differ from an earlier copy of it.
 *
 * @param {SuffixKeysRequest} request
 * @returns {Promise<SuffixKeys | undefined>}
 */
async function keysChangedSince(request) {
    const { fromState, fromText, toState, toText, toJournal } = request;
    for (const innerKey of REPLICA_METADATA_KEYS) {
        if (await fromText(innerKey) !== await toText(innerKey)) {
            return undefined;
        }
    }
    if (journalAuthorToString(toState.localWriter) !== journalAuthorToString(fromState.localWriter)) {
        return undefined;
    }
    const writers = writersOf(toState, fromState);
    for (const author of writers) {
        const behind = retainedThrough(fromState, author);
        if (compareJournalSequence(behind, retainedThrough(toState, author)) > 0) {
            return undefined;
        }
        if (compareJournalSequence(behind, ZERO_JOURNAL_SEQUENCE) === 0) {
            continue;
        }
        const innerKey = recordInnerKey(author, behind);
        if (innerKey === undefined) {
            return undefined;
        }
        const text = await fromText(innerKey);
        if (text === undefined || text !== await toText(innerKey)) {
            return undefined;
        }
    }

    // The records between the two frontiers, read from the current journal from the
    // first coordinate the earlier copy lacks.
    const source = await readJournalSource(toJournal, toState);
    if (source instanceof Error) {
        return undefined;
    }
    /** @type {Set<string>} */
    const keys = new Set(PUBLICATION_SINGLE_KEYS);
    /** @type {Set<string>} */
    const touched = new Set();
    let records = 0;
    for (const author of writers) {
        const from = successorJournalSequence(retainedThrough(fromState, author));
        if (isJournalError(from) || from instanceof Error) {
            return undefined;
        }
        if (compareJournalSequence(from, retainedThrough(toState, author)) > 0) {
            continue;
        }
        const reader = suffixReaderOf(source, author, from);
        for (let record = await reader.nextRecord(); record !== undefined; record = await reader.nextRecord()) {
            records += 1;
            const innerKey = recordInnerKey(record.id.author, record.id.sequence);
            if (innerKey === undefined) {
                return undefined;
            }
            keys.add(innerKey);
            if (!isWriterStateRecord(record)) {
                touched.add(nodeKeyToCanonicalString(record.node));
            }
        }
        if (reader.failure() !== undefined) {
            return undefined;
        }
    }

    const { currentInputKeysOfNode, toIdentifiers } = request;
    /** @type {Set<string>} */
    let closure = new Set();
    if (touched.size > 0) {
        const nodeKeyStrings = await request.nodeKeyStrings();
        if (nodeKeyStrings === undefined) {
            return undefined;
        }
        closure = downstreamClosure(nodeKeyStrings, touched, currentInputKeysOfNode);
    }
    if (closure.size > 0) {
        const before = await request.fromIdentifiers();
        const now = await toIdentifiers();
        if (before === undefined || now === undefined) {
            return undefined;
        }
        /** @param {string} node */
        const identifiersOfNode = (node) => {
            /** @type {Set<string>} */
            const identifiers = new Set();
            for (const lookup of [before, now]) {
                const id = lookup.keyToId.get(node);
                if (id !== undefined) identifiers.add(nodeIdentifierToString(id));
            }
            return identifiers;
        };
        for (const node of closure) {
            for (const id of identifiersOfNode(node)) {
                for (const sublevel of ['values', 'freshness', 'timestamps', 'valid']) {
                    keys.add('!' + sublevel + '!' + id);
                }
            }
            keys.add('!journal!' + journalKeyToString(makeJournalOccurrenceKeyOfCanonical(node)));
            keys.add('!journal!' + retainedShardKeyText(node));
            // A changed node can change the validity row of each of its inputs.
            for (const input of currentInputKeysOfNode(node)) {
                for (const id of identifiersOfNode(input)) {
                    keys.add('!valid!' + id);
                }
            }
        }
    }
    return { keys, records, nodes: closure.size };
}

module.exports = {
    downstreamClosure,
    keysChangedSince,
};
