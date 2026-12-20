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
 *   instance (`RootDatabase` installs it when it opens the database). No write this
 *   build makes can reach a replica without its key being recorded, whichever sublevel
 *   or batch API issued it;
 * - each checkpoint that renders draws a fresh random token and records it on both
 *   sides of the render (`recordRenderBase`). The database's `_render_state` sublevel
 *   holds the token, the replica the work tree renders and the rendered text of that
 *   replica's committed Journal state. The checkpoint repository's own Git directory
 *   holds the token and the commit the render produced. The database therefore stores
 *   no commit id or other transport locator (`$id-4373538486707762`): it stores an
 *   opaque token that only the checkpoint repository can resolve;
 * - a checkpoint renders only the recorded keys (`renderChangedKeys`) when both tokens
 *   agree, the work tree is at the recorded commit, the replica is still the active one,
 *   and the Journal state is either unchanged or itself recorded as changed. Otherwise
 *   it falls back to the full reconciliation, which is always correct.
 *
 * The Journal-state condition catches writes made without the hook, such as those of an
 * older build the installation was rolled back to: every publication rewrites the
 * Journal state, so an older build's publication changes it to a state the hook did not
 * record. The hook records which state it wrote, not only that it wrote one, so this
 * holds also when this build published before the older build ran. It is
 * checked when the database opens (`dropRenderBaseAfterUnrecordedWrites`), before this
 * build writes and records the state key itself, and again at the checkpoint. A
 * write which changes no Journal state and bypasses the hook is not detected; this build
 * makes none (a range `clear`, the one write that bypasses the hook, drops the database's
 * half of the base, so the next checkpoint is a full one).
 *
 * A checkpoint assumes no write reaches the active replica while it renders, which the
 * database lock that serializes checkpoints with publications provides. It also checks
 * this for the Journal state: when the state differs after the commit from what it was
 * before the render, no base is recorded, and the next checkpoint renders in full.
 *
 * Neither sublevel is rendered: a checkpoint renders one replica namespace only.
 */

const crypto = require('crypto');
const path = require('path');
const { keyToRelativePath, serializeRawValue } = require('../encoding');

/** @typedef {import('../root_database').RootDatabase} RootDatabase */
/** @typedef {import('./render').RenderCapabilities} RenderCapabilities */
/** @typedef {import('../../../../subprocess/command').Command} Command */
/** @typedef {RenderCapabilities & { git: Command }} IncrementalRenderCapabilities */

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

const BASE_FILE = 'volodyslav-render-base.json';
const JOURNAL_STATE_INNER_KEY = '!journal!state';
const RECORDED = '1';
const ABSENT_STATE_MARK = 'state:absent';

/**
 * The mark of a stored Journal state text, by its digest.
 *
 * @param {string} text - The stored text.
 * @returns {string}
 */
