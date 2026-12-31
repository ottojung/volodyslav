/**
 * Knowing that the inactive replica is a faithful projection of its own Journal.
 *
 * A synchronization stages into the inactive replica and then moves the replica pointer
 * (`incremental-graph-synchronization.md` REQ-SYNC-02). Rebuilding the inactive replica
 * from scratch before each synchronization costs the whole graph. Instead, the replica
 * the pointer leaves keeps the state it had while it was active, so it is a faithful
 * projection of its own Journal, and that Journal is a prefix of the active replica's.
 * Before the next synchronization stages into it, it is brought up to the active
 * replica by the records between the two Journals' committed frontiers
 * (`journal_publish/replica_catch_up.js`), which is work proportional to those records.
 *
 * That holds only while nothing else writes the inactive replica. This module keeps the
 * one fact needed to know it: the `mirror` key of the root `_meta` sublevel names the
 * replica the pointer last left and the Journal state it held at that moment. Every
 * move of the pointer records it in the same batch as the pointer. Every later write of
 * that replica deletes it in the same batch as the write, through the root database's
 * prewrite hook, and every range clear which may reach it deletes it first. A Journal
 * state the hook did not see written, as an older build the installation was rolled
 * back to writes it, no longer matches the recorded one. The key is therefore present
 * and matching exactly while the inactive replica is still what it was when the
 * pointer left it, as far as this build and the Journal state can tell. An older build's
 * write that changes neither the Journal state nor the replica's version, graph scheme or
 * fingerprint, which the catch-up also compares, is not detected; such a build's interrupted
 * scan into the inactive replica writes the peer's fingerprint among its first keys.
 *
 * The key holds a replica name and a digest of Journal state text, so it carries no
 * transport locator (`$id-4373538486707762`), and `_meta` is never rendered.
 */

const crypto = require('crypto');

/**
 * Set to `true` on an operation that replaces rows of a replica by other rows that
 * stand for the same Journal and the same projection: dropping a Journal range to the
 * cache folder and bringing it back (`journal_rows_raw.js`). Such a write leaves the
 * replica what it was, so it keeps the `mirror` marker.
 */
const KEEPS_REPLICA_MEANING = Symbol('keeps-replica-meaning');

/** The `_meta` key that names the faithful inactive replica. */
const MIRROR_KEY = 'mirror';

/** The mark of a replica with no committed Journal state. */
const ABSENT_STATE = 'absent';

/**
 * The digest of a replica's stored Journal state text, or `absent`.
 *
 * @param {string | undefined} stateText
 * @returns {string}
 */
function mirrorStateMark(stateText) {
    if (stateText === undefined) {
        return ABSENT_STATE;
    }
    return crypto.createHash('sha256').update(stateText, 'utf8').digest('hex');
}

/**
 * The `mirror` value recorded when the pointer leaves `replica`.
 *
 * @param {string} replica
 * @param {string | undefined} stateText
 * @returns {string}
 */
function mirrorMarkerValue(replica, stateText) {
    return JSON.stringify({ replica, state: mirrorStateMark(stateText) });
}

/**
 * @typedef {object} MirrorMarker
 * @property {string} replica - The replica the pointer last left.
 * @property {string} state - `mirrorStateMark` of the Journal state it held then.
 */

/**
 * @param {unknown} value
 * @returns {MirrorMarker | undefined}
 */
function parseMirrorMarker(value) {
    if (typeof value !== 'string') {
        return undefined;
    }
    try {
        const parsed = JSON.parse(value);
        if (typeof parsed?.replica === 'string' && typeof parsed?.state === 'string') {
            return { replica: parsed.replica, state: parsed.state };
        }
    } catch {
        return undefined;
    }
    return undefined;
}

/**
 * The replica whose writes must delete the `mirror` key, shared between the root
 * database's prewrite hook and the `RootDatabase` that moves the pointer.
 *
 * @typedef {object} MirrorWatch
 * @property {string | undefined} replica
 */

/** @returns {MirrorWatch} */
function makeMirrorWatch() {
    return { replica: undefined };
}

module.exports = {
    KEEPS_REPLICA_MEANING,
    MIRROR_KEY,
    makeMirrorWatch,
    mirrorMarkerValue,
    mirrorStateMark,
    parseMirrorMarker,
};
