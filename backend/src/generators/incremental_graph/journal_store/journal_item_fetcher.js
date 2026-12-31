/**
 * Who may fetch a dropped Journal range from the cache folder, and when
 * (`docs/specs/skrynia-local-storage-limit.md`, "Maintenance passes fetch inside the
 * pass").
 *
 * A maintenance pass (a synchronization with its publish, a migration, a reset, the
 * engine's start) holds the exclusive lock and may talk to vau.place. It runs inside
 * `withJournalItemFetcher`, and every reader of local Journal rows that meets a dropped
 * range during that time fetches it with the fetcher installed here. Outside such a
 * pass no fetcher is installed, and the same reader throws `MissingDataError` instead,
 * so a pull or a commit never waits for the network.
 *
 * One engine runs per browser, and a maintenance pass holds the exclusive lock, so no
 * pull or commit runs while a fetcher is installed. A fetcher only returns bytes that
 * hash to what was asked for, so a reader that used another database's fetcher could
 * only read the right bytes or fail.
 */

/**
 * The rows a dropped Journal item stands for: one writer's coordinates `from..to`. A
 * fetcher whose cache object is missing or damaged rebuilds the item from them.
 * @typedef {{ author: string, from: bigint, to: bigint }} JournalItemRange
 */

/**
 * Read one cache item by its hash and size, checked against both, as text.
 * @typedef {(sha256: string, bytes: number, range: JournalItemRange) => Promise<string>} JournalItemFetcher
 */

/**
 * Log a state that the rules of the dropped rows say never happens, which a reader
 * met and mended inside the pass, with what names it.
 * @typedef {(message: string, details: Record<string, unknown>) => void} JournalBugReport
 */

/** @type {JournalItemFetcher | undefined} */
let installed = undefined;

/** @type {JournalBugReport | undefined} */
let reporter = undefined;

/**
 * Run `procedure` with `fetcher` installed, and put back what was installed before.
 * @template T
 * @param {JournalItemFetcher | undefined} fetcher
 * @param {() => Promise<T>} procedure
 * @param {JournalBugReport} [report] - Where a reader inside the pass logs a bug it met.
 * @returns {Promise<T>}
 */
async function withJournalItemFetcher(fetcher, procedure, report = undefined) {
    const before = installed;
    const reportBefore = reporter;
    installed = fetcher ?? before;
    reporter = report ?? reportBefore;
    try {
        return await procedure();
    } finally {
        installed = before;
        reporter = reportBefore;
    }
}

/** @returns {JournalItemFetcher | undefined} - The fetcher of the running maintenance pass. */
function currentJournalItemFetcher() {
    return installed;
}

/** @returns {JournalBugReport | undefined} - Where the running maintenance pass logs a bug a reader met. */
function currentJournalBugReport() {
    return reporter;
}

module.exports = {
    currentJournalBugReport,
    currentJournalItemFetcher,
    withJournalItemFetcher,
};
