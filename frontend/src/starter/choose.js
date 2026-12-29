/**
 * The starter's choices, with no input or output of their own
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 *
 * The version stored in the database is the one switch that says which build runs.
 * The starter keeps two builds: `live`, the one the data was last opened with, and
 * `next`, the newest complete download. At each start it tries `next` first, asking it
 * to migrate from `live`; if `next` stays away, or no update waits, it opens the build
 * of the version the data is at. These functions say which build to try, and what to
 * do with each answer. A release never goes back: no version that was ever live here,
 * and none older than `live`, is taken as `next`.
 */

/** How long after a failure that is not for want of vau.place an update waits. */
export const RETRY_MILLIS = 24 * 60 * 60 * 1000;

/** How long an update waits after vau.place stopped answering in the middle of it. */
export const MIDWAY_RETRY_MILLIS = 60 * 60 * 1000;

/** How many tries of an update in a row may end with the tab before it waits a day. */
export const MAX_INTERRUPTED = 3;

/** At most this many builds are tried in one start. */
const MAX_ATTEMPTS = 4;

/**
 * Why the last try of an update did not open it (`backend/src/browser/engine_open.js`):
 * `needs-vau-place`, `incompatible` or `error` as the engine or the starter answered,
 * or `interrupted` while it ran, as the tab may close before any answer.
 * @typedef {object} Failure
 * @property {string} version - The build that was tried.
 * @property {string} reason - `needs-vau-place`, `incompatible`, `error` or `interrupted`.
 * @property {string} detail
 * @property {number} atMillis
 * @property {boolean} midway - For `needs-vau-place`: vau.place answered the check
 *   before the migration, and stopped answering during it.
 * @property {number} tries - For `interrupted`: how many tries in a row ended so.
 */

/**
 * What the starter keeps between starts.
 * @typedef {object} Registry
 * @property {string | undefined} live - The build the data was last opened with.
 * @property {string | undefined} next - A complete download newer than `live`.
 * @property {Failure | undefined} failure - The last failed try of `next`.
 * @property {boolean} retry - "Try the update again" was pressed.
 * @property {Array<string>} wasLive - Every version that was ever `live` here.
 */

/**
 * One build to start, with the versions it may migrate from; `candidate` when it is
 * `next`, tried as an update.
 * @typedef {{ version: string, migrateFrom: Array<string>, candidate: boolean }} Attempt
 */

/**
 * What came of an attempt: the engine opened; it stayed away, with the version the
 * data is stored at; its worker died, gave no answer or was stopped; or the build's
 * files could not be loaded.
 * @typedef {{ kind: 'open' } | { kind: 'stayed', storedVersion: string | undefined, reason: string, detail: string, midway: boolean } | { kind: 'crashed', detail: string } | { kind: 'missing', detail: string }} Outcome
 */

/**
 * What to do next: mount the build just opened; try another; say that the files of
 * the version the data is at are not here; or say that nothing could start.
 * @typedef {{ kind: 'mount' } | { kind: 'try', attempt: Attempt } | { kind: 'missing', version: string } | { kind: 'fail', detail: string }} Step
 */

/** @returns {Registry} */
export function emptyRegistry() {
    return { live: undefined, next: undefined, failure: undefined, retry: false, wasLive: [] };
}

/**
 * The tag and commit count of a `git describe` version such as `v0.1.0-7669-g6fd92509`
 * (a suffix after the hash allowed), or `undefined` for any other name.
 * @param {string} version
 * @returns {{ tag: string, count: number } | undefined}
 */
function describeParts(version) {
    const match = /^(.+)-(\d+)-g[0-9a-f]{7,}(?:$|-)/.exec(version);
    if (match === null || match[1] === undefined || match[2] === undefined) return undefined;
    return { tag: match[1], count: Number(match[2]) };
}

/**
 * Whether release `version` comes before release `than`: both are `git describe`
 * versions of the same tag, and `version` counts fewer commits. Any other pair is not
 * ordered here.
 * @param {string} version
 * @param {string} than
 * @returns {boolean}
 */
