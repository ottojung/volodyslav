/**
 * Who may fetch a dropped value from the cache folder inside a maintenance pass, and
 * when (`docs/specs/skrynia-local-storage-limit.md`, "Maintenance passes fetch inside
 * the pass", "Migrations, rebuild and reset").
 *
 * A version migration holds the exclusive lock and may talk to vau.place. It runs
 * inside `withValueItemFetcher`, and a read of a value row whose blob is dropped fetches
 * the blob's bytes with the fetcher installed here, uses them, and lets go of them: the
 * blob row is not written back, so the pass keeps at most the one value it is reading.
 * Outside such a pass no fetcher is installed, and the same read throws
 * `MissingDataError` instead, so a pull never waits for the network under a lock: its
 * own loop fetches outside every lock (`missing_data.js`).
 *
 * A migration reads only the values it rewrites or reads for its callback; a value it
 * carries as it is stays a stub and is not read (`migration_source.js`).
 */

/**
 * Read the stored text of a dropped value row's blob, checked against its hash and size.
 * @typedef {(sha256: string, bytes: number, key: string) => Promise<string>} ValueItemFetcher
 */

/** @type {ValueItemFetcher | undefined} */
let installed = undefined;

/**
 * Run `procedure` with `fetcher` installed, and put back what was installed before.
 * @template T
 * @param {ValueItemFetcher | undefined} fetcher
 * @param {() => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function withValueItemFetcher(fetcher, procedure) {
    const before = installed;
    installed = fetcher ?? before;
    try {
        return await procedure();
    } finally {
        installed = before;
    }
}

/** @returns {ValueItemFetcher | undefined} - The fetcher of the running maintenance pass. */
function currentValueItemFetcher() {
    return installed;
}

module.exports = {
    currentValueItemFetcher,
    withValueItemFetcher,
};
