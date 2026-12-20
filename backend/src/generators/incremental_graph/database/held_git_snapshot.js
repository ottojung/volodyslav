/**
 * A remote host's rendered snapshot, read key by key straight from its Git commit.
 *
 * The ordinary synchronization adds a worktree for a remote host branch, checks out the
 * whole rendered tree and scans every file of it into the inactive replica, which costs
 * work proportional to the host's whole database even when the host has a handful of
 * new records. A Journal receiver reads only a few named keys of a held snapshot: its
 * metadata, its committed writer state and the records of the foreign suffixes it is
 * missing. This module is that read. It pins the branch to one commit, then answers a
 * batch of key requests with one `git cat-file --batch` call, so a synchronization reads
 * exactly the keys it imports and nothing else of the host's tree.
 *
 * The file paths are derived from the same key encoding the renderer uses, so this reader
 * stays in step with `renderToFilesystem`.
 */

const { keyToRelativePath, parseRawValue } = require('./encoding');

/** @typedef {import('../../../subprocess/command').Command} Command */

/**
 * @typedef {object} HeldGitSnapshotCapabilities
 * @property {Command} git
 */

/**
 * One key of one sublevel of the held replica.
 *
 * @typedef {object} HeldKeyRequest
 * @property {string} sublevel - The replica sublevel, e.g. `journal` or `global`.
 * @property {string} key - The key inside that sublevel.
 */

/**
 * The properties this type carries are:
 * - `commit` names the one commit every read answers from, so the reads of one
 *   synchronization never mix two cuts of the host;
 * - `readValues(requests)` answers every request in order, with `undefined` for a key
 *   the snapshot does not hold, and costs one Git call per bounded chunk of the keys it
 *   has not already read;
 * - `requestCount()` reports how many keys were read from Git so far, so tests can
 *   bound the work a synchronization does against the host's snapshot.
 *
 * @typedef {object} HeldGitSnapshot
 * @property {string} commit
 * @property {(requests: ReadonlyArray<HeldKeyRequest>) => Promise<Array<unknown>>} readValues
 * @property {() => number} requestCount
 */

/** The most keys one `git cat-file --batch` call is asked for. */
const READ_CHUNK_SIZE = 2000;

/**
 * How many values one snapshot keeps after reading them.
 *
 * Synchronization passes over the records it imports more than once (staging, replay and
 * publication each read the suffixes), and a value of the pinned commit never changes.
 * A small change is read from Git once; an import larger than the bound is still correct
 * and its later passes read by object id from the directory listing.
 */
const VALUE_CACHE_SIZE = 4096;

/**
 * How many keys of one directory the reads of one snapshot must ask for before the
 * directory's listing is read once and later keys are resolved from it.
 *
 * Git resolves `<commit>:<path>` by scanning the path's directory object, and a
 * rendered directory holds one file per key, so each lookup costs that directory's size.
 * A synchronization that reads a few keys pays that per key, which is cheaper than
 * listing the directory. One that reads many, such as a first synchronization importing a
 * host's whole history, lists the directory once and then reads each value by object id.
 */
const LISTING_THRESHOLD = 256;

class HeldSnapshotReadError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'HeldSnapshotReadError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is HeldSnapshotReadError}
 */
function isHeldSnapshotReadError(object) {
    return object instanceof HeldSnapshotReadError;
}

/**
 * Split `git cat-file --batch` output into one entry per request line.
 *
 * Each answer is either `<oid> <type> <size>\n<content>\n` or `<name> missing\n`.
 * The content is split by its byte size, so a value holding newlines or non-ASCII
 * text is returned exactly.
 *
 * @param {Buffer} output
 * @param {number} expected
 * @returns {Array<string | undefined>}
 */
function parseBatchOutput(output, expected) {
    /** @type {Array<string | undefined>} */
    const answers = [];
    let offset = 0;
    while (answers.length < expected) {
        const lineEnd = output.indexOf(0x0a, offset);
        if (lineEnd < 0) {
            throw new HeldSnapshotReadError('git cat-file returned fewer answers than requested');
        }
        const header = output.subarray(offset, lineEnd).toString('utf8');
        offset = lineEnd + 1;
        if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
            answers.push(undefined);
            continue;
        }
        const parts = header.split(' ');
        const type = parts[1];
        const size = Number(parts[2]);
        if (parts.length !== 3 || !Number.isInteger(size) || size < 0) {
            throw new HeldSnapshotReadError('git cat-file returned a malformed header: ' + header);
        }
        const content = output.subarray(offset, offset + size);
        offset += size + 1;
        answers.push(type === 'blob' ? content.toString('utf8') : undefined);
    }
    return answers;
}

/**
 * Open the snapshot rendered on `remoteBranch`.
 *
 * @param {HeldGitSnapshotCapabilities} capabilities
 * @param {string} workDir - The checkpoint working repository.
 * @param {string} remoteBranch - The remote host branch, e.g. `origin/host-main`.
 * @param {string} renderedReplicaPath - The rendered replica directory inside the
 *   branch tree, relative to the repository root (e.g. `rendered/r`).
 * @param {string} replica - Any replica name, used only to derive the rendered paths.
 * @returns {Promise<HeldGitSnapshot>}
 */
