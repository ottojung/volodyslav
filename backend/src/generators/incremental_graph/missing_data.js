/**
 * Operations that meet a dropped value: fetch it outside every lock, and start again
 * (`docs/specs/skrynia-local-storage-limit.md`, "Fetching without holding the graph
 * lock").
 *
 * A read of a value row whose bytes are dropped throws `MissingDataError`. Nothing of
 * the operation that met it is half written: a pull's changes live in its transaction
 * until it commits, and its locks are released on the way out, while nested pulls that
 * finished have committed and stay so. `withMissingDataRestarts` runs the operation
 * outside every graph lock, so it can catch that error, have the graph's
 * `MissingDataSource` bring the value back, pin it until the operation ends, and run the
 * operation again. Inputs are pulled one at a time, so a deep pull may meet a new
 * dropped value at each level and start again several times; it stops when a restart
 * meets a value it has already fetched, which the pin should make impossible, and after
 * `MISSING_DATA_RESTART_CAP` restarts as a guard. Offline it gives up at once with
 * `NeedsVauPlaceError`, and so does a fetch that fails for want of a connection.
 *
 * A media file whose contents are dropped is fetched the same way, from its asset
 * objects on vau.place, and written back into its entry (item `media`, named by the
 * file's path).
 *
 * A dropped Journal row is not fetched here: only a maintenance pass may fetch one, so
 * its `MissingDataError` passes through as it is.
 */

const { isMissingDataError } = require("./database");

/** @typedef {import('./database/value_blobs').MissingDataError} MissingDataError */

/** How many times one operation starts again before it gives up. */
const MISSING_DATA_RESTART_CAP = 50;

/**
 * Where the graph brings dropped values back from. Only a browser database has one.
 * @typedef {object} MissingDataSource
 * @property {() => boolean} reachable - False when the network is known to be down.
 * @property {(sha256: string) => Promise<void>} fetchValue - Bring the blob of a value row back into the
 *   database, outside every graph lock. Throws when it cannot.
 * @property {(filePath: string) => Promise<void>} fetchMedia - Bring the dropped contents of the
 *   media file at `filePath` back, outside every graph lock. Throws when it cannot.
 * @property {(error: unknown) => boolean} isUnreachable - Whether a failed fetch failed for want of a connection.
 * @property {(sha256: string) => () => void} pin - Keep an item from being dropped until the returned function is called.
 */

/** Thrown when an operation needs a value that only vau.place holds now, and vau.place cannot be reached. */
class NeedsVauPlaceError extends Error {
    /**
     * @param {MissingDataError} missing - What the operation needed.
     * @param {unknown} [cause] - The failed fetch, when there was one.
     */
    constructor(missing, cause) {
        super(`This needs vau.place: the data stored at '${missing.key}' is kept there, and vau.place cannot be reached now`);
        this.name = "NeedsVauPlaceError";
        this.status = 503;
        this.missing = missing;
        this.cause = cause;
    }
}

/**
 * @param {unknown} object
 * @returns {object is NeedsVauPlaceError}
 */
function isNeedsVauPlaceError(object) {
    return object instanceof NeedsVauPlaceError;
}

/** Thrown when an operation keeps meeting dropped values after it fetched them. */
class MissingDataRestartsError extends Error {
    /**
     * @param {MissingDataError} missing - What the last attempt met.
     * @param {number} restarts
     */
    constructor(missing, restarts) {
        super(`An operation met the dropped data at '${missing.key}' again after ${restarts} restarts`);
        this.name = "MissingDataRestartsError";
        this.missing = missing;
        this.restarts = restarts;
    }
}

/**
 * @param {unknown} object
 * @returns {object is MissingDataRestartsError}
 */
function isMissingDataRestartsError(object) {
    return object instanceof MissingDataRestartsError;
}

/**
 * The fetched and pinned items of one operation.
 * @typedef {object} OperationFetches
 * @property {Set<string>} fetched
 * @property {Array<() => void>} releases
 */

/**
 * @param {MissingDataError} missing
 * @returns {boolean} - Whether an operation's loop fetches it.
 */
function fetchedHere(missing) {
    return missing.item === "value" || missing.item === "media";
}

/**
 * Fetch one value blob or one file's contents for an operation and pin it until the
 * operation ends.
 * @param {MissingDataSource} source
 * @param {OperationFetches} fetches
 * @param {MissingDataError} missing
 * @returns {Promise<void>}
 */
async function fetchFor(source, fetches, missing) {
    fetches.releases.push(source.pin(missing.sha256));
    fetches.fetched.add(missing.sha256);
    try {
        if (missing.item === "media") await source.fetchMedia(missing.key);
        else await source.fetchValue(missing.sha256);
    } catch (error) {
        if (source.isUnreachable(error)) throw new NeedsVauPlaceError(missing, error);
        throw error;
    }
}

/**
 * Run `procedure`, which takes and releases its own graph locks, and start it again
 * after each dropped value it meets has been fetched. With no source (a Node database,
 * which drops nothing) it runs once.
 * @template T
 * @param {MissingDataSource | undefined} source
 * @param {() => Promise<T>} procedure
 * @param {() => Promise<Array<MissingDataError>>} [prefetch] - The dropped values the
 *   operation can be seen to need before it starts; fetched first when the network is up.
 * @returns {Promise<T>}
 */
async function withMissingDataRestarts(source, procedure, prefetch) {
    if (source === undefined) return await procedure();
    /** @type {OperationFetches} */
    const fetches = { fetched: new Set(), releases: [] };
    try {
        if (prefetch !== undefined && source.reachable()) {
            for (const missing of await prefetch()) {
                if (!fetches.fetched.has(missing.sha256)) await fetchFor(source, fetches, missing);
            }
        }
        for (let restarts = 0; ; restarts += 1) {
            try {
                return await procedure();
            } catch (error) {
                if (!isMissingDataError(error) || !fetchedHere(error)) throw error;
                if (!source.reachable()) throw new NeedsVauPlaceError(error);
                if (fetches.fetched.has(error.sha256) || restarts >= MISSING_DATA_RESTART_CAP) {
                    throw new MissingDataRestartsError(error, restarts);
                }
                await fetchFor(source, fetches, error);
            }
        }
    } finally {
        for (const release of fetches.releases) release();
    }
}

module.exports = {
    MISSING_DATA_RESTART_CAP,
    isMissingDataRestartsError,
    isNeedsVauPlaceError,
    withMissingDataRestarts,
};
