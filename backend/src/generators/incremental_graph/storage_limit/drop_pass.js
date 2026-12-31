/**
 * The drop pass (`docs/specs/skrynia-local-storage-limit.md`, "Dropping: upload first,
 * then drop", "What gets dropped, and when", "When things go wrong").
 *
 * When the counted total is over the limit, the pass gathers every candidate of every
 * kind, scores and sorts them (`order.js`), and drops them highest score first until
 * the total is at or under 90% of the limit. Each item goes through its kind's own drop
 * step, which checks it under the exclusive lock, uploads it with no lock held and
 * checks it again before its local batch (`valueCache.dropBlob`,
 * `journalCache.dropJournalRange`), or, for a file's contents, checks and drops them
 * under the exclusive lock (`valueCache.dropMediaContents`). A step that refuses its
 * item leaves it local, and the pass goes on with the next.
 *
 * Before it counts, and again before it measures the total it reports, the pass deletes
 * the blobs no value names any more (the write hook deletes them with their last name,
 * so this is the safety net), which is local, so it never drops data to make room that
 * garbage takes and never reports garbage as stored. It stops once its estimate reaches
 * 90% of the limit; when the total it then measures is still over the limit (saves
 * wrote meanwhile, or a drop freed less than counted), it says `again-soon` and the
 * schedule runs the next pass soon, and only a pass that tried every candidate says
 * `nothing-left`.
 *
 * Nothing is dropped offline, with no cache folder, or when the cache folder cannot be
 * reached: the total stays over the limit, and the result says why. When the cache
 * folder is full, the pass runs the cache cleanup and tries the same item once more,
 * and stops if the folder is still full.
 *
 * Passes and cache cleanups run one at a time in one queue, so a cleanup never runs
 * while a pass holds uploaded items it has not dropped yet.
 */

const skrynia = require('../../../skrynia');
const { makeUniqueFunctor } = require('../../../unique_functor');
const { accessTimes } = require('../database');
const { liveDatabaseAccess, passDatabaseAccess, storedBytesUsage, tidyBeforeCounting } = require('../browser_storage');
const { isSkryniaTransportSelected, isUnreachableError, openJoinedTransport } = require('../skrynia_sync');
const { dropJournalRange } = require('../journal_cache');
const { cleanUpCacheFolder, dropBlob, dropMediaContents, isCacheItemPinned, makeBlobIndex } = require('../value_cache');
const { gatherCandidates } = require('./candidates');
const { orderCandidates } = require('./order');

/** @typedef {import('./order').Candidate} Candidate */
/** @typedef {import('./candidates').StorageLimitCapabilities} StorageLimitCapabilities */
/** @typedef {import('../browser_storage').ExclusiveDatabase} ExclusiveDatabase */
/** @typedef {import('../value_cache').KeptLocal} KeptLocal */
/** @typedef {import('../value_cache').DropShared} DropShared */
/** @typedef {import('../skrynia_sync').JoinedTransport} JoinedTransport */

/** The pass drops down to this share of the limit. */
const TARGET_SHARE = 0.9;

/**
 * The passes and cache cleanups of one browser run one at a time.
 */
const QUEUE_KEY = makeUniqueFunctor('storage-limit-queue').instantiate([]);

/**
 * Why a pass dropped nothing more:
 * - `offline`: the network is known to be down;
 * - `not-joined`: this browser has no folder on vau.place;
 * - `no-cache-folder`: it has no cache folder yet;
 * - `cache-unreachable`: an upload to the cache folder got no answer;
 * - `cache-full`: the cache folder stayed full after its cleanup;
 * - `cache-refused`: vau.place refused this browser's cache token (revoked or expired);
 * - `nothing-left`: every candidate was tried, and the total is still over the limit
 *   (what is left is not synced, in use, just fetched, or the floor);
 * - `again-soon`: the pass dropped what its estimate said was enough, but the total
 *   measured after it is still over the limit (values written meanwhile, or a drop that
 *   freed less than counted), so the next pass runs soon (`AGAIN_SOON_MILLIS`).
 * @typedef {'offline' | 'not-joined' | 'no-cache-folder' | 'cache-unreachable' | 'cache-full' | 'cache-refused' | 'nothing-left' | 'again-soon'} StopReason
 */

