/**
 * The starter's choices, with no input or output of their own
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 *
 * The version stored in the database is the one switch that says which build runs.
 * The starter keeps two builds: `live`, the one the data was last opened with, and
 * `next`, the newest complete download. At each start it tries `next` first, asking it
 * to migrate from `live`; if `next` stays away, or no update waits, it opens the build
 * of the version the data is at; a build that stays away from data at another version,
 * where no other `next` is named, is tried as its update in the same start
 * (`asUpdate`). These functions say which build to try, and what to
 * do with each answer, given the builds here. A release never goes back: a build is
 * tried as the update only when its name proves it newer than the version it migrates
 * from (`mayBeNext`), so the data never moves to an older build, nor to one whose
 * order is not known.
 */

/** How long after a failure that is not for want of vau.place an update waits. */
export const RETRY_MILLIS = 24 * 60 * 60 * 1000;

/**
 * Why the last try of an update did not open it (`backend/src/browser/engine_open.js`):
 * `needs-vau-place`, `incompatible`, `storage-full` or `error` as the engine or the
 * starter answered,
 * `skipped` when "Skip for now" ended it, or `interrupted` while it ran, as the tab may
 * close before any answer.
 * @typedef {object} Failure
 * @property {string} version - The build that was tried.
 * @property {string} reason - `needs-vau-place`, `incompatible`, `storage-full`, `error`, `skipped` or `interrupted`.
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
 * @property {{ version: string, atMillis: number }} [checked] - When a look for
 *   updates last checked every file of the build `version` against its hash
 *   (`recheckDue`).
 */

/** How often a look for updates checks the live build's files against their hashes. */
export const RECHECK_MILLIS = 24 * 60 * 60 * 1000;

/**
 * Whether the look for updates is to check the live build's files against their hashes
 * again: at most once a day, so a damaged file that does not stop the start (a style
 * sheet, a chunk loaded later) is found and fetched again.
 * @param {Registry} registry
 * @param {number} nowMillis
 * @returns {boolean}
 */
export function recheckDue(registry, nowMillis) {
    const { live, checked } = registry;
    if (live === undefined) return false;
    return checked === undefined || checked.version !== live || nowMillis - checked.atMillis >= RECHECK_MILLIS;
}

/**
 * One build to start, with the versions it may migrate from; `candidate` when it is
 * `next`, tried as an update; `link` when it is the build of the version of the data a
 * restore link brings, which only that build restores.
 * @typedef {{ version: string, migrateFrom: Array<string>, candidate: boolean, link?: true }} Attempt
 */

/**
 * What came of an attempt: the engine opened; it stayed away, with the version the
 * data is stored at (`fromLink` when nothing is stored yet, and that is the version of
 * the data a restore link brings); its worker died or gave no answer, or the build's
 * entry did not load although its files are here (`storageFull` when it could not open
 * for a full storage); "Skip for now" ended it; the build's files are neither here nor on
 * vau.place; or its engine switched the data to its version and then did not start
 * (`failed`, `storageFull` when for a full storage).
 * @typedef {{ kind: 'open' } | { kind: 'stayed', storedVersion: string | undefined, reason: string, detail: string, fromLink?: boolean } | { kind: 'crashed', detail: string, storageFull?: boolean } | { kind: 'skipped' } | { kind: 'missing', detail: string } | { kind: 'failed', detail: string, storageFull?: boolean }} Outcome
 */

/**
 * What to do next: mount the build just opened; try another (`missing` names the
 * version the data is at when its files are neither here nor on vau.place); say that
 * those files are not here (`link` when that is the data a restore link brings, which
 * no other build restores); or say that nothing could start.
 * @typedef {{ kind: 'mount' } | { kind: 'try', attempt: Attempt, missing?: string } | { kind: 'missing', version: string, link?: boolean } | { kind: 'fail', detail: string }} Step
 */

/** @returns {Registry} */
export function emptyRegistry() {
    return { live: undefined, next: undefined, failure: undefined, retry: false };
}

/**
 * The tag and commit count of a `git describe` version such as `v0.1.0-7669-g6fd92509`
 * (a suffix after the hash allowed). Any other name counts as a tag with no commits
 * after it, as `git describe` names a release made at its tag.
 * @param {string} version
 * @returns {{ tag: string, count: number }}
 */
