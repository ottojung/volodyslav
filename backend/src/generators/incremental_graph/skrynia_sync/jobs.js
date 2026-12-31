/**
 * Periodic jobs under a lease (`docs/specs/skrynia-browser-runtime.md`, "Leases").
 *
 * On the Skrynia transport, whichever device is running when a job is due takes the
 * job's lease for the period and runs it; the others skip that period. This takes the
 * place of the analyzer-host setting.
 */

const skrynia = require('../../../skrynia');
const { fromMinutes, setZone } = require('../../../datetime');
const { openJoinedTransport } = require('./transport');

/** @typedef {import('./transport').TransportCapabilities & { datetime: import('../../../datetime').Datetime }} JobCapabilities */

/** How long a lease holds while its job runs. */
const LEASE_MINUTES = 30;

/**
 * The hourly period an ISO time falls in, such as `2027-01-05T14`.
 * @param {string} iso - A UTC ISO time.
 * @returns {string}
 */
function hourPeriod(iso) {
    return iso.slice(0, 13);
}

/**
 * Run `job` under its lease for the current hour, unless another device holds it.
 * @template T
 * @param {JobCapabilities} capabilities
 * @param {string} name - The job's name in `R/jobs/`.
 * @param {() => Promise<T>} job
 * @returns {Promise<{ ran: true, result: T } | { ran: false, holder: string }>}
 */
async function runUnderLease(capabilities, name, job) {
    // The transport store is closed before the job runs, so a sync can open it meanwhile.
    const transport = await openJoinedTransport(capabilities);
    const { settings, client } = transport;
    await transport.store.close();
    const now = setZone(capabilities.datetime.now(), 'UTC');
    const nowIso = now.toISOString();
    const outcome = await skrynia.acquireLease(client, settings.tokens.jobs, settings.root, {
        job: name,
        period: hourPeriod(nowIso),
        device: settings.device,
        nowIso,
        untilIso: now.advance(fromMinutes(LEASE_MINUTES)).toISOString(),
    });
    if (outcome.status === 'skip') return { ran: false, holder: outcome.holder };
    const result = await job();
    await skrynia.finishLease(client, settings.tokens.jobs, settings.root, outcome);
    return { ran: true, result };
}

module.exports = {
    hourPeriod,
    runUnderLease,
};
