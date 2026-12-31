/**
 * How a browser build's engine opens the database: only by an explicit decision
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 *
 * The version stored in the database is the one switch that says which build's code
 * runs. The starter asks a build's engine to open with the list of versions it may
 * migrate from. The engine reads the stored version and answers `open` or `stayed`:
 * - no database yet, or one at its own version: it opens, and migrates nothing;
 * - a database at a version in the list: it runs the migration, which builds the new
 *   version in the inactive replica and moves the replica pointer only once that
 *   replica is verified. If that works, it opens; if not, the old replica is still the
 *   active one, untouched, and it answers `stayed` with the reason; if the start fails
 *   after the switch, it answers `failed`, and serves nothing;
 * - any other version: it answers `stayed` and writes nothing.
 * A browser that joined with a restore link and has no database yet counts as at the
 * version of the data the link brings, when vau.place says it: that data is restored
 * only by its own version's build, and never migrated by another, whatever the starter
 * asks (`version_gate.js`).
 * After `stayed` the starter starts the build of the stored version instead. Only once
 * it is to open or migrate does it call `beforeOpen`, which sets up what the engine
 * keeps outside the database (its log), so an engine that stays away writes nothing
 * anywhere. Its own version is a constant of its build (`version.js`), so opening the
 * data's build needs no write of its own.
 */

const generators = require("../generators");
const { registrationKey } = require("../skrynia");
const { isStorageFullError } = require("../storage_full");

/** @typedef {import('../capabilities/root').Capabilities} Capabilities */

/**
 * Why an engine did not open: the database is at a version it may not migrate from,
 * the migration needs vau.place and cannot reach it, the release has no migration from
 * the stored version, the browser's storage is full, or the migration failed otherwise.
 * @typedef {'other-version' | 'needs-vau-place' | 'incompatible' | 'storage-full' | 'error'} StayReason
 */

/**
 * What the open decision answers: it opened; it stayed away from data at
 * `storedVersion`, writing nothing (`fromLink` when that is the version of the data a
 * restore link brings to a browser that holds no database yet); or it switched the data
 * to its own version and then did not start (`failed`, with why, as for `stayed`).
 * @typedef {{ status: 'open' } | { status: 'stayed', storedVersion: string | undefined, reason: StayReason, detail: string, fromLink?: true } | { status: 'failed', reason: StayReason, detail: string }} OpenAnswer
 */

/** How long the quick look at vau.place before a migration that needs it may take. */
const REACHABLE_MILLIS = 5000;

/**
 * What to do with a database stored at `stored`, for a build at `own` that may migrate
 * from the versions in `migrateFrom`.
 * @param {string | undefined} stored
 * @param {string} own
 * @param {ReadonlyArray<string>} migrateFrom
 * @returns {'open' | 'migrate' | 'stay'}
 */
function openDecision(stored, own, migrateFrom) {
    if (stored === undefined || stored === own) return "open";
    return migrateFrom.includes(stored) ? "migrate" : "stay";
}

/**
 * @param {unknown} error
 * @returns {StayReason}
 */
function stayReasonOf(error) {
    if (generators.isNeedsVauPlaceError(error) || generators.skryniaSync.isUnreachableError(error)) return "needs-vau-place";
    if (generators.isJournalVersionCompatibilityError(error)) return "incompatible";
    if (isStorageFullError(error)) return "storage-full";
    return "error";
}

/**
 * Whether vau.place answers a small request within `REACHABLE_MILLIS`: any answer counts,
 * a refusal too. A browser that has not joined has nothing to fetch, and counts as
 * reachable.
 * @param {Capabilities} capabilities
 * @param {(millis: number) => Promise<void>} wait
 * @returns {Promise<boolean>}
 */
async function vauPlaceAnswers(capabilities, wait) {
    if (capabilities.grantTransport.reachable?.() === false) return false;
    if (!(await generators.skryniaSync.isSkryniaTransportSelected(capabilities))) return true;
    const { store, settings, client } = await generators.skryniaSync.openJoinedTransport(capabilities);
    try {
        const answered = client.head(registrationKey(settings.root, settings.device))
            .then(() => true, (error) => !generators.skryniaSync.isUnreachableError(error));
        return await Promise.race([answered, wait(REACHABLE_MILLIS).then(() => false)]);
    } finally {
        await store.close();
    }
}