function journalStateMark(text) {
    return 'state:' + crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * What the change log records for one write of a replica key.
 *
 * Every key is recorded as written. A replica's Journal state key also records which
 * state was written, so that a later write of that key made without the hook, which an
 * older build makes, is told apart from this build's own: the Journal state then differs
 * from the one recorded (`journalStateAccounted`). A mark that cannot be computed is
 * the bare one, which never matches a state, so the next checkpoint renders in full.
 *
 * @param {string} rawKey
 * @param {{type: string, value?: unknown, valueEncoding?: {encode: (value: unknown) => unknown}}} operation
 * @returns {string}
 */
function renderDirtyMark(rawKey, operation) {
    if (!REPLICA_PREFIXES.some((replicaPrefix) => rawKey === replicaPrefix + JOURNAL_STATE_INNER_KEY)) {
        return RECORDED;
    }
    if (operation.type === 'del') {
        return ABSENT_STATE_MARK;
    }
    try {
        const encoded = operation.valueEncoding === undefined
            ? operation.value
            : operation.valueEncoding.encode(operation.value);
        if (typeof encoded === 'string') return journalStateMark(encoded);
        if (encoded instanceof Uint8Array) return journalStateMark(Buffer.from(encoded).toString('utf8'));
    } catch {
        return RECORDED;
    }
    return RECORDED;
}

/**
 * Whether the Journal state of `replica` is the one the base rendered, or the one this
 * build's hook last recorded writing. Otherwise a write that bypassed the hook changed it
 * since the base was recorded, so other writes may have gone unrecorded as well.
 *
 * @param {RootDatabase} rootDatabase
 * @param {string} replica
 * @param {string | null} renderedState - The base's `journalState`.
 * @returns {Promise<boolean>}
 */
async function journalStateAccounted(rootDatabase, replica, renderedState) {
    if (await journalStateText(rootDatabase, replica) === renderedState) {
        return true;
    }
    const mark = await rootDatabase._renderDirtyMark('!' + replica + '!' + JOURNAL_STATE_INNER_KEY);
    if (mark === undefined) {
        return false;
    }
    const stored = await rootDatabase._rawTextInSublevel(replica, JOURNAL_STATE_INNER_KEY);
    return mark === (stored === undefined ? ABSENT_STATE_MARK : journalStateMark(stored));
}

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
 * @property {boolean} incremental - Whether only recorded keys were rendered.
 * @property {string[]} processed - The dirty keys this render accounted for, which
 *   `recordRenderBase` clears once the render is committed.
 * @property {number} rendered - The number of files examined.
 */

/**
 * Render only the recorded keys of `replica`, when the work tree is still the one the
 * last recorded render produced; otherwise report that a full render is needed.
 *
 * @param {IncrementalRenderCapabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @param {string} workDir - The checkpoint work tree.
 * @param {string} outputDir - The rendered replica directory in the work tree.
 * @param {string} replica - The active replica.
 * @returns {Promise<ChangedRender | undefined>} `undefined` when a full render is needed.
 */
async function renderChangedKeys(capabilities, rootDatabase, workDir, outputDir, replica) {
    const base = await readRenderBase(rootDatabase);
    if (base === undefined || base.replica !== replica) {
        return undefined;
    }
    const repositoryBase = await readRepositoryBase(capabilities, workDir);
    if (repositoryBase === undefined || repositoryBase.token !== base.token ||
        repositoryBase.commit !== await headCommitOf(capabilities, workDir) ||
        !await capabilities.checker.directoryExists(outputDir)) {
        return undefined;
    }
    if (!await journalStateAccounted(rootDatabase, replica, base.journalState)) {
        return undefined;
    }
    const processed = await rootDatabase._renderDirtyKeys();
    const replicaPrefix = '!' + replica + '!';
    // A key written in either replica since the base was recorded is rendered from the
    // active one. Keys of the other replica matter once the pointer has moved under a
    // carried base (`carriedRenderBase`): the replica now active differs from the one
    // rendered only in keys written to either of them since.
    /** @type {Set<string>} */
    const innerKeys = new Set();
    for (const rawKey of processed) {
        const prefix = REPLICA_PREFIXES.find((candidate) => rawKey.startsWith(candidate));
        if (prefix !== undefined) {
            innerKeys.add(rawKey.slice(prefix.length));
        }
    }
    let rendered = 0;
    for (const innerKey of innerKeys) {
        const rawKey = replicaPrefix + innerKey;
        rendered += 1;
        const relativePath = keyToRelativePath(rawKey).slice(replica.length + 1);
        const absolutePath = path.join(outputDir, ...relativePath.split('/'));
        const value = await rootDatabase._rawGetInSublevel(replica, innerKey);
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
 * Record that the work tree now renders `replica` as it stood when the render began,
 * and drop the dirty keys that render accounted for.
 *
 * @param {IncrementalRenderCapabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @param {string} workDir - The checkpoint work tree, already committed.
 * @param {string} replica
 * @param {ReadonlyArray<string> | 'all'} processed - The dirty keys the render accounted
 *   for, or `'all'` after a full render, which accounts for every key.
 * @param {string | null} journalStateBefore - `journalStateBeforeRender`'s answer.
 * @returns {Promise<void>}
 */
async function recordRenderBase(capabilities, rootDatabase, workDir, replica, processed, journalStateBefore) {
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
    // the next checkpoint a full one, and a dirty key rendered twice is rendered to the
    // same bytes.
    const token = rootDatabase._newRenderToken();
    if (processed === 'all') {
        await rootDatabase._clearRenderDirty();
    } else {
        await rootDatabase._deleteRenderDirtyKeys(processed);
    }
    const file = await capabilities.creator.createFile(basePath);
    await capabilities.writer.writeFile(file, JSON.stringify({ token, commit }));
    await rootDatabase._putRenderBase(JSON.stringify({ token, replica, journalState }));
}

/**
 * The render base to record when the pointer moves from `from` to `to`, or `undefined`
 * when the next checkpoint must render in full.
 *
 * The work tree renders `from` as it stood when the base was recorded. The caller moves
 * the pointer only once `to` holds what `from` holds except in keys written to `to` since
 * the base was recorded: a synchronization brings the inactive replica up to the active
 * one by writing the keys the Journal records between them name, and then stages its own
 * change by writing it (`journal_publish/replica_catch_up.js`). Every key in which `to`
 * now differs from the rendered tree was therefore written to one of the two replicas
 * since, and the change log recorded it; `renderChangedKeys` renders the keys written to
 * either. The base is carried only if it renders `from` and `from` carries no write the
 * hook missed (`journalStateAccounted`); its Journal state stays the rendered one, which
 * `to`'s own recorded state accounts for at the next checkpoint.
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
    if (!await journalStateAccounted(rootDatabase, from, base.journalState)) {
        return undefined;
    }
    return JSON.stringify({ token: base.token, replica: to, journalState: base.journalState });
}

/**
 * Drop the render base when the database was written without the hook since the base
 * was recorded, as an older build the installation was rolled back to writes it.
 *
 * Called when the database opens, before this build writes anything: the Journal state
 * of the rendered replica is then either the rendered one, the one this build's hook last
 * recorded writing, or one a write that bypassed the hook made. Checking at the
 * checkpoint alone is not enough, because the first publication this build makes after
 * reopening records its own state and would hide the older build's unrecorded writes.
 *
 * @param {RootDatabase} rootDatabase
 * @returns {Promise<void>}
 */
async function dropRenderBaseAfterUnrecordedWrites(rootDatabase) {
    const base = await readRenderBase(rootDatabase);
    if (base === undefined) {
        return;
    }
    if (!await journalStateAccounted(rootDatabase, base.replica, base.journalState)) {
        await rootDatabase._deleteRenderBase();
    }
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
    dropRenderBaseAfterUnrecordedWrites,
    renderDirtyMark,
    DIRTY_SUBLEVEL,
    STATE_SUBLEVEL,
    BASE_KEY,
    isReplicaRawKey,
    journalStateBeforeRender,
    readRenderBase,
    recordRenderBase,
    renderChangedKeys,
};
