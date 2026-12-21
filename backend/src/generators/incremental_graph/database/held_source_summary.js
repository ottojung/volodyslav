/**
 * Read the committed metadata of a remote host's rendered snapshot straight from its
 * Git branch, without checking the branch out or scanning its tree.
 *
 * These four files, together with a check that the branch holds the last record of each
 * writer its committed frontier names and no record of its own writer beyond its head,
 * are all the Journal layer needs to recognize an
 * already-incorporated host (`journal_publish/incorporated_source.js`) without a
 * worktree or a scan of the branch's tree. Every read answers from one commit, which
 * the branch is resolved to first, so the reads describe one cut of the host.
 *
 * The file paths are derived from the same key encoding the renderer uses, so the
 * reader stays in step with `renderToFilesystem`. Any failure — a missing file, a
 * pre-Journal snapshot, a Git error, malformed content — yields `undefined`, which
 * makes the caller fall back to the ordinary transfer-and-synchronize path.
 */

const { keyToRelativePath, parseRawValue } = require('./encoding');
const { isJournalText, journalTextToString } = require('./types');
const { GRAPH_SCHEME_KEY } = require('./graph_scheme');

/** @typedef {import('../../../subprocess/command').Command} Command */
/** @typedef {import('../journal_publish/incorporated_source').HeldSourceSummary} HeldSourceSummary */

/**
 * @typedef {object} HeldSourceSummaryCapabilities
 * @property {Command} git
 */

/**
 * The raw key the renderer gives one key of one sublevel of a replica.
 *
 * @param {string} replica
 * @param {string} sublevel
 * @param {string} key
 * @returns {string}
 */
function rawKeyOf(replica, sublevel, key) {
    return '!' + replica + '!!' + sublevel + '!' + key;
}

/**
 * Read the committed metadata of the snapshot rendered on `remoteBranch`.
 *
 * @param {HeldSourceSummaryCapabilities} capabilities
 * @param {string} workDir - The checkpoint working repository.
 * @param {string} remoteBranch - The remote host branch, e.g. `origin/host-main`.
 * @param {string} renderedReplicaPath - The rendered replica directory inside the
 *   branch tree, relative to the repository root (e.g. `rendered/r`).
 * @param {string} replica - Any replica name, used only to derive the rendered paths.
 * @returns {Promise<HeldSourceSummary | undefined>}
 */
async function readHeldSourceSummary(capabilities, workDir, remoteBranch, renderedReplicaPath, replica) {
    /**
     * @param {string} sublevel
     * @param {string} key
     * @returns {string}
     */
    const pathOf = (sublevel, key) =>
        renderedReplicaPath + '/' + keyToRelativePath(rawKeyOf(replica, sublevel, key)).slice(replica.length + 1);
    /** @type {string} */
    let commit;
    try {
        const { stdout } = await capabilities.git.call(
            '-C', workDir, '-c', 'safe.directory=*',
            'rev-parse', '--verify', '--quiet', remoteBranch + '^{commit}'
        );
        commit = stdout.trim();
    } catch {
        return undefined;
    }
    /**
     * @param {string} sublevel
     * @param {string} key
     * @returns {Promise<unknown>}
     */
    const readValue = async (sublevel, key) => {
        const { stdout } = await capabilities.git.call(
            '-C', workDir, '-c', 'safe.directory=*',
            'show', commit + ':' + pathOf(sublevel, key)
        );
        return parseRawValue(rawKeyOf(replica, sublevel, key), stdout);
    };
    /**
     * Whether the commit holds a rendered file for every one of these journal keys.
     *
     * @param {ReadonlyArray<string>} keys
     * @returns {Promise<boolean>}
     */
    const holdsJournalKeys = async (keys) => {
        for (const key of keys) {
            try {
                await capabilities.git.call(
                    '-C', workDir, '-c', 'safe.directory=*',
                    'cat-file', '-e', commit + ':' + pathOf('journal', key)
                );
            } catch {
                return false;
            }
        }
        return true;
    };
    /**
     * Whether the commit definitely holds no rendered file for this journal key. A Git
     * failure answers `false`, because it does not show that the file is absent.
     *
     * @param {string} key
     * @returns {Promise<boolean>}
     */
    const lacksJournalKey = async (key) => {
        try {
            const { stdout } = await capabilities.git.call(
                '-C', workDir, '-c', 'safe.directory=*',
                'ls-tree', '--name-only', commit, '--', pathOf('journal', key)
            );
            return stdout.trim() === '';
        } catch {
            return false;
        }
    };
    try {
        const fingerprint = await readValue('global', 'fingerprint');
        const version = await readValue('global', 'version');
        const graphScheme = await readValue('global', GRAPH_SCHEME_KEY);
        const stateText = await readValue('journal', 'state');
        if (!isJournalText(stateText)) {
            return undefined;
        }
        const committedState = JSON.parse(journalTextToString(stateText));
        return { fingerprint, version, graphScheme, committedState, holdsJournalKeys, lacksJournalKey };
    } catch {
        return undefined;
    }
}

module.exports = {
    readHeldSourceSummary,
};
