/**
 * Rendering only the keys that changed since the last checkpoint.
 *
 * A checkpoint renders the active replica into the checkpoint work tree and commits it.
 * `renderToFilesystem` reconciles every key of the replica with every file of the tree,
 * which reads the whole database and the whole tree on every checkpoint, however few
 * keys changed. This module keeps the work proportional to the change:
 *
 * - every write of a replica key also writes the key's name into the `_render_dirty`
 *   sublevel, in the same atomic batch, through a prewrite hook on the root LevelDB
 *   instance (`RootDatabase` installs it when it opens the database). No write can reach a replica without its key
 *   being recorded, whichever sublevel or batch API issued it;
 * - the `_render_state` sublevel remembers which replica the work tree last rendered
 *   and the commit that render produced (`recordRenderBase`);
 * - when the work tree is at exactly that commit and the replica is still the active
 *   one, a checkpoint renders only the recorded keys (`renderChangedKeys`). Otherwise it
 *   falls back to the full reconciliation, which is always correct.
 *
 * Clearing a replica with LevelDB's range `clear` bypasses the hook, so
 * `RootDatabase.clearReplicaStorage` forgets the render base, which makes the next
 * checkpoint a full one.
 *
 * Neither sublevel is rendered: a checkpoint renders one replica namespace only.
 */

const path = require('path');
const { keyToRelativePath, serializeRawValue } = require('../encoding');

/** @typedef {import('../root_database').RootDatabase} RootDatabase */
/** @typedef {import('./render').RenderCapabilities} RenderCapabilities */

const DIRTY_SUBLEVEL = '_render_dirty';
const STATE_SUBLEVEL = '_render_state';
const BASE_KEY = 'base';
const REPLICA_PREFIXES = ['!x!', '!y!'];

/**
 * Whether a raw LevelDB key belongs to a replica namespace, and so to a rendered tree.
 *
 * @param {string} rawKey
 * @returns {boolean}
 */
function isReplicaRawKey(rawKey) {
    return REPLICA_PREFIXES.some((replicaPrefix) => rawKey.startsWith(replicaPrefix));
}

/**
 * The replica and commit the checkpoint work tree last rendered, if known.
 *
 * @param {RootDatabase} rootDatabase
 * @returns {Promise<{replica: string, commit: string} | undefined>}
 */
async function readRenderBase(rootDatabase) {
    const text = await rootDatabase._renderBase();
    if (text === undefined) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(text);
        if (typeof parsed?.replica === 'string' && typeof parsed?.commit === 'string') {
            return { replica: parsed.replica, commit: parsed.commit };
        }
    } catch {
        return undefined;
    }
    return undefined;
}

/**
 * @typedef {object} ChangedRender
 * @property {boolean} incremental - Whether only recorded keys were rendered.
 * @property {string[]} processed - The dirty keys this render accounted for, which
 *   `recordRenderBase` clears once the render is committed.
 * @property {number} rendered - The number of files examined.
 */

/**
 * Render only the recorded keys of `replica`, when the work tree is at the last
 * rendered commit; otherwise report that a full render is needed.
 *
 * @param {RenderCapabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @param {string} outputDir - The rendered replica directory in the work tree.
 * @param {string} replica - The active replica.
 * @param {string | undefined} headCommit - The work tree's current commit.
 * @returns {Promise<ChangedRender | undefined>} `undefined` when a full render is needed.
 */
async function renderChangedKeys(capabilities, rootDatabase, outputDir, replica, headCommit) {
    const base = await readRenderBase(rootDatabase);
    if (base === undefined || headCommit === undefined ||
        base.replica !== replica || base.commit !== headCommit ||
        !await capabilities.checker.directoryExists(outputDir)) {
        return undefined;
    }
    const processed = await rootDatabase._renderDirtyKeys();
    const replicaPrefix = '!' + replica + '!';
    let rendered = 0;
    for (const rawKey of processed) {
        if (!rawKey.startsWith(replicaPrefix)) {
            continue;
        }
        rendered += 1;
        const relativePath = keyToRelativePath(rawKey).slice(replica.length + 1);
        const absolutePath = path.join(outputDir, ...relativePath.split('/'));
        const value = await rootDatabase._rawGetInSublevel(replica, rawKey.slice(replicaPrefix.length));
        if (value === undefined) {
            if (await capabilities.checker.fileExists(absolutePath)) {
                await capabilities.deleter.deleteFile(absolutePath);
            }
            continue;
        }
        const content = serializeRawValue(rawKey, value);
        if (await capabilities.checker.fileExists(absolutePath) &&
            await capabilities.reader.readFileAsText(absolutePath) === content) {
            continue;
        }
        const file = await capabilities.creator.createFile(absolutePath);
        await capabilities.writer.writeFile(file, content);
    }
    return { incremental: true, processed, rendered };
}

/**
 * Remember that the work tree now renders `replica` at `commit`, and drop the dirty keys
 * that render accounted for.
 *
 * @param {RootDatabase} rootDatabase
 * @param {string} replica
 * @param {string} commit
 * @param {ReadonlyArray<string>} processed
 * @returns {Promise<void>}
 */
async function recordRenderBase(rootDatabase, replica, commit, processed) {
    // Either order is safe to interrupt: a base that names a commit the work tree is not
    // at makes the next checkpoint a full one, and a dirty key rendered twice is rendered
    // to the same bytes.
    await rootDatabase._deleteRenderDirtyKeys(processed);
    await rootDatabase._putRenderBase(JSON.stringify({ replica, commit }));
}

module.exports = {
    DIRTY_SUBLEVEL,
    STATE_SUBLEVEL,
    BASE_KEY,
    isReplicaRawKey,
    readRenderBase,
    recordRenderBase,
    renderChangedKeys,
};
