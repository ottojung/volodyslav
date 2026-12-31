/**
 * Job leases: `R/jobs/<job>` (`docs/specs/skrynia-browser-runtime.md`, "Leases").
 *
 * So two devices do not both run the same periodic job, a device takes the job's
 * lease for the current period with a compare-and-swap before running it, and marks
 * it done afterwards. A lease held by another device for this period, and not yet
 * expired or already done, means "skip this period". A device that crashes mid-job
 * leaves a lease that expires.
 */

const { fromUtf8, sha256Hex, utf8 } = require("./bytes");
const { isGrantUnknownOutcomeError, isRefusal } = require("./errors");
const { leaseKey } = require("./layout");

/** @typedef {import('./client').GrantClient} GrantClient */
/** @typedef {import('./layout').Root} Root */
/** @typedef {import('./layout').DeviceName} DeviceName */

/**
 * @typedef {object} Lease
 * @property {string} job
 * @property {string} period - The period it is for, such as `2027-01-05T14`.
 * @property {string} device - The device that holds it.
 * @property {string} until - ISO time after which it no longer holds, unless done.
 * @property {boolean} done - The job ran to the end in this period.
 */

/**
 * @param {Uint8Array} bytes
 * @returns {Lease | undefined} - `undefined` for bytes that are not a lease.
 */
function parseLease(bytes) {
    /** @type {unknown} */
    let value;
    try {
        value = JSON.parse(fromUtf8(bytes));
    } catch {
        return undefined;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    /** @type {Record<string, unknown>} */
    const r = {};
    for (const [k, v] of Object.entries(value)) r[k] = v;
    const { job, period, device, until, done } = r;
    if (typeof job !== "string" || typeof period !== "string" || typeof device !== "string" ||
        typeof until !== "string" || typeof done !== "boolean") {
        return undefined;
    }
    return { job, period, device, until, done };
}

/**
 * @param {Lease} lease
 * @returns {Uint8Array}
 */
function serializeLease(lease) {
    return utf8(JSON.stringify({ format: 1, ...lease }));
}

/**
 * @typedef {object} LeaseRequest
 * @property {string} job
 * @property {string} period
 * @property {DeviceName} device
 * @property {string} nowIso
 * @property {string} untilIso
 */

/**
 * @typedef {{ status: 'acquired', sha: string, lease: Lease } | { status: 'skip', holder: string }} LeaseOutcome
 */

/**
 * @param {GrantClient} client
 * @param {Root} root
 * @param {string} job
 * @returns {Promise<{ lease: Lease | undefined, sha: string } | undefined>} - `undefined` when absent.
 */
async function readLease(client, root, job) {
    try {
        const object = await client.get(leaseKey(root, job));
        return { lease: parseLease(object.value), sha: object.meta.sha256 };
    } catch (error) {
        if (isRefusal(error, "object_not_found")) return undefined;
        throw error;
    }
}

/**
 * @param {Lease | undefined} lease
 * @param {LeaseRequest} request
 * @returns {boolean}
 */
function heldByOther(lease, request) {
    if (lease === undefined || lease.period !== request.period) return false;
    if (lease.device === request.device.name) return false;
    return lease.done || lease.until > request.nowIso;
}

/**
 * Take the lease of `request.job` for `request.period`, or learn that another device
 * holds it.
 * @param {GrantClient} client
 * @param {string} token - The device's jobs token.
 * @param {Root} root
 * @param {LeaseRequest} request
 * @returns {Promise<LeaseOutcome>}
 */
async function acquireLease(client, token, root, request) {
    const key = leaseKey(root, request.job);
    /** @type {Lease} */
    const mine = { job: request.job, period: request.period, device: request.device.name, until: request.untilIso, done: false };
    const bytes = serializeLease(mine);
    const sha = sha256Hex(bytes);
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await readLease(client, root, request.job);
        if (current?.sha === sha) return { status: "acquired", sha, lease: mine };
        if (heldByOther(current?.lease, request)) {
            return { status: "skip", holder: current?.lease?.device ?? "" };
        }
        try {
            if (current === undefined) await client.create(token, key, bytes);
            else await client.modify(token, key, bytes, current.sha);
            return { status: "acquired", sha, lease: mine };
        } catch (error) {
            // Someone else wrote first, or the reply was lost: read again and decide.
            if (!isRefusal(error, "object_exists") && !isRefusal(error, "content_mismatch") &&
                !isGrantUnknownOutcomeError(error)) {
                throw error;
            }
        }
    }
    return { status: "skip", holder: "" };
}

/**
 * Mark a lease this device holds as done for its period, so no other device runs the
 * job again in the same period. A lease another device has taken since is left alone.
 * @param {GrantClient} client
 * @param {string} token
 * @param {Root} root
 * @param {{ sha: string, lease: Lease }} acquired
 * @returns {Promise<void>}
 */
async function finishLease(client, token, root, acquired) {
    const bytes = serializeLease({ ...acquired.lease, done: true });
    try {
        await client.modify(token, leaseKey(root, acquired.lease.job), bytes, acquired.sha);
    } catch (error) {
        if (isRefusal(error, "content_mismatch") || isRefusal(error, "object_not_found") ||
            isGrantUnknownOutcomeError(error)) {
            return;
        }
        throw error;
    }
}

module.exports = {
    acquireLease,
    finishLease,
    parseLease,
    readLease,
};
