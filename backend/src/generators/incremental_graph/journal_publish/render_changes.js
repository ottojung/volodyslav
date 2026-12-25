/**
 * The keys a checkpoint must render: those in which the active replica differs from the
 * rendered tree, from the Journal records between them.
 *
 * The rendered tree is the projection of the Journal as it stood when it was rendered,
 * and the active replica is the projection of the Journal now, so they differ only in
 * the keys the records between the two reach (`journal_suffix_keys.js`). The earlier
 * side is read from the tree itself: the rendered committed writer state, the record at
 * each rendered frontier and the rendered metadata, so a tree that is not the projection
 * of a prefix of the current Journal is told apart and rendered in full.
 *
 * The downstream closure is taken over the nodes the retained state names. The process
 * keeps that state between publications (`journal_store/retained_registry.js`), so a
 * checkpoint after a publication reads none of it from disk. A checkpoint which finds no
 * copy, as the first one after a restart, reads it from its shards once, and only when
 * some new record names a node, and leaves it for the next publication, which would read
 * it then otherwise.
 *
 * It is reached through `render/incremental.js` at checkpoint time, not from the
 * `database` barrel, so it needs no load-time edge between the two barrels.
 */

const { GRAPH_SCHEME_KEY, IDENTIFIERS_KEY, makeIdentifierLookup, parseGraphScheme } = require('../database');
const { isJournalError, makeJournalAuthor } = require('../journal');
const {
    deserializeWriterState,
    keepRetainedState,
    peekRetainedState,
    persistedShardIntegrity,
    readCommittedWriterState,
    readRetainedReplayState,
    retainedStateScope,
    serializeWriterState,
} = require('../journal_store');
const { makeCurrentInputKeysOfNode } = require('../journal_bootstrap_startup');
const { keysChangedSince } = require('./journal_suffix_keys');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/root_database').ReplicaName} ReplicaName */
/** @typedef {import('../journal_retained').RetainedReplayState} RetainedReplayState */

/**
 * @typedef {object} RenderChangesRequest
 * @property {RootDatabase} database
 * @property {ReplicaName} replica - The active replica.
 * @property {string} renderedState - The text of the committed writer state the tree
 *   renders.
 * @property {(innerKey: string) => Promise<string | undefined>} renderedText - The text
 *   of a key's file in the tree, if it has one.
 * @property {(innerKey: string) => Promise<string | undefined>} currentText - The text a
 *   key's file would hold if it were rendered from the active replica now.
 * @property {(raw: string, innerKey: string) => unknown} parseRendered - A file's text as
 *   the value the key would hold.
 */

/**
 * @typedef {object} RenderChanges
 * @property {Set<string>} keys - The inner keys to render.
 * @property {number} records - Journal records read since the rendered state.
 * @property {number} nodes - Nodes in the closure.
 */

/**
 * The merge rule lookup of a state read only for its heads, which no merge rule may be
 * asked of.
 * @type {import('../journal').MergeOf}
 */
function mergeRulesUnavailable(nodeKey) {
    throw new Error("a checkpoint render read a merge rule of " + String(nodeKey.head));
}

/**
 * The retained state of the active replica as the process holds it, read from its shards
 * when the process holds none.
 *
 * @param {RootDatabase} database
 * @param {ReplicaName} replica
 * @param {import('../journal/emission').CommittedWriterState} committed
 * @param {(nodeKeyString: string) => ReadonlyArray<string>} currentInputKeysOfNode
 * @returns {Promise<RetainedReplayState | undefined>}
 */
async function retainedStateOf(database, replica, committed, currentInputKeysOfNode) {
    const storage = database.schemaStorageForReplica(replica);
    const fingerprint = database.getFingerprint();
    const scope = retainedStateScope(
        await storage.global.get('version'), await storage.global.get(GRAPH_SCHEME_KEY)
    );
    const committedText = JSON.stringify(serializeWriterState(committed));
    const held = peekRetainedState(
        fingerprint, replica, scope, committedText, await persistedShardIntegrity(storage.journal)
    );
    if (held !== undefined) {
        return held;
    }
    const localWriter = makeJournalAuthor(fingerprint);
    if (isJournalError(localWriter)) {
        return undefined;
    }
    // A render reads only the retained heads, so it reads the state without the merge
    // rules; every operation which takes the cached state installs its own, as it
    // installs its own current inputs.
    const read = await readRetainedReplayState(storage.journal, {
        localWriter,
        currentInputKeysOfNode,
        mergeOf: mergeRulesUnavailable,
    });
    if (read === undefined || read instanceof Error) {
        return undefined;
    }
    keepRetainedState(fingerprint, replica, scope, committedText, read);
    return read;
}

/**
 * The keys a checkpoint must render, or `undefined` when it must render in full.
 *
 * @param {RenderChangesRequest} request
 * @returns {Promise<RenderChanges | undefined>}
 */
async function keysChangedSinceRender(request) {
    const { database, replica, renderedState, renderedText, currentText, parseRendered } = request;
    const fingerprint = database.getFingerprint();
    /** @type {unknown} */
    let decoded;
    try {
        decoded = JSON.parse(renderedState);
    } catch {
        return undefined;
    }
    const fromState = deserializeWriterState(decoded, fingerprint);
    if (isJournalError(fromState)) {
        return undefined;
    }
    const storage = database.schemaStorageForReplica(replica);
    const toState = await readCommittedWriterState(storage.journal, fingerprint, true);
    if (isJournalError(toState)) {
        return undefined;
    }
    const scheme = await storage.global.get(GRAPH_SCHEME_KEY);
    if (typeof scheme !== 'string') {
        return undefined;
    }
    const template = makeCurrentInputKeysOfNode(parseGraphScheme(scheme));
    /** @param {string} nodeKeyString */
    const currentInputKeysOfNode = (nodeKeyString) => template(nodeKeyString) ?? [];
    const identifiersKey = '!global!' + IDENTIFIERS_KEY;
    /** @param {unknown} raw */
    const lookupOf = (raw) => {
        if (!Array.isArray(raw)) return undefined;
        const lookup = makeIdentifierLookup(raw);
        return isJournalError(lookup) || lookup instanceof Error ? undefined : lookup;
    };
    return await keysChangedSince({
        fromState,
        fromText: renderedText,
        toState,
        toText: currentText,
        toJournal: database.replicaJournalSublevel(replica),
        fromIdentifiers: async () => {
            const text = await renderedText(identifiersKey);
            if (text === undefined) return undefined;
            /** @type {unknown} */
            let raw;
            try {
                raw = parseRendered(text, identifiersKey);
            } catch {
                return undefined;
            }
            return lookupOf(raw);
        },
        // The stored map, the same value the checkpoint renders, rather than the open
        // database's copy in memory.
        toIdentifiers: async () => lookupOf(await storage.global.get(IDENTIFIERS_KEY)),
        nodeKeyStrings: async () =>
            (await retainedStateOf(database, replica, toState, currentInputKeysOfNode))?.heads.keys(),
        currentInputKeysOfNode,
    });
}

module.exports = {
    keysChangedSinceRender,
};