async function openHeldGitSnapshot(capabilities, workDir, remoteBranch, renderedReplicaPath, replica) {
    const { stdout } = await capabilities.git.call(
        '-C', workDir, '-c', 'safe.directory=*',
        'rev-parse', '--verify', '--quiet', remoteBranch + '^{commit}'
    );
    const commit = stdout.trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) {
        throw new HeldSnapshotReadError('cannot resolve ' + remoteBranch + ' to a commit');
    }
    let requested = 0;
    /** @type {Map<string, Map<string, string>>} */
    const listings = new Map();
    /** @type {Map<string, number>} */
    const askedPerDirectory = new Map();
    /** @type {Map<string, string | undefined>} */
    const cache = new Map();
    /**
     * Keep a value read from the pinned commit, which never changes, so the several
     * passes one synchronization makes over the same few records read them once.
     *
     * @param {string} rawKey
     * @param {string | undefined} value - The raw file content, or `undefined` when absent.
     */
    const remember = (rawKey, value) => {
        if (cache.size >= VALUE_CACHE_SIZE) {
            const oldest = cache.keys().next();
            if (!oldest.done) cache.delete(oldest.value);
        }
        cache.set(rawKey, value);
    };

    /**
     * The object id of every file directly in `directory`, read once per snapshot.
     *
     * @param {string} directory - Relative to the repository root.
     * @returns {Promise<Map<string, string>>}
     */
    const listingOf = async (directory) => {
        const known = listings.get(directory);
        if (known !== undefined) return known;
        /** @type {Map<string, string>} */
        const listing = new Map();
        // The pathspec form exits cleanly with no entries for a directory the snapshot
        // does not hold, so any failure here is a real read error and is not swallowed.
        // The listing of a large directory runs to megabytes, so it is read as a stream
        // rather than through a call whose output buffer is bounded.
        const prefix = directory + '/';
        let output;
        try {
            ({ stdout: output } = await capabilities.git.callWithInput(
                '',
                '-C', workDir, '-c', 'safe.directory=*', '--literal-pathspecs',
                'ls-tree', '-z', '--full-tree', commit, '--', prefix
            ));
        } catch (error) {
            throw new HeldSnapshotReadError(
                'cannot list ' + directory + ' of ' + commit + ': ' +
                    (error instanceof Error ? error.message : String(error))
            );
        }
        for (const entry of output.toString('utf8').split('\0')) {
            const tab = entry.indexOf('\t');
            if (tab < 0) continue;
            const [, type, oid] = entry.slice(0, tab).split(' ');
            const entryPath = entry.slice(tab + 1);
            if (type === 'blob' && oid !== undefined && entryPath.startsWith(prefix)) {
                listing.set(entryPath.slice(prefix.length), oid);
            }
        }
        listings.set(directory, listing);
        return listing;
    };

    /**
     * @param {HeldKeyRequest} request
     * @returns {{rawKey: string, directory: string, name: string}}
     */
    const locate = (request) => {
        const rawKey = '!' + replica + '!!' + request.sublevel + '!' + request.key;
        const relativePath = keyToRelativePath(rawKey).slice(replica.length + 1);
        const slash = relativePath.lastIndexOf('/');
        return {
            rawKey,
            directory: renderedReplicaPath + '/' + relativePath.slice(0, slash),
            name: relativePath.slice(slash + 1),
        };
    };

    return {
        commit,
        requestCount: () => requested,
        async readValues(requests) {
            const located = requests.map(locate);
            /** @type {Array<{rawKey: string, directory: string, name: string}>} */
            const misses = [];
            /** @type {Set<string>} */
            const missing = new Set();
            for (const entry of located) {
                if (!cache.has(entry.rawKey) && !missing.has(entry.rawKey)) {
                    missing.add(entry.rawKey);
                    misses.push(entry);
                }
            }
            /** @type {Map<string, string | undefined>} */
            const fresh = new Map();
            for (let start = 0; start < misses.length; start += READ_CHUNK_SIZE) {
                const chunk = misses.slice(start, start + READ_CHUNK_SIZE);
                requested += chunk.length;
                for (const entry of chunk) {
                    askedPerDirectory.set(entry.directory, (askedPerDirectory.get(entry.directory) ?? 0) + 1);
                }
                /** @type {Array<string>} */
                const objectNames = [];
                for (const entry of chunk) {
                    const listed = listings.has(entry.directory) ||
                        (askedPerDirectory.get(entry.directory) ?? 0) >= LISTING_THRESHOLD;
                    if (listed) {
                        const oid = (await listingOf(entry.directory)).get(entry.name);
                        // An absent key is asked for by a name Git answers as missing.
                        objectNames.push(oid ?? commit + ':' + entry.directory + '/' + entry.name);
                    } else {
                        objectNames.push(commit + ':' + entry.directory + '/' + entry.name);
                    }
                }
                const input = objectNames.map((name) => name + '\n').join('');
                const { stdout: output } = await capabilities.git.callWithInput(
                    input,
                    '-C', workDir, '-c', 'safe.directory=*', 'cat-file', '--batch'
                );
                const answers = parseBatchOutput(output, chunk.length);
                chunk.forEach((entry, index) => {
                    const content = answers[index];
                    fresh.set(entry.rawKey, content);
                    remember(entry.rawKey, content);
                });
            }
            /** @type {Array<unknown>} */
            const values = located.map((entry) => {
                // Each answer is parsed afresh, so no two callers share a mutable value.
                const content = fresh.has(entry.rawKey) ? fresh.get(entry.rawKey) : cache.get(entry.rawKey);
                return content === undefined ? undefined : parseRawValue(entry.rawKey, content);
            });
            return values;
        },
    };
}

module.exports = {
    HeldSnapshotReadError,
    isHeldSnapshotReadError,
    openHeldGitSnapshot,
    parseBatchOutput,
};