/**
 * @typedef {object} KindCount
 * @property {number} count
 * @property {number} bytes - The bytes the candidates dropped held, as the pass counted them.
 */

/**
 * What one pass did. `before` and `after` are the counted totals.
 * @typedef {object} DropPassResult
 * @property {number} limitBytes
 * @property {number} before
 * @property {number} after
 * @property {{ value: KindCount, journal: KindCount, media: KindCount }} dropped
 * @property {number} refused - Candidates their drop step refused.
 * @property {number} protectedBytes - Bytes left out because they were fetched recently.
 * @property {StopReason | undefined} stopped - Why the total may still be over the limit.
 */

/**
 * @param {number} limitBytes
 * @param {number} before
 * @returns {DropPassResult}
 */
function emptyResult(limitBytes, before) {
    return {
        limitBytes, before, after: before,
        dropped: { value: { count: 0, bytes: 0 }, journal: { count: 0, bytes: 0 }, media: { count: 0, bytes: 0 } },
        refused: 0, protectedBytes: 0, stopped: undefined,
    };
}

/**
 * Whether a step failed for want of vau.place: no answer, or busy or failing past the
 * client's retries (`isUnreachableError`).
 * @param {unknown} error
 * @returns {boolean}
 */
function isUnreachable(error) {
    return skrynia.isCacheUnreachableError(error) || isUnreachableError(error);
}

/**
 * Try to drop one candidate with its kind's own step.
 * @param {StorageLimitCapabilities} capabilities
 * @param {Candidate} candidate
 * @param {KeptLocal} keptLocal
 * @param {ExclusiveDatabase} access
 * @param {DropShared} shared
 * @returns {Promise<number | undefined>} - The bytes it freed, as candidates count them, or `undefined` when it was refused.
 */
async function dropOne(capabilities, candidate, keptLocal, access, shared) {
    if (candidate.kind === 'value') {
        if (isCacheItemPinned(candidate.sha256)) return undefined;
        return (await dropBlob(capabilities, candidate.sha256, keptLocal, access, shared)).status === 'dropped' ? candidate.bytes : undefined;
    }
    if (candidate.kind === 'journal') {
        const outcome = await dropJournalRange(capabilities, candidate.author, candidate.from, candidate.to, access, shared.transport);
        // A run both replicas hold counts both copies; a drop may free only one of them.
        return outcome.status === 'dropped' ? Math.min(candidate.bytes, outcome.bytes * outcome.replicas.length) : undefined;
    }
    return (await dropMediaContents(capabilities, candidate.path, shared.transport)).status === 'dropped' ? candidate.bytes : undefined;
}

/**
 * Try one candidate: the bytes it freed, `undefined` when it stays, or why the pass must
 * stop. vau.place busy or failing past the client's retries stops it as unreachable, and
 * a refusal for the grant's limits as a full cache folder. An upload the cache folder
 * could not settle under its name, or an object the step reads that is not there, is
 * skipped and logged. A refusal of the cache token (revoked or expired, or not covering
 * the key) or any other refusal stops the pass as refused, since every later upload
 * would be refused the same way.
 * @param {StorageLimitCapabilities} capabilities
 * @param {Candidate} candidate
 * @param {KeptLocal} keptLocal
 * @param {ExclusiveDatabase} access
 * @param {DropShared} shared
 * @returns {Promise<number | undefined | 'cache-full' | 'cache-unreachable' | 'cache-refused'>}
 */
