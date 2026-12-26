/**
 * When a browser engine runs its drop passes, its cache cleanups and the write-out of
 * its access times (`docs/specs/skrynia-local-storage-limit.md`, "What gets dropped,
 * and when", "Access times", "Cleaning up").
 *
 * - A drop pass runs after a synchronization and on the engine's regular tick, only
 *   when the counted total is over the limit, and at most once every few minutes. Each
 *   of its steps takes the exclusive lock, so it never runs while an entry save or a
 *   pull holds the graph; an entry save that comes while a step holds the lock waits.
 * - The cache cleanup runs after a successful synchronization, at most once a day, and
 *   inside a pass when the cache folder is full.
 * - Access times not yet written out are written after five idle minutes, and when the
 *   page goes away (`writeOutAccessTimes`), as a best effort.
 */

const { accessTimes } = require('../database');
const { liveDatabaseAccess, storedBytesUsage, withLiveBrowserDatabase } = require('../browser_storage');
const { readStorageLimit, writeStorageLimit } = require('./limit_setting');
const { runCacheCleanup, runDropPass } = require('./drop_pass');

/** @typedef {import('./candidates').StorageLimitCapabilities & import('./limit_setting').LimitSettingCapabilities} ScheduleCapabilities */
/** @typedef {import('../value_cache').KeptLocal} KeptLocal */
/** @typedef {import('./drop_pass').DropPassResult} DropPassResult */

/** The shortest time between two drop passes. */
const DROP_PASS_INTERVAL_MILLIS = 5 * 60 * 1000;
/** How long access times wait in memory, with no write that carries them, before they are written out. */
const IDLE_WRITE_OUT_MILLIS = 5 * 60 * 1000;
/** The shortest time between two cache cleanups after synchronizations. */
const CACHE_CLEANUP_INTERVAL_MILLIS = 24 * 60 * 60 * 1000;

/**
 * @param {ScheduleCapabilities} capabilities
 * @param {KeptLocal} keptLocal - Which values stay on this device whatever the limit.
 */
function makeStorageLimitSchedule(capabilities, keptLocal) {
    const times = accessTimes.accessTimesOf(capabilities);
    /** @type {number | undefined} */
    let lastPassAt = undefined;
    /** @type {number | undefined} */
    let lastCleanupAt = undefined;
    /** @type {number | undefined} */
    let pendingSince = undefined;
    const now = () => capabilities.datetime.now().toMillis();

    /** @returns {Promise<void>} */
    async function writeOutAccessTimes() {
        pendingSince = undefined;
        if (!times.hasPending()) return;
        await withLiveBrowserDatabase(capabilities, async (db) => { await db.browserStorage()?.writeAccessRows([]); });
    }

    /**
     * Run a pass when the total is over the limit and the last pass was long enough ago.
     * @returns {Promise<DropPassResult | undefined>}
     */
    async function passIfOver() {
        const started = now();
        if (lastPassAt !== undefined && started - lastPassAt < DROP_PASS_INTERVAL_MILLIS) return undefined;
        const limitBytes = await readStorageLimit(capabilities);
        const usage = await storedBytesUsage(capabilities, liveDatabaseAccess(capabilities));
        if (usage === undefined || usage.storedBytes <= limitBytes) return undefined;
        lastPassAt = started;
        const result = await runDropPass(capabilities, { limitBytes, keptLocal });
        if (result !== undefined) capabilities.logger.logInfo({ result }, 'Storage limit drop pass');
        return result;
    }

    return {
        /**
         * After a synchronization: the cache cleanup when it succeeded (at most once a
         * day), then a pass if one is due.
         * @param {boolean} succeeded
         * @returns {Promise<DropPassResult | undefined>}
         */
        async afterSync(succeeded) {
            const started = now();
            if (succeeded && (lastCleanupAt === undefined || started - lastCleanupAt >= CACHE_CLEANUP_INTERVAL_MILLIS)) {
                lastCleanupAt = started;
                await runCacheCleanup(capabilities);
            }
            return await passIfOver();
        },
        /**
         * The engine's regular tick: write out access times that waited long enough, and
         * run a pass if one is due.
         * @returns {Promise<DropPassResult | undefined>}
         */
        async tick() {
            times.rollDay();
            if (!times.hasPending()) pendingSince = undefined;
            else if (pendingSince === undefined) pendingSince = now();
            else if (now() - pendingSince >= IDLE_WRITE_OUT_MILLIS) await writeOutAccessTimes();
            return await passIfOver();
        },
        writeOutAccessTimes,
        /** @returns {Promise<number>} */
        readLimit: () => readStorageLimit(capabilities),
        /**
         * @param {unknown} limitBytes
         * @returns {Promise<number>}
         */
        setLimit: (limitBytes) => writeStorageLimit(capabilities, limitBytes),
    };
}

/** @typedef {ReturnType<typeof makeStorageLimitSchedule>} StorageLimitSchedule */

module.exports = {
    DROP_PASS_INTERVAL_MILLIS,
    IDLE_WRITE_OUT_MILLIS,
    makeStorageLimitSchedule,
};
