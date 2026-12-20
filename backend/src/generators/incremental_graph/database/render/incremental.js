/**
 * Rendering only the keys that changed since the last checkpoint.
 *
 * A checkpoint renders the active replica into the checkpoint work tree and commits it.
 * `renderToFilesystem` reconciles every key of the replica with every file of the tree,
 * which reads the whole database and the whole tree on every checkpoint, however few
 * keys changed. This module keeps the work proportional to the change, and keeps no list
 * of changed keys: the Journal is that list.
 *
 * - each checkpoint that renders draws a fresh random token and records it on both
 *   sides of the render (`recordRenderBase`). The database's `_render_state` sublevel
 *   holds the token, the replica the work tree renders and the rendered text of that
 *   replica's committed Journal state. The checkpoint repository's own Git directory
 *   holds the token and the commit the render produced. The database therefore stores
 *   no commit id or other transport locator (`$id-4373538486707762`): it stores an
 *   opaque token that only the checkpoint repository can resolve;
 * - a checkpoint renders only the keys the Journal records since the rendered state
 *   reach (`renderChangedKeys`, with `journal_publish/render_changes.js`) when both
 *   tokens agree, the work tree is at the recorded commit and the replica is still the
 *   one rendered. The earlier side of that comparison is read from the tree itself: the
 *   rendered metadata, and the rendered record at each writer's rendered frontier, must
 *   be the active replica's. Otherwise it falls back to the full reconciliation, which is
 *   always correct.
 *
 * A write that changes a replica without a Journal record would go unrendered, so every
 * such write is one the tree's own check or the base's lifetime catches: a replica pointer
 * move drops the base unless it carries it, a range clear that may reach the rendered
 * replica drops it, the version, graph scheme and fingerprint are compared with the
 * tree's, and the single keys a transaction rewrites without a record (identifier map,
 * allocator index) are rendered every time.
 *
 * A checkpoint assumes no write reaches the active replica while it renders, which the
 * database lock that serializes checkpoints with publications provides. It also checks
 * this for the Journal state: when the state differs after the commit from what it was
 * before the render, no base is recorded, and the next checkpoint renders in full.
 *
 * The `_render_state` sublevel is not rendered: a checkpoint renders one replica
 * namespace only.
 */

const path = require('path');
const { keyToRelativePath, parseRawValue, serializeRawValue } = require('../encoding');

/** @typedef {import('../root_database').RootDatabase} RootDatabase */
/** @typedef {import('./render').RenderCapabilities} RenderCapabilities */
/** @typedef {import('../../../../subprocess/command').Command} Command */
/** @typedef {RenderCapabilities & { git: Command }} IncrementalRenderCapabilities */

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

const BASE_FILE = 'volodyslav-render-base.json';
const JOURNAL_STATE_INNER_KEY = '!journal!state';

/**
 * @typedef {object} DatabaseRenderBase
 * @property {string} token - Drawn afresh by each recorded render.
 * @property {string} replica - The replica the work tree renders.
 * @property {string | null} journalState - The rendered text of that replica's Journal
 *   state, or `null` when it has none.
 */

/**
 * @typedef {object} RepositoryRenderBase
 * @property {string} token
 * @property {string} commit - The commit the recorded render produced.
 */

/**
 * The half of the render base the database holds, if it is readable.
 *
 * @param {RootDatabase} rootDatabase
 * @returns {Promise<DatabaseRenderBase | undefined>}
 */
async function readRenderBase(rootDatabase) {
    const text = await rootDatabase._renderBase();
    if (text === undefined) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(text);
        if (typeof parsed?.token === 'string' && typeof parsed?.replica === 'string' &&
            (typeof parsed?.journalState === 'string' || parsed?.journalState === null)) {
            return { token: parsed.token, replica: parsed.replica, journalState: parsed.journalState };
        }
    } catch {
        return undefined;
    }
    return undefined;
}

/**
 * The path of the checkpoint repository's half of the render base, inside its Git
 * directory so that it is never part of a commit.
 *
 * @param {IncrementalRenderCapabilities} capabilities
 * @param {string} workDir
 * @returns {Promise<string | undefined>}
 */
