/**
 * Read the committed metadata of a remote host's rendered snapshot straight from its
 * Git branch, without checking the branch out or scanning its tree.
 *
 * Synchronization would otherwise add a worktree for every remote host branch and scan
 * every file of it into the inactive replica before the Journal layer can even decide
 * that the host has nothing new. These four files are constant-size and are all the
 * Journal layer needs to recognize an already-incorporated host
 * (`journal_publish/incorporated_source.js`).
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
     * @returns {Promise<unknown>}
     */
    const readValue = async (sublevel, key) => {
        const rawKey = rawKeyOf(replica, sublevel, key);
        const relativePath = keyToRelativePath(rawKey).slice(replica.length + 1);
        const { stdout } = await capabilities.git.call(
            '-C', workDir, '-c', 'safe.directory=*',
            'show', `${remoteBranch}:${renderedReplicaPath}/${relativePath}`
        );
        return parseRawValue(rawKey, stdout);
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
        return { fingerprint, version, graphScheme, committedState };
    } catch {
        return undefined;
    }
}

module.exports = {
    readHeldSourceSummary,
};
