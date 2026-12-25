/**
 * Git-backed installation recovery for the existing generators checkpoint transport.
 *
 * No new root capability or persisted transport locator: the existing git,
 * environment, creator and deleter facilities identify and read the same
 * hostname branch which ordinary checkpoint/synchronization already uses: this
 * device's latest checkpoint, whether it was pushed or is still only in the local
 * repository (`database/own_checkpoint.js`).
 *
 * A branch absence is a definite absence only when ls-remote succeeds.
 * The held snapshot is checked out at one commit; a read/clone/parse error
 * is indeterminate and must never be reinterpreted as definite absence.
 */
const path = require('path');
const { getVersion } = require('../../version');
const {
    makeJournalAuthor,
    makeJournalReplica,
    makeReplicaSource,
    projectRetainedJournal,
    tryDecodeJournalRecord,
    journalAuthorToString,
    journalSequenceToString,
    journalSequenceAtFrontier,
    compareJournalSequence,
    compareAuthorityTime,
    isSemanticEvent,
    isWriterStateRecord,
    replicaFrontier,
} = require('./journal');
const { deserializeWriterState, decodeRecordCoordinate } = require('./journal_store');
const { gitCanonicalBootstrapSource } = require('./journal_git_bootstrap');
const { isUnfinishedUpgrade } = require('./journal_unfinished_upgrade');
const { makeContinuationSafeSnapshot, makeInstallationRecoverySource, makePreJournalSnapshot } =
    require('./journal_recovery_source');
const {
    CHECKPOINT_WORKING_PATH,
    DATABASE_SUBPATH,
    makeRenderedSource,
    withOwnLatestCheckpoint,
    deriveCurrentInputKeys,
    nodeKeyStringToString,
    parseGraphScheme,
    stringToNodeKeyString,
} = require('./database');

/**
 * @typedef {object} RecoveryCapabilities
 * @property {import('../../environment').Environment} environment
 * @property {import('../../subprocess/command').Command} git
 * @property {import('../../logger').Logger} logger
 * @property {import('../../filesystem/creator').FileCreator} creator
 * @property {import('../../filesystem/deleter').FileDeleter} deleter
 * @property {import('../../filesystem/reader').FileReader} reader
 * @property {import('../../filesystem/writer').FileWriter} writer
 * @property {import('../../filesystem/checker').FileChecker} checker
 * @property {import('../../filesystem/dirscanner').DirScanner} scanner
 */

/**
 * @param {{reader: import('../../filesystem/reader').FileReader}} capabilities
 * @param {string} filepath
 */
async function readJson(capabilities, filepath) {
    return JSON.parse(await capabilities.reader.readFileAsText(filepath));
}

/**
 * The records a rendered checkpoint retains, in the order of their file names.
 *
 * @param {{reader: import('../../filesystem/reader').FileReader, scanner: import('../../filesystem/dirscanner').DirScanner}} capabilities
 * @param {string} journalDirectory
 * @returns {AsyncGenerator<import('./journal').JournalRecord>}
 */
async function* renderedRecords(capabilities, journalDirectory) {
    const members = await capabilities.scanner.scanDirectory(journalDirectory);
    for (const member of members.sort((a, b) => a.path.localeCompare(b.path))) {
        const name = path.basename(member.path);
        if (!name.startsWith('record|')) {
            continue;
        }
        const fields = /^record\|([a-z]{9,})\|(.+)$/.exec(name);
        const coordinate = fields === null ? undefined : decodeRecordCoordinate(fields[2] ?? '');
        if (fields === null || coordinate === undefined) {
            throw new Error('recovery checkpoint contains an invalid Journal record key');
        }
        const record = tryDecodeJournalRecord(await capabilities.reader.readFileAsText(member.path));
        if (record instanceof Error) {
            throw record;
        }
        // Reject files which claim a different coordinate in their body.
        if (journalAuthorToString(record.id.author) !== fields[1] ||
            journalSequenceToString(record.id.sequence) !== coordinate) {
            throw new Error('recovery checkpoint record key disagrees with its semantic identity');
        }
        yield record;
    }
}

