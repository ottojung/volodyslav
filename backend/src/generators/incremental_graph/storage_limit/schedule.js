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
 * - The write hook deletes a blob in the batch that takes its last name away
 *   (`database/stub_index.js`). The full scan for blobs no value names, the safety net,
 *   runs on the tick and after a synchronization at most once an hour, when this
 *   process wrote since the last time; before every pass, whenever the total is over
 *   the limit; at a pass's end; and before every report (`tidyIfWritten`,
 *   `tidyBeforeCounting`). It reads every `values` row, so it is not done on every
 *   tick after a save. A tick that finds nothing written since opens no database: it
 *   reads the count kept from the last time (`knownStoredBytesUsage`).
 * - Access times not yet written out are written after five idle minutes, and when the
 *   page goes away (`writeOutAccessTimes`), as a best effort.
 */

const { accessTimes } = require('../database');
const {
    knownStoredBytesUsage, liveDatabaseAccess, passDatabaseAccess, storedBytesUsage, tidyBeforeCounting, tidyIfWritten,
    withLiveBrowserDatabase,
} = require('../browser_storage');
const { StorageLimitUncountedError, readStorageLimit, writeStorageLimit } = require('./limit_setting');
const { runCacheCleanup, runDropPass } = require('./drop_pass');
const { storageReport } = require('./report');
const { applyStoredMemoryCap, readMemoryCap, writeMemoryCap } = require('./memory_setting');
const { MINIMUM_MEMORY_CAP_BYTES, memoryCaps } = require('../memory_caps');
const { mendDamagedRows } = require('../value_cache');

/** @typedef {import('./candidates').StorageLimitCapabilities & import('./limit_setting').LimitSettingCapabilities} ScheduleCapabilities */
/** @typedef {import('../value_cache').KeptLocal} KeptLocal */
/** @typedef {import('./drop_pass').DropPassResult} DropPassResult */
/** @typedef {import('./report').StorageReport} StorageReport */

/** The shortest time between two drop passes. */
const DROP_PASS_INTERVAL_MILLIS = 5 * 60 * 1000;
/**
 * How soon a pass runs again after one that stopped at its estimate with the total
 * measured still over the limit (`again-soon`).
 */
const AGAIN_SOON_MILLIS = 30 * 1000;
/** How long access times wait in memory, with no write that carries them, before they are written out. */
const IDLE_WRITE_OUT_MILLIS = 5 * 60 * 1000;
/** The shortest time between two cache cleanups after synchronizations. */
const CACHE_CLEANUP_INTERVAL_MILLIS = 24 * 60 * 60 * 1000;
/** The shortest time between two collections of unnamed blobs by the tick or a synchronization's end. */
const GARBAGE_INTERVAL_MILLIS = 60 * 60 * 1000;

/**
 * @param {ScheduleCapabilities} capabilities
 * @param {KeptLocal} keptLocal - Which values stay on this device whatever the limit.
 * @param {import('../journal').MergeOf} mergeOf - The running release's merge rule per
 *   node, so that the mend leaves the rows of merge nodes (`value_cache/mend.js`).
 */