/**
 * The version of the data a restore link brings to this browser, which has no database
 * yet, as vau.place says it within `REACHABLE_MILLIS`; `undefined` when it does not, or
 * the browser was not joined with a restore link. Out of reach, the start goes on, and
 * the restore itself is refused at another version (`version_gate.js`).
 * @param {Capabilities} capabilities
 * @param {(millis: number) => Promise<void>} wait
 * @returns {Promise<string | undefined>}
 */
async function restoreLinkVersion(capabilities, wait) {
    if (capabilities.grantTransport.reachable?.() === false) return undefined;
    const read = generators.skryniaSync.restoreLinkVersion(capabilities).catch(() => undefined);
    return await Promise.race([read, wait(REACHABLE_MILLIS).then(() => undefined)]);
}

/**
 * Open the database for the build at `own`, migrating it only from a version in
 * `migrateFrom`, or stay away from it.
 * @param {Capabilities} capabilities
 * @param {{ own: string, migrateFrom: ReadonlyArray<string>, wait: (millis: number) => Promise<void>, beforeOpen: () => Promise<void> }} options
 * @returns {Promise<OpenAnswer>}
 */
async function openOrStay(capabilities, options) {
    const stored = await generators.readStoredVersion(capabilities);
    if (stored.version === undefined) {
        // Nothing is stored yet, so nothing is migrated: the data a restore link brings
        // at another version is restored only by its own build.
        const brought = await restoreLinkVersion(capabilities, options.wait);
        if (brought !== undefined && brought !== options.own) {
            return { status: "stayed", storedVersion: brought, reason: "other-version", detail: "", fromLink: true };
        }
    }
    const decision = openDecision(stored.version, options.own, options.migrateFrom);
    if (decision === "stay") {
        return { status: "stayed", storedVersion: stored.version, reason: "other-version", detail: "" };
    }
    if (decision === "open" && stored.version === undefined) {
        // With no database yet nothing is started here: the data a restore link brings
        // is restored at the first request, and may wait for vau.place.
        await options.beforeOpen();
        return { status: "open" };
    }
    // A migration of a database with dropped Journal ranges or dropped values may read
    // them back from vau.place, after most of its work; with vau.place out of reach it
    // would fail there, so it is not started.
    const mayNeedVauPlace = decision === "migrate" && (stored.droppedJournal || await generators.holdsDroppedValue(capabilities));
    if (mayNeedVauPlace && !(await vauPlaceAnswers(capabilities, options.wait))) {
        return { status: "stayed", storedVersion: stored.version, reason: "needs-vau-place", detail: "vau.place cannot be reached" };
    }
    // A database at this build's own version is started here as well, so a start that
    // fails answers `failed` at every start until one goes through, and no screens mount
    // on an engine whose every request would fail.
    try {
        // Setting up what the engine keeps outside the database may fail too: the
        // database is then untouched.
        await options.beforeOpen();
        await capabilities.interface.ensureInitialized({ migrateFrom: options.migrateFrom });
        return { status: "open" };
    } catch (error) {
        // A failed start closes the database (`lifecycle.js`). What it is stored at now
        // says whether the switch was made before the failure.
        const after = await generators.readStoredVersion(capabilities);
        // A full storage's error often has no message of its own.
        const detail = isStorageFullError(error) ? "This browser's storage is full." : error instanceof Error ? error.message : String(error);
        capabilities.logger.logError({ error, stored: after.version, own: options.own }, "The engine did not start");
        // The data is at this version, the switch made now or before, and no build moves
        // it back; the engine did not start on it, so it serves nothing, and the page says
        // so with "Try again" instead of showing screens whose every request fails.
        // The reason lets the page say plainly that the storage is full, and how to free it.
        const reason = stayReasonOf(error);
        if (after.version === options.own) return { status: "failed", reason, detail };
        return { status: "stayed", storedVersion: after.version, reason, detail };
    }
}

module.exports = {
    openDecision,
    openOrStay,
};
