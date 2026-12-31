/**
 * What Settings' storage section asks the engine worker, in the browser build only
 * (`docs/specs/skrynia-local-storage-limit.md`, "Settings"): the storage report, the
 * limit, and the memory setting. The answers come from another thread, so each is
 * checked here before a screen reads it.
 */

import { engineCall } from "../engine/bridge.js";

/**
 * @typedef {object} StorageCounts
 * @property {number} storedBytes
 * @property {number} databaseBytes
 * @property {number} fileBytes
 * @property {number} droppableBytes
 * @property {number} unsentBytes
 * @property {boolean} unsentKnown - Whether `unsentBytes` counts everything unsent.
 * @property {number} floorBytes
 */

/**
 * @typedef {object} LastPass
 * @property {number} atMillis
 * @property {number} before
 * @property {number} after
 * @property {number} droppedCount
 * @property {number} droppedBytes
 * @property {string | undefined} stopped
 */

/**
 * @typedef {object} StorageReport
 * @property {number} limitBytes
 * @property {number | undefined} minimumLimitBytes
 * @property {StorageCounts | undefined} counted
 * @property {LastPass | undefined} lastPass
 * @property {Array<string>} over
 * @property {number} lostItems
 * @property {DamagedRows} damagedRows
 * @property {{ usage: number | undefined, quota: number | undefined } | undefined} browser
 */

/**
 * What a mend did: rows written again, rows still damaged, and how many of those only
 * loading everything again into this browser mends.
 * @typedef {{ mended: number, left: number, needsReset: number }} MendResult
 */

/**
 * Values rows damaged on this device, and whether one of them stops every delete.
 * @typedef {object} DamagedRows
 * @property {number} count
 * @property {boolean} deletesStopped
 */

/**
 * @typedef {object} MemorySetting
 * @property {number} capBytes
 * @property {number} minimumBytes
 * @property {boolean} keepsSummary - Whether a copy of the graph's summary stays in memory between saves.
 */