async function attempt(capabilities, candidate, keptLocal, access, shared) {
    try {
        return await dropOne(capabilities, candidate, keptLocal, access, shared);
    } catch (error) {
        if (isUnreachable(error)) return 'cache-unreachable';
        if (skrynia.isCacheFolderFullError(error) || skrynia.isRefusal(error, 'grant_quota_exceeded')) return 'cache-full';
        if (skrynia.isRefusal(error, 'object_not_found')) {
            capabilities.logger.logWarning({ item: candidate.item, error }, 'An object a drop step reads is not on vau.place; the item stays local');
            return undefined;
        }
        if (skrynia.isGrantRefusedError(error)) {
            capabilities.logger.logWarning({ item: candidate.item, error }, 'vau.place refused an upload to the cache folder; the pass stops');
            return 'cache-refused';
        }
        if (!skrynia.isCacheUploadError(error)) throw error;
        capabilities.logger.logWarning({ item: candidate.item, error }, 'The cache folder holds other bytes under an item\'s name; the item stays local');
        return undefined;
    }
}

/**
 * Whether this browser can upload to its cache folder now, or why not, before its
 * transport is opened.
 * @param {StorageLimitCapabilities} capabilities
 * @returns {Promise<StopReason | undefined>}
 */
async function uploadRefusal(capabilities) {
    if (capabilities.grantTransport.reachable?.() === false) return 'offline';
    if (!(await isSkryniaTransportSelected(capabilities))) return 'not-joined';
    return undefined;
}

/**
 * The pass itself; the caller holds the queue. Its transport is opened once, for every
 * step of the pass.
 * @param {StorageLimitCapabilities} capabilities
 * @param {{ limitBytes: number, keptLocal: KeptLocal, access: ExclusiveDatabase }} options
 * @returns {Promise<DropPassResult | undefined>}
 */
async function runQueuedPass(capabilities, { limitBytes, keptLocal, access }) {
    // Blobs no value names any more are garbage, not data: they go first, locally, so
    // the pass counts and drops without them; a count whose drift could decide whether
    // the pass starts, or where it stops, is redone first too.
    await tidyBeforeCounting(capabilities, access, limitBytes, { thresholds: [limitBytes, TARGET_SHARE * limitBytes], floorShown: false });
    const usage = await storedBytesUsage(capabilities, access);
    if (usage === undefined) return undefined;
    const result = emptyResult(limitBytes, usage.storedBytes);
    if (usage.storedBytes <= limitBytes) return result;
    const refusal = await uploadRefusal(capabilities);
    if (refusal !== undefined) return { ...result, stopped: refusal };
    const transport = await openJoinedTransport(capabilities);
    try {
        if (transport.settings.cache === undefined) return { ...result, stopped: 'no-cache-folder' };
        return await dropUnderLimit(capabilities, { limitBytes, keptLocal, access }, { transport, index: makeBlobIndex() }, result, usage.storedBytes);
    } finally {
        await transport.store.close();
    }
}

/**
 * Drop candidates, highest score first, until the total is at 90% of the limit.
 * @param {StorageLimitCapabilities} capabilities
 * @param {{ limitBytes: number, keptLocal: KeptLocal, access: ExclusiveDatabase }} options
 * @param {DropShared} shared
 * @param {DropPassResult} result
 * @param {number} before - The counted total when the pass began.
 * @returns {Promise<DropPassResult | undefined>}
 */
async function dropUnderLimit(capabilities, { limitBytes, keptLocal, access }, shared, result, before) {
    const gathered = await gatherCandidates(capabilities, keptLocal, access, shared);
    if (gathered === undefined) return undefined;
    const times = accessTimes.accessTimesOf(capabilities);
    const nowMillis = capabilities.datetime.now().toMillis();
    const ordered = orderCandidates({ candidates: gathered.candidates, stored: gathered.stored, times, nowMillis, limitBytes });
    result.protectedBytes = ordered.protectedBytes;
    await recordTimes(access, gathered, ordered.firstSeen, times, nowMillis);
    const target = Math.floor(limitBytes * TARGET_SHARE);
    let estimate = before;
    let cleaned = false;
    let triedEvery = true;
    for (const candidate of ordered.order) {
        if (estimate <= target) {
            triedEvery = false;
            break;
        }
        let outcome = await attempt(capabilities, candidate, keptLocal, access, shared);
        if (outcome === 'cache-full' && !cleaned) {
            // Objects no stub names any more make room; the same item is tried once more.
            cleaned = true;
            await cleanUpCacheFolder(capabilities, access, shared.transport);
            outcome = await attempt(capabilities, candidate, keptLocal, access, shared);
        }
        if (typeof outcome === 'string') return await finish(capabilities, access, { ...result, stopped: outcome }, false);
        if (outcome === undefined) {
            result.refused += 1;
            continue;
        }
        result.dropped[candidate.kind].count += 1;
        result.dropped[candidate.kind].bytes += outcome;
        estimate -= outcome;
    }
    return await finish(capabilities, access, result, triedEvery);
}

