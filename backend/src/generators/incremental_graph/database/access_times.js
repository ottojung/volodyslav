/**
 * When each droppable item of a browser database was last used, as a hint for the drop
 * pass (`docs/specs/skrynia-local-storage-limit.md`, "Access times").
 *
 * A read of a droppable item records it in memory and does nothing else: no clock, no
 * write. What was recorded is written out later, as rows of the root `storage` sublevel,
 * in the next write batch that happens anyway (`stored_bytes_hook.js` appends them), or
 * by an explicit write-out after a few idle minutes or when the page goes away. A row
 * holds the day of the last use, counted in whole days since the epoch, so an item used
 * again on the same day is not written again. A separate row holds the time an item was
 * last fetched back from vau.place, in milliseconds, for the protection after a fetch.
 *
 * The times live as long as the engine: one set per Level capability, which the host
 * makes once per engine, so they outlive every open and close of the database and are
 * lost only when the engine stops. Times not yet written are then lost too, and an item
 * keeps the older time it had. Nothing here is ever a reason to keep or drop data that
 * matters for correctness: it only orders the candidates.
 */

const { STORAGE_PREFIX } = require('./stored_bytes');

/** Raw-key prefix of the rows holding each item's day of last use. */
const USED_PREFIX = STORAGE_PREFIX + 'used|';
/** Raw-key prefix of the rows holding when each item was last fetched back. */
const FETCHED_PREFIX = STORAGE_PREFIX + 'fetched|';

const DAY_MILLIS = 24 * 60 * 60 * 1000;

/**
 * @param {number} millis
 * @returns {number} - Whole days since the epoch.
 */
function dayOfMillis(millis) {
    return Math.floor(millis / DAY_MILLIS);
}

/**
 * An item's name in the access table, escaped so that it never holds `!`.
 * @param {string} item
 * @returns {string}
 */
function escapeItem(item) {
    return item.replace(/%/g, '%25').replace(/!/g, '%21');
}

/**
 * @param {string} escaped
 * @returns {string}
 */
function unescapeItem(escaped) {
    return escaped.replace(/%21/g, '!').replace(/%25/g, '%');
}

/** @param {string} sha256 @returns {string} - The access-table name of a value blob. */
function valueItemName(sha256) {
    return 'v|' + sha256;
}

/**
 * @param {string} author
 * @param {bigint} from
 * @returns {string} - The access-table name of a run of Journal rows, by its writer and first coordinate.
 */
function journalItemName(author, from) {
    return 'j|' + author + '|' + from.toString();
}

/** @param {string} relativePath @returns {string} - The access-table name of a media file's contents. */
function mediaItemName(relativePath) {
    return 'm|' + relativePath.split('/').filter((part) => part !== '').join('/');
}

/**
 * One raw write of the access table.
 * @typedef {{ type: 'put', key: string, value: string, keyEncoding: 'utf8', valueEncoding: 'utf8' }
 *   | { type: 'del', key: string, keyEncoding: 'utf8' }} AccessRowOperation
 */

/**
 * @param {string} key
 * @param {string} value
 * @returns {AccessRowOperation}
 */
function putRow(key, value) {
    return { type: 'put', key, value, keyEncoding: 'utf8', valueEncoding: 'utf8' };
}

/**
 * @param {string} key
 * @returns {AccessRowOperation}
 */
function delRow(key) {
    return { type: 'del', key, keyEncoding: 'utf8' };
}

/**
 * @param {string} item
 * @param {number} day
 * @returns {AccessRowOperation}
 */
function usedRow(item, day) {
    return putRow(USED_PREFIX + escapeItem(item), String(day));
}

/**
 * @param {string} item
 * @param {number} millis
 * @returns {AccessRowOperation}
 */
function fetchedRow(item, millis) {
    return putRow(FETCHED_PREFIX + escapeItem(item), String(millis));
}

/**
 * @param {string} item
 * @returns {Array<AccessRowOperation>} - The deletes of both of an item's rows.
 */
function forgetRows(item) {
    return [delRow(USED_PREFIX + escapeItem(item)), delRow(FETCHED_PREFIX + escapeItem(item))];
}

/**
 * What the access table holds.
 * @typedef {object} StoredAccessTimes
 * @property {Map<string, number>} used - Each item's day of last use.
 * @property {Map<string, number>} fetched - When each item was last fetched back, in milliseconds.
 */

/**
 * The in-memory times of one engine's databases.
 */
class AccessTimesClass {
    /** @type {Set<string>} Every item used since the engine started. */
    usedSinceStartup = new Set();
    /** @type {Set<string>} Items used and not yet written out. */
    pending = new Set();
    /** @type {Set<string>} Items whose use was written out with `stampDay`. */
    stamped = new Set();
    /** @type {number | undefined} */
    stampDay = undefined;
    /** @type {Map<string, number>} Fetches not yet written out. */
    pendingFetches = new Map();
    /** @type {Map<string, number>} Every fetch since the engine started. */
    fetchedSinceStartup = new Map();
    /** @type {(() => number) | undefined} Milliseconds since the epoch, once a caller with a clock gave one. */
    clock = undefined;