/**
 * Whether a rendered checkpoint is one of a pre-Journal database: it holds no Journal,
 * or only the one an unfinished upgrade left (`journal_unfinished_upgrade.js`).
 *
 * @param {RecoveryCapabilities} capabilities
 * @param {string} replicaPath
 * @returns {Promise<boolean>}
 */
async function isPreJournalCheckpoint(capabilities, replicaPath) {
    const journalDirectory = path.join(replicaPath, 'journal');
    if (await capabilities.checker.directoryExists(journalDirectory) === null) {
        return true;
    }
    const source = gitCanonicalBootstrapSource(capabilities);
    if (source instanceof Error) {
        throw source;
    }
    const unfinished = await isUnfinishedUpgrade({
        storedVersion: await readJson(capabilities, path.join(replicaPath, 'global', 'version')),
        runningVersion: await getVersion(capabilities),
        records: renderedRecords(capabilities, journalDirectory),
        source,
    });
    if (unfinished instanceof Error) {
        throw unfinished;
    }
    return unfinished;
}

/**
 * Read the graph of a pre-Journal checkpoint, leaving out any Journal it holds.
 *
 * @param {RecoveryCapabilities} capabilities
 * @param {string} replicaPath
 * @returns {Promise<import('./journal_recovery_source').PreJournalSnapshot>}
 */
async function preJournalSnapshotFromRenderedReplica(capabilities, replicaPath) {
    // The replica name only spells the keys the files stand for; it is taken off again.
    const rendered = makeRenderedSource(capabilities, replicaPath, 'x');
    const rows = [];
    for await (const rawKey of rendered.listSourceKeys()) {
        const key = rawKey.slice('!x!'.length);
        if (!key.startsWith('!journal!')) {
            rows.push({ key, value: await rendered.readSource(rawKey) });
        }
    }
    const snapshot = makePreJournalSnapshot(rows);
    if (snapshot instanceof Error) {
        throw snapshot;
    }
    return snapshot;
}

/**
 * Read one immutable rendered Git checkpoint without constructing any live
 * receiver, fingerprint, or alternate installation.
 *
 * @param {{reader: import('../../filesystem/reader').FileReader, scanner: import('../../filesystem/dirscanner').DirScanner}} capabilities
 * @param {string} replicaPath
 * @param {import('./journal').MergeOf} mergeOf - The running release's merge rule per node.
 */
