/**
 * The starter's choices, with no input or output of their own
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 *
 * The version stored in the database is the one switch that says which build runs.
 * The starter keeps two builds: `live`, the one the data was last opened with, and
 * `next`, the newest complete download. At each start it tries `next` first, asking it
 * to migrate from `live`; if `next` stays away, or no update waits, it opens the build
 * of the version the data is at. These functions say which build to try, and what to
 * do with each answer.
 */

/** How long after a failure that is not for want of vau.place an update waits. */
export const RETRY_MILLIS = 24 * 60 * 60 * 1000;

/** At most this many builds are tried in one start. */
const MAX_ATTEMPTS = 4;

/**
 * Why the last try of an update did not open it (`backend/src/browser/engine_open.js`).
 * @typedef {object} Failure
 * @property {string} version - The build that was tried.
 * @property {string} reason - `needs-vau-place`, `incompatible` or `error`.
 * @property {string} detail
 * @property {number} atMillis
 */

/**
 * What the starter keeps between starts.
 * @typedef {object} Registry
 * @property {string | undefined} live - The build the data was last opened with.
 * @property {string | undefined} next - A complete download newer than `live`.
 * @property {Failure | undefined} failure - The last failed try of `next`.
 * @property {boolean} retry - "Try the update again" was pressed.
 */

/**
 * One build to start, with the versions it may migrate from; `candidate` when it is
 * `next`, tried as an update.
 * @typedef {{ version: string, migrateFrom: Array<string>, candidate: boolean }} Attempt
 */

/**
 * What came of an attempt: the engine opened; it stayed away, with the version the
 * data is stored at; its worker died or gave no answer; or the build's files could not
 * be loaded.
 * @typedef {{ kind: 'open' } | { kind: 'stayed', storedVersion: string | undefined, reason: string, detail: string } | { kind: 'crashed', detail: string } | { kind: 'missing', detail: string }} Outcome
 */

/**
 * What to do next: mount the build just opened; try another; say that the files of
 * the version the data is at are not here; or say that nothing could start.
 * @typedef {{ kind: 'mount' } | { kind: 'try', attempt: Attempt } | { kind: 'missing', version: string } | { kind: 'fail', detail: string }} Step
 */

/** @returns {Registry} */
export function emptyRegistry() {
    return { live: undefined, next: undefined, failure: undefined, retry: false };
}

/**
 * Whether `next` is to be tried now: always when it was not tried, or failed for want
 * of vau.place, or the button was pressed; after another failure, once a day.
 * @param {Registry} registry
 * @param {number} nowMillis
 * @returns {boolean}
 */
export function shouldTryNext(registry, nowMillis) {
    const { live, next, failure } = registry;
    if (next === undefined || next === live) return false;
    if (failure === undefined || failure.version !== next) return true;
    if (registry.retry || failure.reason === "needs-vau-place") return true;
    return nowMillis - failure.atMillis >= RETRY_MILLIS;
}

/**
 * The first build to start, or `undefined` when no build is known here yet, so the
 * newest one is to be fetched from vau.place.
 * @param {Registry} registry
 * @param {number} nowMillis
 * @returns {Attempt | undefined}
 */
export function firstAttempt(registry, nowMillis) {
    if (registry.next !== undefined && shouldTryNext(registry, nowMillis)) {
        return { version: registry.next, migrateFrom: registry.live === undefined ? [] : [registry.live], candidate: true };
    }
    const known = registry.live ?? registry.next;
    return known === undefined ? undefined : { version: known, migrateFrom: [], candidate: false };
}

/**
 * What the registry says while `attempt` runs: a try of an update that never answers,
 * because the tab or the browser stopped during it, counts as a failure, so it waits a
 * day like one.
 * @param {Registry} registry
 * @param {Attempt} attempt
 * @param {number} nowMillis
 * @returns {Registry}
 */
export function beforeAttempt(registry, attempt, nowMillis) {
    if (!attempt.candidate) return registry;
    const failure = { version: attempt.version, reason: "error", detail: "The update stopped before it finished.", atMillis: nowMillis };
    return { ...registry, failure, retry: false };
}

/**
 * @param {Array<Attempt>} attempts
 * @param {Attempt} attempt
 * @returns {Step}
 */
function tryUnlessTried(attempts, attempt) {
    const tried = attempts.some((other) => other.version === attempt.version && other.migrateFrom.length === 0);
    if (tried || attempts.length >= MAX_ATTEMPTS) {
        return { kind: "fail", detail: `The app's files of version ${attempt.version} did not open its data.` };
    }
    return { kind: "try", attempt };
}

/**
 * @param {Registry} registry
 * @param {string} version
 * @returns {Failure | undefined}
 */
function failureBesides(registry, version) {
    return registry.failure?.version === version ? undefined : registry.failure;
}

/**
 * The registry after `outcome` of the last of `attempts`, and the next step.
 * @param {Registry} registry - As before that attempt (`beforeAttempt` included).
 * @param {Array<Attempt>} attempts - Every attempt of this start, the last one just made.
 * @param {Outcome} outcome
 * @param {number} nowMillis
 * @returns {{ registry: Registry, step: Step }}
 */
export function afterOutcome(registry, attempts, outcome, nowMillis) {
    const attempt = attempts[attempts.length - 1];
    if (attempt === undefined) return { registry, step: { kind: "fail", detail: "Nothing was tried." } };
    const { version, candidate } = attempt;
    if (outcome.kind === "open") {
        const next = registry.next === version ? undefined : registry.next;
        const retry = candidate ? false : registry.retry;
        return { registry: { ...registry, live: version, next, failure: failureBesides(registry, version), retry }, step: { kind: "mount" } };
    }
    if (outcome.kind === "stayed") {
        // Data at a version the update was not told to migrate from is no failure of
        // the update: its build opens it, and the update is tried from there next time.
        const failure = !candidate ? registry.failure
            : outcome.reason === "other-version" ? failureBesides(registry, version)
                : { version, reason: outcome.reason, detail: outcome.detail, atMillis: nowMillis };
        const after = { ...registry, failure };
        if (outcome.storedVersion === undefined) return { registry: after, step: { kind: "fail", detail: outcome.detail } };
        return { registry: after, step: tryUnlessTried(attempts, { version: outcome.storedVersion, migrateFrom: [], candidate: false }) };
    }
    if (outcome.kind === "crashed") {
        if (!candidate) return { registry, step: { kind: "fail", detail: outcome.detail } };
        // Whether the switch was made before the crash is read by a build that opens
        // only its own version: it opens, or answers the version the data is at.
        const failure = { version, reason: "error", detail: outcome.detail, atMillis: nowMillis };
        return { registry: { ...registry, failure }, step: tryUnlessTried(attempts, { version: registry.live ?? version, migrateFrom: [], candidate: false }) };
    }
    if (!candidate) return { registry, step: { kind: "missing", version } };
    // A download whose files are gone is fetched again by the next look for updates.
    const after = { ...registry, next: undefined, failure: failureBesides(registry, version) };
    if (registry.live === undefined) return { registry: after, step: { kind: "fail", detail: outcome.detail } };
    return { registry: after, step: tryUnlessTried(attempts, { version: registry.live, migrateFrom: [], candidate: false }) };
}

/**
 * The update that waits, as Settings shows it: the version, and why its last try did
 * not open it, if it was tried.
 * @param {Registry} registry
 * @returns {{ version: string, failure: Failure | undefined } | undefined}
 */
export function waitingUpdate(registry) {
    const { live, next } = registry;
    if (next === undefined || next === live) return undefined;
    return { version: next, failure: registry.failure?.version === next ? registry.failure : undefined };
}