function describeParts(version) {
    const match = /^(.+)-(\d+)-g[0-9a-f]{7,}(?:$|-)/.exec(version);
    if (match === null || match[1] === undefined || match[2] === undefined) return { tag: version, count: 0 };
    return { tag: match[1], count: Number(match[2]) };
}

/**
 * The numbers of a tag such as `v0.2.0`, or `undefined` for a tag of another form.
 * @param {string} tag
 * @returns {Array<number> | undefined}
 */
function tagNumbers(tag) {
    return /^v?\d+(?:\.\d+)*$/.test(tag) ? tag.replace(/^v/, "").split(".").map(Number) : undefined;
}

/**
 * Below 0, 0 or above 0 as the numbers `own` come before, with or after `other`, a
 * missing part counting as 0.
 * @param {Array<number>} own
 * @param {Array<number>} other
 * @returns {number}
 */
function compareNumbers(own, other) {
    for (let index = 0; index < Math.max(own.length, other.length); index += 1) {
        const difference = (own[index] ?? 0) - (other[index] ?? 0);
        if (difference !== 0) return difference;
    }
    return 0;
}

/**
 * Whether release `version` provably comes before release `than`, by their `git
 * describe` names: of one tag, `version` counts fewer commits after it; of two tags
 * that are both numbers such as `v0.1.0` and `v0.2.0`, its tag's numbers are lower.
 * Any other pair is not ordered, and neither is older.
 * @param {string} version
 * @param {string} than
 * @returns {boolean}
 */
export function isOlder(version, than) {
    const own = describeParts(version);
    const other = describeParts(than);
    if (own.tag === other.tag) return own.count < other.count;
    const ownNumbers = tagNumbers(own.tag);
    const otherNumbers = tagNumbers(other.tag);
    return ownNumbers !== undefined && otherNumbers !== undefined && compareNumbers(ownNumbers, otherNumbers) < 0;
}

/**
 * The order a list of builds is kept in, newest first wherever `isOlder` orders two of
 * them. Names whose tags are no numbers come after the rest, and names nothing else
 * tells apart go by the name itself, so the order is one and the same whatever order
 * the names come in.
 * @param {string} first
 * @param {string} second
 * @returns {number}
 */
export function newestFirst(first, second) {
    const own = describeParts(first);
    const other = describeParts(second);
    const ownNumbers = tagNumbers(own.tag);
    const otherNumbers = tagNumbers(other.tag);
    if (ownNumbers === undefined || otherNumbers === undefined) {
        if (ownNumbers !== otherNumbers) return ownNumbers === undefined ? 1 : -1;
    } else {
        const tags = compareNumbers(otherNumbers, ownNumbers);
        if (tags !== 0) return tags;
    }
    if (own.tag !== other.tag) return own.tag < other.tag ? 1 : -1;
    if (own.count !== other.count) return other.count - own.count;
    return first === second ? 0 : first < second ? 1 : -1;
}

/**
 * Whether `version` may be the update: its name proves it newer than live (`isOlder`),
 * which no version live here before is, as the data only moves forward. With nothing
 * live, any build may be tried, as it migrates from nothing.
 * @param {Registry} registry
 * @param {string} version
 * @returns {boolean}
 */
export function mayBeNext(registry, version) {
    return registry.live === undefined || isOlder(registry.live, version);
}

/**
 * `version` when it is the newest release (`lookForUpdates` in `registry.js`) and its name is ordered neither before nor
 * after the version the data is at, so this browser can't take it as the update.
 * @param {Registry} registry
 * @param {string} version
 * @returns {string | undefined}
 */
export function refusedRelease(registry, version) {
    const { live } = registry;
    if (live === undefined || version === live || mayBeNext(registry, version) || isOlder(version, live)) return undefined;
    return version;
}

/**
 * Whether `next` is to be tried now: when it was not tried, or the button was pressed;
 * at every start after it failed for want of vau.place; and after any other failure
 * (a skip and a try the tab ended included), once a day.
 * @param {Registry} registry
 * @param {number} nowMillis
 * @returns {boolean}
 */
export function shouldTryNext(registry, nowMillis) {
    const { next, failure } = registry;
    if (next === undefined || !mayBeNext(registry, next)) return false;
    if (failure === undefined || failure.version !== next || registry.retry) return true;
    return failure.reason === "needs-vau-place" || nowMillis - failure.atMillis >= RETRY_MILLIS;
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
    const detail = "The update stopped before it finished: the tab closed or the browser stopped during it.";
    return { ...registry, failure: { version: attempt.version, reason: "interrupted", detail, atMillis: nowMillis }, retry: false };
}