/**
 * Write the first-seen times, and forget the times of items that are no candidates any
 * more and were not used since the engine started (dropped, deleted, or kept on the
 * device whatever the limit).
 * @param {ExclusiveDatabase} access
 * @param {import('./candidates').Gathered} gathered
 * @param {ReadonlyArray<string>} firstSeen
 * @param {import('../database/access_times').AccessTimes} times
 * @param {number} nowMillis
 * @returns {Promise<void>}
 */
async function recordTimes(access, gathered, firstSeen, times, nowMillis) {
    const today = accessTimes.dayOfMillis(nowMillis);
    const present = new Set([...gathered.candidates.map((candidate) => candidate.item), ...times.usedSinceStartup]);
    const known = new Set([...gathered.stored.used.keys(), ...gathered.stored.fetched.keys()]);
    const operations = [
        ...firstSeen.map((item) => accessTimes.usedRow(item, today)),
        ...[...known].filter((item) => !present.has(item)).flatMap((item) => accessTimes.forgetRows(item)),
    ];
    await access(async (db) => { await db.browserStorage()?.writeAccessRows(operations); });
}

/**
 * Measure the total after the pass, garbage collected first as before the pass, and say
 * why it is still over the limit: `nothing-left` only when every candidate was tried.
 * @param {StorageLimitCapabilities} capabilities
 * @param {ExclusiveDatabase} access
 * @param {DropPassResult} result
 * @param {boolean} triedEvery - Whether every candidate was tried.
 * @returns {Promise<DropPassResult>}
 */
async function finish(capabilities, access, result, triedEvery) {
    await tidyBeforeCounting(capabilities, access, result.limitBytes, { thresholds: [result.limitBytes], floorShown: false });
    const after = (await storedBytesUsage(capabilities, access))?.storedBytes ?? result.before;
    const over = after > result.limitBytes ? (triedEvery ? 'nothing-left' : 'again-soon') : undefined;
    return { ...result, after, stopped: result.stopped ?? over };
}

/**
 * Run one drop pass, after any pass or cache cleanup already running.
 * @param {StorageLimitCapabilities} capabilities
 * @param {{ limitBytes: number, keptLocal: KeptLocal, access?: ExclusiveDatabase }} options - `access`
 *   is how the database is reached; by default the live one is opened once for the pass.
 * @returns {Promise<DropPassResult | undefined>} - `undefined` when there is no browser database.
 */
async function runDropPass(capabilities, options) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return undefined;
    const given = options.access;
    return await capabilities.sleeper.withMutex(QUEUE_KEY, async () => {
        if (given !== undefined) return await runQueuedPass(capabilities, { ...options, access: given });
        // The live database is opened once for every step of the pass.
        const pass = passDatabaseAccess(capabilities);
        try {
            return await runQueuedPass(capabilities, { ...options, access: pass.access });
        } finally {
            await pass.close();
        }
    });
}

/**
 * Run the cache cleanup, after any pass or cleanup already running.
 * @param {StorageLimitCapabilities} capabilities
 * @param {ExclusiveDatabase} [access]
 * @returns {Promise<import('../value_cache').CacheCleanup>}
 */
async function runCacheCleanup(capabilities, access = liveDatabaseAccess(capabilities)) {
    return await capabilities.sleeper.withMutex(QUEUE_KEY, () => cleanUpCacheFolder(capabilities, access));
}

module.exports = {
    TARGET_SHARE,
    runCacheCleanup,
    runDropPass,
};