    /**
     * Record a use of `item`. Costs one or two set operations.
     * @param {string} item
     */
    touch(item) {
        this.usedSinceStartup.add(item);
        if (!this.stamped.has(item)) this.pending.add(item);
    }

    /**
     * Record that `item` was fetched back from vau.place at `millis`, which is a use too.
     * @param {string} item
     * @param {number} millis
     */
    noteFetched(item, millis) {
        this.fetchedSinceStartup.set(item, millis);
        this.pendingFetches.set(item, millis);
        this.stamped.delete(item);
        this.touch(item);
    }

    /**
     * Start a new day of stamps when the day has changed, so that a use on the new day
     * is written out again. Answers today, or `undefined` before a clock is known.
     * @returns {number | undefined}
     */
    rollDay() {
        if (this.clock === undefined) return undefined;
        const day = dayOfMillis(this.clock());
        if (day !== this.stampDay) {
            this.stamped.clear();
            this.stampDay = day;
        }
        return day;
    }

    /** @returns {boolean} - Whether some times wait to be written out. */
    hasPending() {
        return this.pending.size > 0 || this.pendingFetches.size > 0;
    }

    /**
     * Take the writes of every time not yet written out. Nothing is taken before a clock
     * is known, so a use is never written with a wrong day.
     * @returns {Array<AccessRowOperation>}
     */
    takeWrites() {
        const day = this.rollDay();
        if (day === undefined || !this.hasPending()) return [];
        const writes = [...this.pending].map((item) => usedRow(item, day));
        for (const [item, millis] of this.pendingFetches) writes.push(fetchedRow(item, millis));
        for (const item of this.pending) this.stamped.add(item);
        this.pending.clear();
        this.pendingFetches.clear();
        return writes;
    }

    /**
     * Put back the times of writes whose batch failed.
     * @param {ReadonlyArray<AccessRowOperation>} writes
     */
    writeFailed(writes) {
        for (const write of writes) {
            if (write.type !== 'put') continue;
            if (write.key.startsWith(USED_PREFIX)) {
                const item = unescapeItem(write.key.slice(USED_PREFIX.length));
                this.stamped.delete(item);
                this.pending.add(item);
            } else if (write.key.startsWith(FETCHED_PREFIX)) {
                const item = unescapeItem(write.key.slice(FETCHED_PREFIX.length));
                if (!this.pendingFetches.has(item)) this.pendingFetches.set(item, Number(write.value));
            }
        }
    }
}

/** @typedef {AccessTimesClass} AccessTimes */

/** @type {WeakMap<object, AccessTimes>} */
const timesOfEngine = new WeakMap();

/**
 * The access times of the engine whose Level capability is `levelDatabase`.
 * @param {object} levelDatabase
 * @returns {AccessTimes}
 */
function accessTimesOfLevel(levelDatabase) {
    let times = timesOfEngine.get(levelDatabase);
    if (times === undefined) {
        times = new AccessTimesClass();
        timesOfEngine.set(levelDatabase, times);
    }
    return times;
}

/**
 * The access times of an engine, given the clock its writes are dated by.
 * @param {{ levelDatabase: object, datetime: import('../../../datetime').Datetime }} capabilities
 * @returns {AccessTimes}
 */
function accessTimesOf(capabilities) {
    const times = accessTimesOfLevel(capabilities.levelDatabase);
    if (times.clock === undefined) {
        const datetime = capabilities.datetime;
        times.clock = () => datetime.now().toMillis();
    }
    return times;
}

/**
 * Parse the access table's rows, as read from the raw root database.
 * @param {Iterable<[string, string]>} rows - Raw key and text of every row under
 *   `USED_PREFIX` and `FETCHED_PREFIX`.
 * @returns {StoredAccessTimes}
 */
function parseAccessRows(rows) {
    /** @type {StoredAccessTimes} */
    const stored = { used: new Map(), fetched: new Map() };
    for (const [key, text] of rows) {
        const number = Number(text);
        if (!Number.isSafeInteger(number)) continue;
        if (key.startsWith(USED_PREFIX)) stored.used.set(unescapeItem(key.slice(USED_PREFIX.length)), number);
        else if (key.startsWith(FETCHED_PREFIX)) stored.fetched.set(unescapeItem(key.slice(FETCHED_PREFIX.length)), number);
    }
    return stored;
}

module.exports = {
    DAY_MILLIS,
    FETCHED_PREFIX,
    USED_PREFIX,
    accessTimesOf,
    accessTimesOfLevel,
    dayOfMillis,
    forgetRows,
    journalItemName,
    mediaItemName,
    parseAccessRows,
    usedRow,
    valueItemName,
};
