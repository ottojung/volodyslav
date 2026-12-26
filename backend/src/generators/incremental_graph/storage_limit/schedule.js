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
 * - Blobs no value names any more are deleted on every tick once a value was written
 *   since the last time, and before every pass and every report
 *   (`collectUnusedBlobsIfWritten`), so they never wait for a synchronization.
 * - Access times not yet written out are written after five idle minutes, and when the
 *   page goes away (`writeOutAccessTimes`), as a best effort.
 */

const { accessTimes } = require('../database');
const { liveDatabaseAccess, storedBytesUsage, withLiveBrowserDatabase } = require('../browser_storage');
const { readStorageLimit, writeStorageLimit } = require('./limit_setting');
const { runCacheCleanup, runDropPass } = require('./drop_pass');
const { storageReport } = require('./report');
const { applyStoredMemoryCap, readMemoryCap, writeMemoryCap } = require('./memory_setting');
const { MINIMUM_MEMORY_CAP_BYTES, memoryCaps } = require('../memory_caps');

/** @typedef {import('./candidates').StorageLimitCapabilities & import('./limit_setting').LimitSettingCapabilities} ScheduleCapabilities */
/** @typedef {import('../value_cache').KeptLocal} KeptLocal */
/** @typedef {import('./drop_pass').DropPassResult} DropPassResult */
/** @typedef {import('./report').StorageReport} StorageReport */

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
    /** @type {{ atMillis: number, result: DropPassResult } | undefined} */
    let lastPass = undefined;
    const now = () => capabilities.datetime.now().toMillis();

    /** @returns {Promise<void>} */
    async function writeOutAccessTimes() {
        pendingSince = undefined;
        if (!times.hasPending()) return;
        await withLiveBrowserDatabase(capabilities, async (db) => { await db.browserStorage()?.writeAccessRows([]); });
    }

    /** @type {Promise<DropPassResult | undefined> | undefined} */
    let running = undefined;

    /**
     * Run a pass when the total is over the limit and the last pass was long enough ago.
     * A pass asked for while one runs (the tick and a synchronization's end at once) is
     * that pass: a second one would find nothing to do and replace the first in what
     * Settings shows.
     * @returns {Promise<DropPassResult | undefined>}
     */
    async function passIfOver() {
        if (running !== undefined) return undefined;
        running = passIfOverNow();
        try {
            return await running;
        } finally {
            running = undefined;
        }
    }

    /** @returns {Promise<DropPassResult | undefined>} */
    async function passIfOverNow() {
        const started = now();
        if (lastPassAt !== undefined && started - lastPassAt < DROP_PASS_INTERVAL_MILLIS) return undefined;
        const limitBytes = await readStorageLimit(capabilities);
        const usage = await storedBytesUsage(capabilities, liveDatabaseAccess(capabilities));
        if (usage === undefined || usage.storedBytes <= limitBytes) return undefined;
        lastPassAt = started;
        const result = await runDropPass(capabilities, { limitBytes, keptLocal });
        if (result !== undefined) {
            lastPass = { atMillis: started, result };
            capabilities.logger.logInfo({ result }, 'Storage limit drop pass');
        }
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
            // Each entry save writes new versions of values; the blobs of the old ones
            // are garbage, deleted here without waiting for a synchronization.
            await withLiveBrowserDatabase(capabilities, async (db) => { await db.browserStorage()?.collectUnusedBlobsIfWritten(); });
            if (!times.hasPending()) pendingSince = undefined;
            else if (pendingSince === undefined) pendingSince = now();
            else if (now() - pendingSince >= IDLE_WRITE_OUT_MILLIS) await writeOutAccessTimes();
            return await passIfOver();
        },
        writeOutAccessTimes,
        /** @returns {Promise<number>} */
        readLimit: () => readStorageLimit(capabilities),
        /**
         * Set the limit, refusing one below the smallest that what must stay on this
         * device leaves (`report.js`).
         * @param {unknown} limitBytes
         * @returns {Promise<number>}
         */
        async setLimit(limitBytes) {
            const report = await storageReport(capabilities, keptLocal, await readStorageLimit(capabilities), lastPass);
            return await writeStorageLimit(capabilities, limitBytes, report.minimumLimitBytes);
        },
        /**
         * What Settings shows: the limit, the counts, the last pass and why the total is
         * over the limit.
         * @returns {Promise<StorageReport>}
         */
        async report() {
            return await storageReport(capabilities, keptLocal, await readStorageLimit(capabilities), lastPass);
        },
        /**
         * The memory setting, the smallest accepted and what each cache may keep under it.
         * @returns {Promise<{ capBytes: number, minimumBytes: number, caps: import('../memory_caps').MemoryCaps }>}
         */
        async memory() {
            return { capBytes: await readMemoryCap(capabilities), minimumBytes: MINIMUM_MEMORY_CAP_BYTES, caps: memoryCaps() };
        },
        /**
         * Set the memory setting and apply it.
         * @param {unknown} capBytes
         */
        setMemoryCap: (capBytes) => writeMemoryCap(capabilities, capBytes),
        /** Apply the memory setting stored, as the engine does when it opens. */
        applyMemoryCap: () => applyStoredMemoryCap(capabilities),
    };
}

/** @typedef {ReturnType<typeof makeStorageLimitSchedule>} StorageLimitSchedule */

module.exports = {
    DROP_PASS_INTERVAL_MILLIS,
    IDLE_WRITE_OUT_MILLIS,
    makeStorageLimitSchedule,
};