async function repositoryBasePath(capabilities, workDir) {
    try {
        const { stdout } = await capabilities.git.call(
            '-C', workDir, '-c', 'safe.directory=*', 'rev-parse', '--absolute-git-dir'
        );
        const gitDir = stdout.trim();
        return gitDir === '' ? undefined : path.join(gitDir, BASE_FILE);
    } catch {
        return undefined;
    }
}

/**
 * The half of the render base the checkpoint repository holds, if it is readable.
 *
 * @param {IncrementalRenderCapabilities} capabilities
 * @param {string} workDir
 * @returns {Promise<RepositoryRenderBase | undefined>}
 */
async function readRepositoryBase(capabilities, workDir) {
    const basePath = await repositoryBasePath(capabilities, workDir);
    if (basePath === undefined || !await capabilities.checker.fileExists(basePath)) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(await capabilities.reader.readFileAsText(basePath));
        if (typeof parsed?.token === 'string' && typeof parsed?.commit === 'string') {
            return { token: parsed.token, commit: parsed.commit };
        }
    } catch {
        return undefined;
    }
    return undefined;
}

/**
 * The work tree's current commit, if it has one.
 *
 * @param {IncrementalRenderCapabilities} capabilities
 * @param {string} workDir
 * @returns {Promise<string | undefined>}
 */
async function headCommitOf(capabilities, workDir) {
    try {
        const { stdout } = await capabilities.git.call(
            '-C', workDir, '-c', 'safe.directory=*', 'rev-parse', '--verify', '--quiet', 'HEAD'
        );
        const commit = stdout.trim();
        return commit === '' ? undefined : commit;
    } catch {
        return undefined;
    }
}

/**
 * The rendered text of a replica's committed Journal state, or `null` when it has none.
 *
 * @param {RootDatabase} rootDatabase
 * @param {string} replica
 * @returns {Promise<string | null>}
 */
async function journalStateText(rootDatabase, replica) {
    const value = await rootDatabase._rawGetInSublevel(replica, JOURNAL_STATE_INNER_KEY);
    if (value === undefined) {
        return null;
    }
    return serializeRawValue('!' + replica + '!' + JOURNAL_STATE_INNER_KEY, value);
}

/**
 * @typedef {object} ChangedRender
 * @property {boolean} incremental - Whether only the changed keys were rendered.
 * @property {number} rendered - The number of files examined.
 * @property {number} records - Journal records read since the rendered state.
 * @property {number} nodes - Nodes whose rows were rendered.
 */

/** @typedef {(request: import('../../journal_publish/render_changes').RenderChangesRequest) => Promise<import('../../journal_publish/render_changes').RenderChanges | undefined>} KeysChangedSinceRender */

/**
 * Render only the keys the Journal records since the last recorded render reach, when
 * the work tree is still the one that render produced; otherwise report that a full
 * render is needed.
 *
 * @param {IncrementalRenderCapabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @param {string} workDir - The checkpoint work tree.
 * @param {string} outputDir - The rendered replica directory in the work tree.
 * @param {string} replica - The active replica.
 * @param {KeysChangedSinceRender} keysChangedSinceRender -
 *   `journal_publish/render_changes.js`, passed in by the checkpoint so that this module
 *   needs no load-time edge to the Journal publication front.
 * @returns {Promise<ChangedRender | undefined>} `undefined` when a full render is needed.
 */