/**
 * Whether this start already opened `version`'s build with nothing to migrate from.
 * @param {Array<Attempt>} attempts
 * @param {string} version
 * @returns {boolean}
 */
function triedPlain(attempts, version) {
    return attempts.some((other) => other.version === version && other.migrateFrom.length === 0);
}

/**
 * Open the build of `attempt`, unless this start already tried it with nothing to
 * migrate from. An engine opens its own version or answers the one the data is at, so
 * a start tries the update, the build the registry names, and the build of the version
 * the data is at, and then each other build here (`orAnotherBuild`).
 * @param {Array<Attempt>} attempts
 * @param {Attempt} attempt
 * @returns {Step}
 */
function tryOpening(attempts, attempt) {
    if (triedPlain(attempts, attempt.version)) {
        return { kind: "fail", detail: `The app's files of version ${attempt.version} did not open its data.` };
    }
    return { kind: "try", attempt };
}

/**
 * The step after `step` when it gives up on opening (`fail` or `missing`): the next of
 * the whole builds here not yet opened with nothing to migrate from (`completeBuilds`
 * in `registry.js`). Its engine opens only its own version or answers the one the data
 * is at, so a guess that fails (a registry made again whose newest build is a broken
 * former update, the data's build under another name than the registry gives) never
 * keeps the data's own build from being tried, and nothing opens the data at
 * another version. When every one was tried, `step` itself.
 * @param {Array<Attempt>} attempts
 * @param {ReadonlyArray<string>} here - The whole builds here, newest first.
 * @param {Step} step
 * @returns {Step}
 */
