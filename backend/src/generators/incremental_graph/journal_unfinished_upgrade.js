/**
 * Recognize a pre-Journal database left by an upgrade which stopped halfway.
 *
 * An upgrade installs the canonical bootstrap first and runs the ordinary migration
 * after it. Stopped in between, it leaves a database which holds a Journal but still
 * carries the pre-Journal version. The pre-Journal release can go on using such a
 * database, and then its graph changes while its Journal does not. So its graph is the
 * truth and its Journal is a leftover, and the next upgrade must bootstrap it again.
 *
 * Two facts, which both have to hold, tell it from a database of a Journal release:
 *
 * - every retained record was written by an upgrade (reason `bootstrap` or `migration`).
 *   No graph API is exposed before the ordinary migration ends, and everything a
 *   Journal release does with a graph afterwards (computing, changing, synchronizing,
 *   resetting) records other reasons. A database which has any history of its own to
 *   lose therefore never passes;
 * - it still carries the version it was bootstrapped at. The bootstrap keeps that
 *   version, which is the one the cohort's canonical artifact names, since only a
 *   database of exactly the artifact's version can be bootstrapped with it (§3 of
 *   `incremental-graph-journal-migrations.md`). Only the ordinary migration changes it,
 *   to the version of a Journal release, which the pre-Journal artifact never names.
 *
 * The reason `migration` is accepted because a migration stopped before its cutover
 * leaves its records in the inactive replica, and a synchronization by the pre-Journal
 * release selects that replica without touching its Journal. Stopped while it still
 * copied the history, the migration leaves only the first records of the bootstrap there,
 * or nothing at all (`migration_journal.js`), so the records decide this case as well.
 */

const {
    isCanonicalBootstrapExists,
    isCanonicalBootstrapIndeterminate,
    isWriterStateRecord,
    makeJournalPublicationError,
    queryCanonicalBootstrap,
} = require('./journal');
const { versionToString } = require('./database');

/** @typedef {import('./journal/errors').AnyJournalError} JournalError */
/** @typedef {import('./journal/records').JournalRecord} JournalRecord */
/** @typedef {import('./journal').CohortBootstrapSource} CohortBootstrapSource */

/**
 * How far an upgrade went according to records which it alone wrote: `bootstrapped`, or
 * `migrated` when a migration wrote some of them too. `undefined` when anything else
 * wrote a record, or when no record comes from a bootstrap.
 *
 * @param {AsyncIterable<JournalRecord | JournalError>} records
 * @returns {Promise<"bootstrapped" | "migrated" | undefined>}
 */
async function unusedUpgradeStage(records) {
    let bootstrapped = false;
    let migrated = false;
    for await (const record of records) {
        if (record instanceof Error) {
            return undefined;
        }
        if (isWriterStateRecord(record)) {
            continue;
        }
        if (record.reason === 'bootstrap') {
            bootstrapped = true;
        } else if (record.reason === 'migration') {
            migrated = true;
        } else {
            return undefined;
        }
    }
    if (!bootstrapped) {
        return undefined;
    }
    return migrated ? 'migrated' : 'bootstrapped';
}

/**
 * Whether a database or checkpoint which holds a Journal is a pre-Journal one left by an
 * unfinished upgrade.
 *
 * The cohort is asked only when the records pass, so an ordinary migration of a database
 * in use needs no network.
 *
 * @param {object} request
 * @param {string} request.storedVersion - The version the database carries.
 * @param {string} request.runningVersion - The running release's version. A database
 *   which carries it is past its migration.
 * @param {AsyncIterable<JournalRecord | JournalError>} request.records - Its records.
 * @param {CohortBootstrapSource} request.source
 * @returns {Promise<boolean | JournalError>} An error when the cohort could not answer.
 */
async function isUnfinishedUpgrade({ storedVersion, runningVersion, records, source }) {
    const stage = storedVersion === runningVersion ? undefined : await unusedUpgradeStage(records);
    if (stage === undefined) {
        return false;
    }
    const canonical = await queryCanonicalBootstrap(source);
    if (isCanonicalBootstrapIndeterminate(canonical)) {
        return makeJournalPublicationError(
            'the database may be left by an upgrade which was interrupted, and the shared ' +
                'repository could not be asked: ' + canonical.detail
        );
    }
    if (isCanonicalBootstrapExists(canonical)) {
        return versionToString(canonical.artifact.databaseVersion) === storedVersion;
    }
    // Somebody emptied the slot after the bootstrap, so no version is on record. Then only
    // a database no migration ever wrote to is known to be before its first one.
    return stage === 'bootstrapped';
}

module.exports = {
    isUnfinishedUpgrade,
    unusedUpgradeStage,
};