async function renderChangedKeys(capabilities, rootDatabase, workDir, outputDir, replica, keysChangedSinceRender) {
    const base = await readRenderBase(rootDatabase);
    if (base === undefined || base.replica !== replica || base.journalState === null) {
        return undefined;
    }
    const repositoryBase = await readRepositoryBase(capabilities, workDir);
    if (repositoryBase === undefined || repositoryBase.token !== base.token ||
        repositoryBase.commit !== await headCommitOf(capabilities, workDir) ||
        !await capabilities.checker.directoryExists(outputDir)) {
        return undefined;
    }
    const replicaPrefix = '!' + replica + '!';
    /** @param {string} innerKey */
    const fileOf = (innerKey) => {
        const relativePath = keyToRelativePath(replicaPrefix + innerKey).slice(replica.length + 1);
        return path.join(outputDir, ...relativePath.split('/'));
    };
    /** @param {string} innerKey */
    const currentText = async (innerKey) => {
        const value = await rootDatabase._rawGetInSublevel(replica, innerKey);
        return value === undefined ? undefined : serializeRawValue(replicaPrefix + innerKey, value);
    };
    const changes = await keysChangedSinceRender({
        database: rootDatabase,
        // `renderChangedKeys` is called with the active replica's name.
        replica: rootDatabase.currentReplicaName(),
        renderedState: base.journalState,
        renderedText: async (innerKey) => {
            const absolutePath = fileOf(innerKey);
            if (!await capabilities.checker.fileExists(absolutePath)) {
                return undefined;
            }
            return await capabilities.reader.readFileAsText(absolutePath);
        },
        currentText,
        parseRendered: (text, innerKey) => parseRawValue(replicaPrefix + innerKey, text),
    });
    if (changes === undefined) {
        return undefined;
    }
    let rendered = 0;
    for (const innerKey of changes.keys) {
        rendered += 1;
        const absolutePath = fileOf(innerKey);
        const content = await currentText(innerKey);
        if (content === undefined) {
            if (await capabilities.checker.fileExists(absolutePath)) {
                await capabilities.deleter.deleteFile(absolutePath);
            }
            continue;
        }
        if (await capabilities.checker.fileExists(absolutePath) &&
            await capabilities.reader.readFileAsText(absolutePath) === content) {
            continue;
        }
        const file = await capabilities.creator.createFile(absolutePath);
        await capabilities.writer.writeFile(file, content);
    }
    return { incremental: true, rendered, records: changes.records, nodes: changes.nodes };
}

/**
 * Record that the work tree now renders `replica` as it stood when the render began.
 *
 * @param {IncrementalRenderCapabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @param {string} workDir - The checkpoint work tree, already committed.
 * @param {string} replica
 * @param {string | null} journalStateBefore - `journalStateBeforeRender`'s answer.
 * @returns {Promise<void>}
 */
async function recordRenderBase(capabilities, rootDatabase, workDir, replica, journalStateBefore) {
    const journalState = await journalStateText(rootDatabase, replica);
    const commit = await headCommitOf(capabilities, workDir);
    const basePath = await repositoryBasePath(capabilities, workDir);
    if (journalState !== journalStateBefore || commit === undefined || basePath === undefined) {
        // A write reached the replica during the render, or the repository cannot hold
        // its half: leave no base, so the next checkpoint renders in full.
        await rootDatabase._deleteRenderBase();
        return;
    }
    // Every order of these steps is safe to interrupt: halves whose tokens differ make
    // the next checkpoint a full one.
    const token = rootDatabase._newRenderToken();
    const file = await capabilities.creator.createFile(basePath);
    await capabilities.writer.writeFile(file, JSON.stringify({ token, commit }));
    await rootDatabase._putRenderBase(JSON.stringify({ token, replica, journalState }));
}

/**
 * The render base to record when the pointer moves from `from` to `to`, or `undefined`
 * when the next checkpoint must render in full.
 *
 * The work tree renders `from` as it stood when the base was recorded. The caller moves
 * the pointer only once `to` is the projection of a Journal that extends the one `from`
 * held: a synchronization brings the inactive replica up to the active one by the Journal
 * records between them, and then stages its own change into it
 * (`journal_publish/replica_catch_up.js`). So `to` differs from the rendered tree only in
 * the keys the records since the rendered state reach, which is what the next checkpoint
 * renders. The base's Journal state stays the rendered one.
 *
 * @param {RootDatabase} rootDatabase
 * @param {string} from
 * @param {string} to
 * @returns {Promise<string | undefined>}
 */
async function carriedRenderBase(rootDatabase, from, to) {
    const base = await readRenderBase(rootDatabase);
    if (base === undefined || base.replica !== from) {
        return undefined;
    }
    return JSON.stringify({ token: base.token, replica: to, journalState: base.journalState });
}

/**
 * The rendered Journal state of `replica` before a checkpoint renders it, for
 * `recordRenderBase` to check that no write reached the replica during the render.
 *
 * @param {RootDatabase} rootDatabase
 * @param {string} replica
 * @returns {Promise<string | null>}
 */
async function journalStateBeforeRender(rootDatabase, replica) {
    return await journalStateText(rootDatabase, replica);
}

module.exports = {
    carriedRenderBase,
    STATE_SUBLEVEL,
    BASE_KEY,
    isReplicaRawKey,
    journalStateBeforeRender,
    readRenderBase,
    recordRenderBase,
    renderChangedKeys,
};