async function snapshotFromRenderedReplica(capabilities, replicaPath, mergeOf) {
    const journalDirectory = path.join(replicaPath, 'journal');
    /** @type {Map<string, Array<import('./journal').JournalRecord>>} */
    const byAuthor = new Map();
    for await (const record of renderedRecords(capabilities, journalDirectory)) {
        const author = journalAuthorToString(record.id.author);
        const records = byAuthor.get(author);
        if (records === undefined) {
            byAuthor.set(author, [record]);
        } else {
            records.push(record);
        }
    }
    /** @type {Array<[import('./journal').JournalAuthor, ReadonlyArray<import('./journal').JournalRecord>]>} */
    const streams = [];
    for (const authorText of [...byAuthor.keys()].sort()) {
        const author = makeJournalAuthor(authorText);
        if (author instanceof Error) {
            throw author;
        }
        const records = byAuthor.get(authorText);
        if (records === undefined) {
            throw new Error('recovery checkpoint lost a writer stream');
        }
        streams.push([author, records]);
    }
    const replica = makeJournalReplica(streams);
    if (replica instanceof Error) {
        throw replica;
    }
    const fingerprint = await readJson(capabilities, path.join(replicaPath, 'global', 'fingerprint'));
    const writerState = deserializeWriterState(
        await readJson(capabilities, path.join(journalDirectory, 'state')), fingerprint
    );
    if (writerState instanceof Error) {
        throw writerState;
    }
    // The committed pair is authoritative metadata, not an independently
    // restorable claim. A held checkpoint must agree with the records it holds:
    // otherwise restoration could install a writer head or imported frontier
    // naming events which were never restored.
    // The allocator watermark is duplicated in the current committed pair.
    // Do not restore an inconsistent claimed watermark: that could reallocate a
    // NodeIdentifier which still occurs in the retained snapshot.
    const indexInCheckpoint = await readJson(
        capabilities, path.join(replicaPath, 'global', 'last_node_index')
    );
    if (!Number.isSafeInteger(indexInCheckpoint) || indexInCheckpoint < 0 ||
        indexInCheckpoint !== writerState.allocatorWatermark) {
        throw new Error('recovery checkpoint allocator watermark disagrees with global last_node_index');
    }
    for (const records of replica.values()) {
        for (const record of records) {
            if (isWriterStateRecord(record) &&
                journalAuthorToString(record.id.author) === journalAuthorToString(writerState.localWriter) &&
                record.lastNodeIndex > writerState.allocatorWatermark) {
                throw new Error('recovery checkpoint allocator watermark is below retained writer-state history');
            }
        }
    }
    const observedFrontier = replicaFrontier(replica);
    if (observedFrontier.size !== writerState.committedFrontier.size) {
        throw new Error('recovery checkpoint committed frontier disagrees with retained Journal');
    }
    for (const [writer, sequence] of observedFrontier) {
        if (compareJournalSequence(
            sequence, journalSequenceAtFrontier(writerState.committedFrontier, writer)
        ) !== 0) {
            throw new Error('recovery checkpoint committed frontier disagrees with retained Journal');
        }
    }
    if (compareJournalSequence(
        writerState.writerHead, journalSequenceAtFrontier(observedFrontier, writerState.localWriter)
    ) !== 0) {
        throw new Error('recovery checkpoint local writer head disagrees with retained Journal');
    }
    for (const records of replica.values()) {
        for (const record of records) {
            if (isSemanticEvent(record) &&
                compareAuthorityTime(record.authorityTime, writerState.authorityHighWater) > 0) {
                throw new Error('recovery checkpoint authority high-water is below a retained record');
            }
        }
    }
    const graphSchemeString = await readJson(capabilities, path.join(replicaPath, 'global', 'graph_scheme'));
    const scheme = parseGraphScheme(graphSchemeString);
    const projection = await projectRetainedJournal({
        source: makeReplicaSource(replica),
        localWriter: writerState.localWriter,
        currentInputKeysOfNode: (keyText) => {
            const key = stringToNodeKeyString(keyText);
            if (key instanceof Error) {
                return undefined;
            }
            try {
                return deriveCurrentInputKeys(scheme, key).map(nodeKeyStringToString);
            } catch {
                return undefined;
            }
        },
        mergeOf,
    });
    if (projection instanceof Error) {
        throw projection;
    }
    const snapshot = makeContinuationSafeSnapshot({
        localWriter: writerState.localWriter,
        records: [...replica.values()].flat(),
        projection,
        writerState,
        databaseVersion: await readJson(capabilities, path.join(replicaPath, 'global', 'version')),
        graphSchemeString,
    });
    if (snapshot instanceof Error) {
        throw snapshot;
    }
    return snapshot;
}

/**
 * Construct a source from existing infrastructure, not by adding a capability.
 * @param {RecoveryCapabilities} capabilities
 * @param {import('./journal').MergeOf} mergeOf - The running release's merge rule per node.
 */
function gitInstallationRecoverySource(capabilities, mergeOf) {
    return makeInstallationRecoverySource({
        async queryInstallationRecovery() {
            const localRepository = path.join(
                capabilities.environment.workingDirectory(), CHECKPOINT_WORKING_PATH
            );
            return await withOwnLatestCheckpoint(capabilities, localRepository, async (checkpoint) => {
                if (checkpoint === null) {
                    return null;
                }
                await capabilities.git.call('-c', 'safe.directory=*', '-C', checkpoint, 'reset', '--quiet', '--hard');
                const replicaPath = path.join(checkpoint, DATABASE_SUBPATH, 'r');
                return await isPreJournalCheckpoint(capabilities, replicaPath)
                    ? await preJournalSnapshotFromRenderedReplica(capabilities, replicaPath)
                    : await snapshotFromRenderedReplica(capabilities, replicaPath, mergeOf);
            });
        },
    });
}

module.exports = { gitInstallationRecoverySource, snapshotFromRenderedReplica };
