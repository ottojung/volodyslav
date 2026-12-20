/**
 * The process's in-memory copy of each database's retained replay state.
 *
 * Reading the retained replay state from its shards costs work proportional to the whole
 * graph. An ordinary publication and a synchronization each maintain the state
 * incrementally, so once it is in memory neither needs to read it again: they only need
 * to know that the copy they hold describes the database as it is on disk. That is what
 * this registry records. An entry names the database by its fingerprint, the replica the
 * state describes, the database version and graph scheme it was derived under, and the
 * committed writer state it was published with. A caller hands in what it just read from
 * disk, and receives the copy only when all of them match; otherwise it reads the state
 * from its shards.
 *
 * The registry is process-wide rather than held by one open `RootDatabase`, because the
 * production synchronization closes the interface's database and opens its own: a copy
 * held by the closed instance would never reach it. It holds only a cache of persisted
 * state, keyed by everything that state depends on, so a missing or dropped entry costs
 * one read of the shards and never changes a result.
 *
 * Taking an entry removes it. A caller which maintains the state in place and then fails
 * to publish therefore never leaves a copy that has run ahead of the disk behind; it puts
 * the state back only after its publication's batch has succeeded, under the committed
 * writer state that batch wrote. Any other path that changes the committed writer state
 * or moves the replica pointer makes the entry stale, and a stale entry is never returned.
 */

/** @typedef {import('../journal_retained').RetainedReplayState} RetainedReplayState */

/** A process holds one database; tests hold a few at a time. */
const MAXIMUM_ENTRIES = 4;

/** @type {Map<string, {replica: string, scope: string, committedText: string, retained: RetainedReplayState}>} */
const entries = new Map();

/**
 * Take the in-memory retained state of a database, if it describes the given cut.
 *
 * @param {string} fingerprint
 * @param {string} replica
 * @param {string} scope - `retainedStateScope` of the replica's version and graph scheme.
 * @param {string} committedText - The committed writer state just read from disk,
 *   serialized as `serializeWriterState` serializes it.
 * @returns {RetainedReplayState | undefined}
 */
function takeRetainedState(fingerprint, replica, scope, committedText) {
    const entry = entries.get(fingerprint);
    entries.delete(fingerprint);
    if (entry === undefined || entry.replica !== replica || entry.scope !== scope ||
        entry.committedText !== committedText) {
        return undefined;
    }
    return entry.retained;
}

/**
 * Keep the retained state a successful publication left, under the cut it published.
 *
 * @param {string} fingerprint
 * @param {string} replica
 * @param {string} scope
 * @param {string} committedText
 * @param {RetainedReplayState} retained
 * @returns {void}
 */
function keepRetainedState(fingerprint, replica, scope, committedText, retained) {
    entries.delete(fingerprint);
    entries.set(fingerprint, { replica, scope, committedText, retained });
    while (entries.size > MAXIMUM_ENTRIES) {
        const oldest = entries.keys().next();
        if (oldest.done === true) break;
        entries.delete(oldest.value);
    }
}

/**
 * The part of a registry key which names what the retained state was derived under.
 *
 * @param {unknown} version - The replica's stored database version.
 * @param {unknown} graphScheme - The replica's stored graph scheme.
 * @returns {string}
 */
function retainedStateScope(version, graphScheme) {
    return JSON.stringify([version ?? null, graphScheme ?? null]);
}

module.exports = {
    keepRetainedState,
    retainedStateScope,
    takeRetainedState,
};