/** Thrown when the engine's answer is not what the screen expects. */
class StorageAnswerError extends Error {
    /** @param {string} what */
    constructor(what) {
        super("The engine answered an unexpected " + what);
        this.name = "StorageAnswerError";
    }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @returns {number | undefined}
 */
function numberAt(record, key) {
    const value = record[key];
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @param {string} what
 * @returns {number}
 */
function requireNumber(record, key, what) {
    const value = numberAt(record, key);
    if (value === undefined) throw new StorageAnswerError(what + " " + key);
    return value;
}

/**
 * @param {unknown} value
 * @returns {StorageCounts | undefined}
 */
function parseCounts(value) {
    if (!isRecord(value)) return undefined;
    const record = value;
    /** @param {string} key */
    const at = (key) => requireNumber(record, key, "count");
    return {
        storedBytes: at("storedBytes"), databaseBytes: at("databaseBytes"), fileBytes: at("fileBytes"),
        droppableBytes: at("droppableBytes"), unsentBytes: at("unsentBytes"), floorBytes: at("floorBytes"),
        // Anything but a plain `true` means nobody could tell: never claim safety then.
        unsentKnown: record["unsentKnown"] === true,
    };
}

/**
 * @param {unknown} value
 * @returns {LastPass | undefined}
 */
function parseLastPass(value) {
    if (!isRecord(value)) return undefined;
    const result = value["result"];
    if (!isRecord(result)) return undefined;
    const droppedValue = result["dropped"];
    const dropped = isRecord(droppedValue) ? droppedValue : {};
    let droppedCount = 0;
    let droppedBytes = 0;
    for (const kind of Object.values(dropped)) {
        if (!isRecord(kind)) continue;
        droppedCount += numberAt(kind, "count") ?? 0;
        droppedBytes += numberAt(kind, "bytes") ?? 0;
    }
    const stopped = result["stopped"];
    return {
        atMillis: requireNumber(value, "atMillis", "last pass"),
        before: requireNumber(result, "before", "last pass"),
        after: requireNumber(result, "after", "last pass"),
        droppedCount,
        droppedBytes,
        stopped: typeof stopped === "string" ? stopped : undefined,
    };
}

/**
 * @param {unknown} value
 * @returns {StorageReport}
 */
function parseStorageReport(value) {
    if (!isRecord(value)) throw new StorageAnswerError("storage report");
    const overValue = value["over"];
    /** @type {Array<string>} */
    const over = [];
    if (Array.isArray(overValue)) for (const reason of overValue) if (typeof reason === "string") over.push(reason);
    const browserValue = value["browser"];
    const browser = isRecord(browserValue)
        ? { usage: numberAt(browserValue, "usage"), quota: numberAt(browserValue, "quota") }
        : undefined;
    return {
        limitBytes: requireNumber(value, "limitBytes", "storage report"),
        minimumLimitBytes: numberAt(value, "minimumLimitBytes"),
        counted: parseCounts(value["counted"]),
        lastPass: parseLastPass(value["lastPass"]),
        over,
        lostItems: numberAt(value, "lostItems") ?? 0,
        damagedRows: parseDamagedRows(value["damagedRows"]),
        browser,
    };
}

/**
 * @param {unknown} value
 * @returns {DamagedRows}
 */
function parseDamagedRows(value) {
    if (!isRecord(value)) return { count: 0, deletesStopped: false };
    return { count: numberAt(value, "count") ?? 0, deletesStopped: value["deletesStopped"] === true };
}

/**
 * @param {unknown} value
 * @returns {MemorySetting}
 */
function parseMemorySetting(value) {
    const caps = isRecord(value) ? value["caps"] : undefined;
    if (!isRecord(value) || !isRecord(caps)) throw new StorageAnswerError("memory setting");
    return {
        capBytes: requireNumber(value, "capBytes", "memory setting"),
        minimumBytes: requireNumber(value, "minimumBytes", "memory setting"),
        keepsSummary: requireNumber(caps, "retainedCopies", "memory setting") > 0,
    };
}

/**
 * @param {Record<string, unknown>} message
 */
async function ask(message) {
    const call = engineCall();
    if (call === undefined) throw new Error("Volodyslav does not run in this tab");
    return await call(message);
}

/** @returns {Promise<StorageReport>} */
export async function fetchStorage() {
    return parseStorageReport((await ask({ type: "storage" })).storage);
}

/**
 * Save the limit. The engine refuses one below the smallest it accepts.
 * @param {number} limitBytes
 * @returns {Promise<number>} - The limit now set.
 */
export async function saveStorageLimit(limitBytes) {
    const answer = await ask({ type: "storage-limit", limitBytes });
    if (typeof answer.limitBytes !== "number") throw new StorageAnswerError("limit");
    return answer.limitBytes;
}

/**
 * Write the damaged values rows again from their records. `needsReset` counts those of
 * `left` that no one record mends, the rows of values made of many changes.
 * @returns {Promise<MendResult>}
 */
export async function mendDamagedRows() {
    const answer = (await ask({ type: "storage-mend" })).mended;
    if (!isRecord(answer)) throw new StorageAnswerError("mend");
    return {
        mended: requireNumber(answer, "mended", "mend"),
        left: requireNumber(answer, "left", "mend"),
        needsReset: requireNumber(answer, "needsReset", "mend"),
    };
}

/** @returns {Promise<MemorySetting>} */
export async function fetchMemory() {
    return parseMemorySetting((await ask({ type: "memory" })).memory);
}

/**
 * @param {number} capBytes
 * @returns {Promise<MemorySetting>}
 */
export async function saveMemoryCap(capBytes) {
    return parseMemorySetting((await ask({ type: "memory", capBytes })).memory);
}

export { parseMemorySetting, parseStorageReport };