function makeStorageLimitSchedule(capabilities, keptLocal, mergeOf) {
    const times = accessTimes.accessTimesOf(capabilities);
    /** @type {number | undefined} */
    let lastPassAt = undefined;
    /** @type {number | undefined} */
    let lastCleanupAt = undefined;
    /** @type {number | undefined} */
    let pendingSince = undefined;
    /** @type {number | undefined} */
    let lastGarbageAt = undefined;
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
     * A caller that asks while one runs (the tick and a synchronization's end at once)
     * gets that pass's result: a second pass would find nothing to do and replace the
     * first in what Settings shows.
     * @returns {Promise<DropPassResult | undefined>}
     */
    async function passIfOver() {
        if (running !== undefined) return await running;
        running = passIfOverNow();
        try {
            return await running;
        } finally {
            running = undefined;
        }
    }

    /**
     * The total is read without opening the database when nothing was written since it
     * was last read; otherwise the database is opened once, for the measures and the
     * pass. A total over the limit is measured again after garbage is collected (and a
     * count whose drift could decide is redone), as the pass itself does, so garbage
     * alone never starts a pass.
     * @returns {Promise<DropPassResult | undefined>}
     */
    async function passIfOverNow() {
        const started = now();
        if (lastPassAt !== undefined && started - lastPassAt < DROP_PASS_INTERVAL_MILLIS) return undefined;
        const limitBytes = await readStorageLimit(capabilities);
        const known = knownStoredBytesUsage(capabilities);
        if (known !== undefined && known.storedBytes <= limitBytes) return undefined;
        const pass = passDatabaseAccess(capabilities);
        try {
            const measured = known ?? await storedBytesUsage(capabilities, pass.access);
            if (measured === undefined || measured.storedBytes <= limitBytes) return undefined;
            await tidyBeforeCounting(capabilities, pass.access, limitBytes, { thresholds: [limitBytes], floorShown: false });
            const usage = await storedBytesUsage(capabilities, pass.access);
            if (usage === undefined || usage.storedBytes <= limitBytes) return undefined;
            lastPassAt = started;
            const result = await runDropPass(capabilities, { limitBytes, keptLocal, access: pass.access });
            // A pass whose estimate was met but whose measured total is still over the
            // limit leaves the rest to a pass soon, not in five minutes.
            if (result?.stopped === 'again-soon') lastPassAt = started - DROP_PASS_INTERVAL_MILLIS + AGAIN_SOON_MILLIS;
            // A pass that found the total under the limit did nothing worth showing.
            if (result !== undefined && result.before > limitBytes) {
                lastPass = { atMillis: started, result };
                capabilities.logger.logInfo({ result }, 'Storage limit drop pass');
            }
            return result;
        } finally {
            await pass.close();
        }
    }

    /**
     * Delete the blobs no value names any more, at most once an hour, when this process
     * wrote since the database was last tidied; otherwise nothing is opened.
     * @returns {Promise<void>}
     */
    async function tidyWhenDue() {
        const at = now();
        if (lastGarbageAt !== undefined && at - lastGarbageAt < GARBAGE_INTERVAL_MILLIS) return;
        lastGarbageAt = at;
        await tidyIfWritten(capabilities, liveDatabaseAccess(capabilities), await readStorageLimit(capabilities));
    }

    return {
        /**
         * After a synchronization: the blobs it left unnamed are deleted, the cache
         * cleanup runs when it succeeded (at most once a day), then a pass if one is due.
         * @param {boolean} succeeded
         * @returns {Promise<DropPassResult | undefined>}
         */
        async afterSync(succeeded) {
            const started = now();
            // A synchronization replaces values; the blobs of the old ones are garbage.
            await tidyWhenDue();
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
            // are garbage, deleted here without waiting for a synchronization. With
            // nothing written since the last time, the database is not opened.
            await tidyWhenDue();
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
         * device leaves (`report.js`), and any while that smallest limit is unknown
         * because nothing could be counted yet (`StorageLimitUncountedError`).
         * @param {unknown} limitBytes
         * @returns {Promise<number>}
         */
        async setLimit(limitBytes) {
            const report = await storageReport(capabilities, keptLocal, await readStorageLimit(capabilities), lastPass);
            if (report.minimumLimitBytes === undefined) throw new StorageLimitUncountedError();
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
         * Write the damaged values rows the report counts again from their records, as
         * Settings offers (`value_cache/mend.js`).
         * @returns {Promise<import('../value_cache').MendResult>}
         */
        mendDamagedRows: () => mendDamagedRows(capabilities, mergeOf),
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
    AGAIN_SOON_MILLIS,
    DROP_PASS_INTERVAL_MILLIS,
    GARBAGE_INTERVAL_MILLIS,
    IDLE_WRITE_OUT_MILLIS,
    makeStorageLimitSchedule,
};