function orAnotherBuild(attempts, here, step) {
    if (step.kind !== "fail" && step.kind !== "missing") return step;
    const version = here.find((other) => !triedPlain(attempts, other));
    if (version === undefined) return step;
    const attempt = { version, migrateFrom: [], candidate: false };
    return step.kind === "missing" ? { kind: "try", attempt, missing: step.version } : { kind: "try", attempt };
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
 * The registry after `outcome` of the last of `attempts`, and the next step: where that
 * gives up on opening, another build here (`orAnotherBuild`), unless the data is at the
 * version of the build that just failed on it, or is a restore link's data whose own
 * build can't be had, which no other build opens.
 * @param {Registry} registry - As before that attempt (`beforeAttempt` included).
 * @param {Array<Attempt>} attempts - Every attempt of this start, the last one just made.
 * @param {Outcome} outcome
 * @param {number} nowMillis
 * @param {ReadonlyArray<string>} here - The whole builds here, newest first.
 * @returns {{ registry: Registry, step: Step }}
 */
export function afterOutcome(registry, attempts, outcome, nowMillis, here) {
    const next = choiceAfter(registry, attempts, outcome, nowMillis);
    if (outcome.kind === "failed" || (next.step.kind === "missing" && next.step.link === true)) return next;
    return { registry: next.registry, step: orAnotherBuild(attempts, here, next.step) };
}

/**
 * A build that answered the data at `stored` is tried as the data's update in this very
 * start, as it would be at the next, under the same rules: where its name proves it
 * newer than `stored` (`mayBeNext`, with `stored` live), the registry here names no
 * other `next` (it was made again from the builds here, or from the newest release on
 * vau.place, as the registry was gone), and the retries allow it (`shouldTryNext`). So
 * a browser whose registry does not last between starts still updates, and a guess
 * older than the data, or of no known order, is never its update. `undefined` when it
 * may not be, or this start already tried it as the update.
 * @param {Registry} registry - With `stored` live.
 * @param {Array<Attempt>} attempts
 * @param {string} version
 * @param {string} stored
 * @param {number} nowMillis
 * @returns {{ registry: Registry, step: Step } | undefined}
 */
function asUpdate(registry, attempts, version, stored, nowMillis) {
    if (attempts.some((other) => other.candidate && other.version === version)) return undefined;
    if (registry.next !== undefined && registry.next !== version) return undefined;
    const withNext = { ...registry, next: version };
    if (!shouldTryNext(withNext, nowMillis)) return undefined;
    return { registry: withNext, step: { kind: "try", attempt: { version, migrateFrom: [stored], candidate: true } } };
}

/**
 * The registry after `outcome` of the last of `attempts`, and the step its own answer
 * says.
 * @param {Registry} registry
 * @param {Array<Attempt>} attempts
 * @param {Outcome} outcome
 * @param {number} nowMillis
 * @returns {{ registry: Registry, step: Step }}
 */
function choiceAfter(registry, attempts, outcome, nowMillis) {
    const attempt = attempts[attempts.length - 1];
    if (attempt === undefined) return { registry, step: { kind: "fail", detail: "Nothing was tried." } };
    const { version, candidate } = attempt;
    if (outcome.kind === "open") {
        const next = registry.next === version ? undefined : registry.next;
        const retry = candidate ? false : registry.retry;
        return { registry: { ...registry, live: version, next, failure: failureBesides(registry, version), retry }, step: { kind: "mount" } };
    }
    if (outcome.kind === "failed") {
        // The data is at this build's version, so it is live; the page says it did not
        // start, with "Try again", which opens this build again, at every start until
        // one goes through.
        const next = registry.next === version ? undefined : registry.next;
        const detail = attempt.migrateFrom.length > 0
            ? `the data was updated to Volodyslav ${version}, which then stopped (${outcome.detail}). Nothing saved is lost.`
            : `Volodyslav ${version}, the version the data is at, stopped as it started (${outcome.detail}). Nothing saved is lost.`;
        return { registry: { ...registry, live: version, next, failure: failureBesides(registry, version), retry: false }, step: { kind: "fail", detail } };
    }
    if (outcome.kind === "stayed") {
        // Data at a version the update was not told to migrate from is no failure of
        // the update: its build opens it, and the update is tried from there next time.
        const failure = !candidate ? registry.failure
            : outcome.reason === "other-version" ? failureBesides(registry, version)
                : { version, reason: outcome.reason, detail: outcome.detail, atMillis: nowMillis };
        const after = { ...registry, failure };
        if (outcome.storedVersion === undefined) return { registry: after, step: { kind: "fail", detail: outcome.detail } };
        // Nothing is stored yet, so nothing is live: only the build of the version of the
        // link's data restores it.
        if (outcome.fromLink === true) {
            return { registry: after, step: tryOpening(attempts, { version: outcome.storedVersion, migrateFrom: [], candidate: false, link: true }) };
        }
        // The data is at that version: it is live here whether or not its build opens,
        // so a later update migrates from it.
        const atData = { ...after, live: outcome.storedVersion };
        return asUpdate(atData, attempts, version, outcome.storedVersion, nowMillis)
            ?? { registry: atData, step: tryOpening(attempts, { version: outcome.storedVersion, migrateFrom: [], candidate: false }) };
    }
    if (outcome.kind === "crashed" || outcome.kind === "skipped") {
        const detail = outcome.kind === "crashed" ? outcome.detail : "";
        if (!candidate) return { registry, step: { kind: "fail", detail } };
        // Whether the switch was made before the crash or the skip is read by a build
        // that opens only its own version: it opens, or answers the version the data is
        // at.
        const full = outcome.kind === "crashed" && outcome.storageFull === true;
        const failure = { version, reason: outcome.kind === "skipped" ? "skipped" : full ? "storage-full" : "error", detail, atMillis: nowMillis };
        return { registry: { ...registry, failure }, step: tryOpening(attempts, { version: registry.live ?? version, migrateFrom: [], candidate: false }) };
    }
    // A restore link's data whose own build can't be had is opened by no build: only its
    // own build restores it, and no other is proven to know what it holds.
    if (!candidate && attempt.link === true) return { registry, step: { kind: "missing", version, link: true } };
    // Only the build of the version the data is at, as far as is known here, is said to
    // be missing; a guess whose files are gone is one more build that did not open.
    if (!candidate) return { registry, step: version === registry.live ? { kind: "missing", version } : { kind: "fail", detail: outcome.detail } };
    // A download whose files are gone is fetched again by the next look for updates.
    const after = { ...registry, next: undefined, failure: failureBesides(registry, version) };
    if (registry.live === undefined) return { registry: after, step: { kind: "fail", detail: outcome.detail } };
    return { registry: after, step: tryOpening(attempts, { version: registry.live, migrateFrom: [], candidate: false }) };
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
