/**
 * Append a sharded retained replay summary to the caller's ATOMIC batch.
 *
 * An ordinary publication only touches its affected nodes. Explicit
 * rebuilds/recovery/reset replace every shard and delete stale inactive shards.
 * The active shard-set fingerprint is published in the same batch as the
 * Journal records, so a missing, injected or corrupted shard fails closed.
 */
const {
    journalKeyToString, journalTextToString, stringToJournalKey, stringToJournalText,
} = require("../database");
const {
    journalAuthorToString, journalRecordIdToString, journalSequenceToString, makeJournalPublicationError,
} = require("../journal");
const { encodeHeadHeader } = require("../journal_retained");
const { coveringRange, rangesOfJournal, recordKeyText, recordRowAt } = require("./dropped_rows");
const { headerStubOf, journalStubText } = require("./journal_stub");
const {
    NODE_PREFIX, encodeNodeShard, encodeShardMetadata, nodeNamesOf, shardKeyText,
} = require("./retained_shard_codec");
const { ZERO_DIGEST, memberDigest, xorDigest } = require("./retained_shard_integrity");

/** @typedef {import('../database/root_database').JournalDatabase} JournalDatabase */
/** @typedef {import('../journal_retained').RetainedReplayState} RetainedReplayState */
/** @typedef {import('../database/types').DatabaseBatchOperation} DatabaseBatchOperation */
/** @typedef {import('../journal_retained').HeadHeader} HeadHeader */

const META_KEY = stringToJournalKey("retained_state");

/** @param {RetainedReplayState} state @param {string} node */
function hasNodeShard(state, node) {
    return [
        state.heads, state.selected, state.certificates,
        state.proofs.selected, state.proofs.certificates,
        state.proofs.nodeScoped, state.proofs.valueScoped, state.proofs.proofScoped,
        state.proofs.folds,
    ].some(map => map.has(node)) || state.touched.has(node);
}

/**
 * @param {JournalDatabase} db
 * @param {string} keyText
 * @param {string} node
 * @returns {Promise<Error | undefined>}
 */
async function checkShardIdentity(db, keyText, node) {
    const old = await db.get(stringToJournalKey(keyText));
    if (old === undefined) return undefined;
    let parsed;
    try { parsed = JSON.parse(journalTextToString(old)); }
    catch { return makeJournalPublicationError("the persisted node shard is not JSON"); }
    if (parsed?.node !== node) {
        return makeJournalPublicationError("a persisted retained node shard has a hashed-key collision");
    }
    return undefined;
}

/**
 * Keep the rule that every head has its row or a header stub
 * (`docs/specs/skrynia-local-storage-limit.md`, "Every head has a row or a header
 * stub"): when the head a shard is about to name sits in a dropped range with no row at
 * its key, its header stub is written in the same batch as the shard. The header comes
 * from the retained state itself, so nothing is fetched. The range stubs are looked at
 * first, so a head outside every dropped range costs one seek among the range stubs and
 * no read of its record row.
 * @param {JournalDatabase} journalDatabase
 * @param {Array<DatabaseBatchOperation>} operations
 * @param {HeadHeader} header
 * @returns {Promise<Error | undefined>}
 */
async function keepHeadHeader(journalDatabase, operations, header) {
    const author = journalAuthorToString(header.id.author);
    const sequence = BigInt(journalSequenceToString(header.id.sequence));
    const ranges = rangesOfJournal(journalDatabase);
    if (await coveringRange(ranges, author, sequence) === undefined) return undefined;
    const row = await recordRowAt(ranges, author, sequence);
    if (row.status === "stub" && row.stub.sha256 !== header.recordHash) {
        return makeJournalPublicationError("a dropped head's header stub disagrees with the retained head " +
            journalRecordIdToString(header.id));
    }
    if (row.status === "dropped") {
        const stub = headerStubOf(header.recordHash, encodeHeadHeader(header).record);
        operations.push(journalDatabase.putOp(
            stringToJournalKey(recordKeyText(author, sequence)), stringToJournalText(journalStubText(stub))
        ));
    }
    return undefined;
}

/**
 * @param {JournalDatabase} journalDatabase
 * @param {Array<DatabaseBatchOperation>} operations
 * @param {RetainedReplayState} state
 * @returns {Promise<Error | undefined>}
 */
async function appendShardedStateOps(journalDatabase, operations, state) {
    const delta = state.persistAffected !== undefined &&
        state.shardDigests !== undefined && state.shardAccumulator !== undefined;
    const targets = delta && state.persistAffected !== undefined
        ? state.persistAffected : nodeNamesOf(state);
    const names = [...targets].sort();
    const digests = delta && state.shardDigests !== undefined
        ? state.shardDigests : new Map();
    let accumulator = delta && state.shardAccumulator !== undefined
        ? state.shardAccumulator : ZERO_DIGEST;
    /** @type {Set<string>} */
    const retained = new Set();
    for (const node of names) {
        const keyText = shardKeyText(node);
        retained.add(keyText);
        const collision = await checkShardIdentity(journalDatabase, keyText, node);
        if (collision !== undefined) return collision;
        const previous = digests.get(node);
        if (previous !== undefined) accumulator = xorDigest(accumulator, previous);
        if (!hasNodeShard(state, node)) {
            operations.push(journalDatabase.delOp(stringToJournalKey(keyText)));
            digests.delete(node);
            continue;
        }
        const head = state.heads.get(node);
        if (head !== undefined) {
            const kept = await keepHeadHeader(journalDatabase, operations, head.winner);
            if (kept !== undefined) return kept;
        }
        const value = encodeNodeShard(state, node);
        const digest = memberDigest(keyText, value);
        accumulator = xorDigest(accumulator, digest);
        digests.set(node, digest);
        operations.push(journalDatabase.putOp(
            stringToJournalKey(keyText), stringToJournalText(value)
        ));
    }
    if (!delta) {
        for await (const oldKey of journalDatabase.keys({
            gte: stringToJournalKey(NODE_PREFIX),
            lt: stringToJournalKey("retained_state|node}"),
        })) {
            const physical = journalKeyToString(oldKey);
            if (physical.startsWith(NODE_PREFIX) && !retained.has(physical)) {
                operations.push(journalDatabase.delOp(oldKey));
            }
        }
    }
    const metadata = JSON.parse(encodeShardMetadata(state));
    metadata.nodeCount = digests.size;
    metadata.nodeDigest = accumulator;
    operations.push(journalDatabase.putOp(
        META_KEY, stringToJournalText(JSON.stringify(metadata))
    ));
    state.shardDigests = digests;
    state.shardAccumulator = accumulator;
    state.persistAffected = undefined;
    return undefined;
}

module.exports = { META_KEY, appendShardedStateOps };