export function isOlder(version, than) {
    const own = describeParts(version);
    const other = describeParts(than);
    return own !== undefined && other !== undefined && own.tag === other.tag && own.count < other.count;
}

/**
 * Whether `version` may be the update: it is not live, was never live here, and is not
 * older than live.
 * @param {Registry} registry
 * @param {string} version
 * @returns {boolean}
 */
export function mayBeNext(registry, version) {
    const { live } = registry;
    return version !== live && !registry.wasLive.includes(version) && !(live !== undefined && isOlder(version, live));
}

/**
 * Whether `next` is to be tried now: when it was not tried, or the button was pressed;
 * at every start after the check for vau.place failed; an hour after vau.place stopped
 * answering during it; at the next start after the tab ended a try, up to
 * `MAX_INTERRUPTED` in a row; and after any other failure, once a day.
 * @param {Registry} registry
 * @param {number} nowMillis
 * @returns {boolean}
 */
export function shouldTryNext(registry, nowMillis) {
    const { next, failure } = registry;
    if (next === undefined || !mayBeNext(registry, next)) return false;
    if (failure === undefined || failure.version !== next || registry.retry) return true;
    const waited = nowMillis - failure.atMillis;
    if (failure.reason === "needs-vau-place") return !failure.midway || waited >= MIDWAY_RETRY_MILLIS;
    if (failure.reason === "interrupted" && failure.tries < MAX_INTERRUPTED) return true;
    return waited >= RETRY_MILLIS;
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
 * because the tab or the browser stopped during it, counts as interrupted.
 * @param {Registry} registry
 * @param {Attempt} attempt
 * @param {number} nowMillis
 * @returns {Registry}
 */
export function beforeAttempt(registry, attempt, nowMillis) {
    if (!attempt.candidate) return registry;
    const before = registry.failure;
    const tries = before !== undefined && before.version === attempt.version && before.reason === "interrupted" ? before.tries + 1 : 1;
    const detail = "The update stopped before it finished: the tab closed or the browser stopped during it.";
    const failure = { version: attempt.version, reason: "interrupted", detail, atMillis: nowMillis, midway: false, tries };
    return { ...registry, failure, retry: false };
}

/**
 * The registry with `version` live, and kept among the versions ever live.
 * @param {Registry} registry
 * @param {string} version
 * @returns {Registry}
 */
function withLive(registry, version) {
    const wasLive = registry.wasLive.includes(version) ? registry.wasLive : [...registry.wasLive, version];
    return { ...registry, live: version, wasLive };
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
        return { registry: withLive({ ...registry, next, failure: failureBesides(registry, version), retry }, version), step: { kind: "mount" } };
    }
    if (outcome.kind === "stayed") {
        // Data at a version the update was not told to migrate from is no failure of
        // the update: its build opens it, and the update is tried from there next time.
        const failure = !candidate ? registry.failure
            : outcome.reason === "other-version" ? failureBesides(registry, version)
                : { version, reason: outcome.reason, detail: outcome.detail, atMillis: nowMillis, midway: outcome.midway, tries: 0 };
        const after = { ...registry, failure };
        if (outcome.storedVersion === undefined) return { registry: after, step: { kind: "fail", detail: outcome.detail } };
        // The data is at that version: it is live here whether or not its build opens,
        // so a later update migrates from it.
        return { registry: withLive(after, outcome.storedVersion), step: tryUnlessTried(attempts, { version: outcome.storedVersion, migrateFrom: [], candidate: false }) };
    }
    if (outcome.kind === "crashed") {
        if (!candidate) return { registry, step: { kind: "fail", detail: outcome.detail } };
        // Whether the switch was made before the crash is read by a build that opens
        // only its own version: it opens, or answers the version the data is at.
        const failure = { version, reason: "error", detail: outcome.detail, atMillis: nowMillis, midway: false, tries: 0 };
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
    const { next } = registry;
    if (next === undefined || !mayBeNext(registry, next)) return undefined;
    return { version: next, failure: registry.failure?.version === next ? registry.failure : undefined };
}
