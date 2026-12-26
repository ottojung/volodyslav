/**
 * The order in which a drop pass tries its candidates
 * (`docs/specs/skrynia-local-storage-limit.md`, "What gets dropped, and when").
 *
 * Every candidate is scored, and the highest score goes first:
 *
 *     score = (days since last use + 1) × bytes
 *
 * Ages and sizes only, never what the bytes mean. An item fetched back from vau.place
 * in the last 24 hours is left out, as long as the bytes so protected stay under a
 * quarter of the limit; beyond that the oldest protections lapse first. An item with no
 * known time counts as first seen now: the pass records that time for it.
 */

const { accessTimes } = require('../database');

/** @typedef {import('../database/access_times').AccessTimes} AccessTimes */
/** @typedef {import('../database/access_times').StoredAccessTimes} StoredAccessTimes */

/** How long an item fetched back stays out of the drop pass. */
const FETCH_PROTECTION_MILLIS = 24 * 60 * 60 * 1000;

/**
 * One item the pass may try to drop. `item` is its name in the access table.
 * @typedef {{ kind: 'value', item: string, bytes: number, sha256: string }
 *   | { kind: 'journal', item: string, bytes: number, author: string, from: bigint, to: bigint }
 *   | { kind: 'media', item: string, bytes: number, path: string }} Candidate
 */

/**
 * What the ordering decided.
 * @typedef {object} Ordered
 * @property {Array<Candidate>} order - The candidates to try, highest score first.
 * @property {Array<string>} firstSeen - Items with no known time, now recorded as used today.
 * @property {number} protectedBytes - The bytes of candidates left out because they were fetched recently.
 */

/**
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
function compareNumbers(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The candidates fetched back within the protection window that stay protected: the
 * newest ones, as long as their bytes together stay within a quarter of the limit.
 * @param {ReadonlyArray<Candidate>} candidates
 * @param {(item: string) => number | undefined} fetchedAt
 * @param {number} nowMillis
 * @param {number} limitBytes
 * @returns {Set<string>}
 */
function protectedItems(candidates, fetchedAt, nowMillis, limitBytes) {
    const recent = candidates
        .map((candidate) => ({ candidate, at: fetchedAt(candidate.item) }))
        .filter(({ at }) => at !== undefined && nowMillis - at < FETCH_PROTECTION_MILLIS)
        .sort((a, b) => compareNumbers(b.at ?? 0, a.at ?? 0));
    /** @type {Set<string>} */
    const kept = new Set();
    let bytes = 0;
    for (const { candidate } of recent) {
        // Older protections lapse first: keep the newest that fit. One that does not fit
        // lapses alone, and older ones that still fit stay protected.
        if (bytes + candidate.bytes > limitBytes / 4) continue;
        bytes += candidate.bytes;
        kept.add(candidate.item);
    }
    return kept;
}

/**
 * Score and sort the candidates of one pass.
 * @param {object} input
 * @param {ReadonlyArray<Candidate>} input.candidates
 * @param {StoredAccessTimes} input.stored - What the access table holds.
 * @param {AccessTimes} input.times - The engine's times in memory.
 * @param {number} input.nowMillis
 * @param {number} input.limitBytes
 * @returns {Ordered}
 */
function orderCandidates({ candidates, stored, times, nowMillis, limitBytes }) {
    const today = accessTimes.dayOfMillis(nowMillis);
    /** @param {string} item */
    const fetchedAt = (item) => times.fetchedSinceStartup.get(item) ?? stored.fetched.get(item);
    const kept = protectedItems(candidates, fetchedAt, nowMillis, limitBytes);
    /** @type {Array<string>} */
    const firstSeen = [];
    let protectedBytes = 0;
    /** @type {Array<{ candidate: Candidate, score: number }>} */
    const scored = [];
    for (const candidate of candidates) {
        if (kept.has(candidate.item)) {
            protectedBytes += candidate.bytes;
            continue;
        }
        // A use not yet written out is a use today; one written out is in the table.
        let day = times.pending.has(candidate.item) ? today : stored.used.get(candidate.item);
        if (day === undefined) {
            firstSeen.push(candidate.item);
            day = today;
        }
        const days = Math.max(0, today - day);
        scored.push({ candidate, score: (days + 1) * candidate.bytes });
    }
    scored.sort((a, b) => compareNumbers(b.score, a.score) || (a.candidate.item < b.candidate.item ? -1 : a.candidate.item > b.candidate.item ? 1 : 0));
    return { order: scored.map(({ candidate }) => candidate), firstSeen, protectedBytes };
}

module.exports = {
    FETCH_PROTECTION_MILLIS,
    orderCandidates,
};
