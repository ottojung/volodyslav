/**
 * The runs of Journal rows that may be dropped now, for a drop pass to choose from
 * (`docs/specs/skrynia-local-storage-limit.md`, "What may be dropped", "The stub").
 *
 * For each writer this device's last confirmed published state covers, each replica's
 * rows from the first coordinate up to the last one that may be dropped (the end of its
 * sealed segments and pages, below the published end and below each replica's last kept
 * row) are cut into runs: consecutive rows under 4 KiB, of at most about 1 MiB packed,
 * and every larger row alone. Rows already dropped end a run. The inactive replica's
 * rows are proposed too: a run both replicas hold alike is one candidate whose bytes are
 * both copies, since one drop frees both, and a run only one of them holds as rows is a
 * candidate of its own. `dropJournalRange` checks each run again, in each replica
 * (`eligibility.js`); this only proposes them.
 */

const skrynia = require('../../../skrynia');
const { journalKeyToString, journalTextToString, stringToJournalKey } = require('../database');
const { looksLikeStub, recordKeyText, sequenceOfRecordKey } = require('../journal_store');
const { withJoinedTransport } = require('../skrynia_sync');
const { liveDatabaseAccess } = require('../browser_storage');
const { LARGE_ROW_BYTES, activeVersion, lastKept, publishedCover } = require('./eligibility');

/** @typedef {import('./drop').JournalCacheCapabilities} JournalCacheCapabilities */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../browser_storage').ExclusiveDatabase} ExclusiveDatabase */

/** A run is cut once its packed rows reach this many bytes. */
const RANGE_BYTES = 1024 * 1024;

/**
 * One run of one writer's rows that may be dropped.
 * @typedef {{ author: string, from: bigint, to: bigint, bytes: number }} JournalDropCandidate
 */

/**
 * @param {RootDatabase} db
 * @param {'x' | 'y'} replica
 * @param {string} author
 * @param {bigint} limit - The last coordinate that may be dropped.
 * @returns {Promise<Array<JournalDropCandidate>>}
 */
async function runsOf(db, replica, author, limit) {
    /** @type {Array<JournalDropCandidate>} */
    const runs = [];
    /** @type {JournalDropCandidate | undefined} */
    let run = undefined;
    const close = () => {
        if (run !== undefined) runs.push(run);
        run = undefined;
    };
    if (limit < BigInt(1)) return runs;
    const journal = db.schemaStorageForReplica(replica).journal;
    for await (const [rawKey, rawText] of journal.entries({
        gte: stringToJournalKey(recordKeyText(author, BigInt(1))), lte: stringToJournalKey(recordKeyText(author, limit)),
    })) {
        const key = journalKeyToString(rawKey);
        const text = journalTextToString(rawText);
        const sequence = sequenceOfRecordKey(key);
        if (sequence === undefined || looksLikeStub(text)) {
            close();
            continue;
        }
        const bytes = skrynia.utf8(key + '\t' + text + '\n').length;
        if (run !== undefined && (run.to + BigInt(1) !== sequence || run.bytes + bytes > RANGE_BYTES)) close();
        if (skrynia.utf8(text).length >= LARGE_ROW_BYTES) {
            close();
            runs.push({ author, from: sequence, to: sequence, bytes });
            continue;
        }
        if (run === undefined) run = { author, from: sequence, to: sequence, bytes };
        else run = { author, from: run.from, to: sequence, bytes: run.bytes + bytes };
    }
    close();
    return runs;
}

/**
 * The runs of both replicas as candidates: one run both hold is one candidate with the
 * bytes of both copies, in the order first proposed.
 * @param {ReadonlyArray<JournalDropCandidate>} runs
 * @returns {Array<JournalDropCandidate>}
 */
function mergedRuns(runs) {
    /** @type {Map<string, JournalDropCandidate>} */
    const byRun = new Map();
    for (const run of runs) {
        const name = run.author + '|' + String(run.from) + '|' + String(run.to);
        const known = byRun.get(name);
        byRun.set(name, known === undefined ? run : { ...known, bytes: known.bytes + run.bytes });
    }
    return [...byRun.values()];
}

/**
 * Every run of Journal rows of the live browser database that may be dropped now.
 * @param {JournalCacheCapabilities} capabilities
 * @param {ExclusiveDatabase} [access] - How the database is reached; by default the live one is opened.
 * @param {import('../skrynia_sync').JoinedTransport} [transport] - A transport the caller keeps open; by default one is opened.
 * @returns {Promise<Array<JournalDropCandidate>>}
 */
async function journalDropCandidates(capabilities, access = liveDatabaseAccess(capabilities), transport = undefined) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return [];
    const cover = await withJoinedTransport(capabilities, transport, async ({ store }) => publishedCover(await store.readPublished()));
    if (cover === undefined) return [];
    const authors = cover.authors;
    const found = await access(async (db) => {
        /** @type {Array<JournalDropCandidate>} */
        const all = [];
        for (const [author, covered] of authors) {
            let limit = covered.sealedEnd < covered.end - BigInt(1) ? covered.sealedEnd : covered.end - BigInt(1);
            const replicas = [db.currentReplicaName(), db.otherReplicaName()];
            for (const replica of replicas) {
                const kept = await lastKept(db, replica, author);
                if (kept !== undefined && kept - BigInt(1) < limit) limit = kept - BigInt(1);
            }
            const active = await activeVersion(db);
            for (const replica of replicas) {
                // A replica at another version than the published one, or than the active
                // replica (left behind by an interrupted cut-over), may drop nothing (`eligibility.js`).
                const version = await db.schemaStorageForReplica(replica).global.get('version');
                if (version !== cover.databaseVersion || version !== active) continue;
                all.push(...await runsOf(db, replica, author, limit));
            }
        }
        return mergedRuns(all);
    });
    return found ?? [];
}

module.exports = {
    journalDropCandidates,
};
