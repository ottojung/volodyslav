/**
 * Reconstruct the retained replay state only from the indexed node-shard range.
 * Retained Journal record history is never enumerated to obtain the summary.
 *
 * Each node's head is kept as a header (`journal_retained/head_header.js`): the
 * head record is read once, hash-checked against the shard and decoded, and only
 * its fields without the payload stay in memory.
 */
const { createHash } = require("node:crypto");
const {
    isDeleteEvent, isValueEvent, journalAuthorToString, journalRecordIdToString,
    journalSequenceToString, makeJournalSourceReadError,
    nodeKeyToCanonicalString, parseJournalRecordId, tryDecodeJournalRecord,
} = require("../journal");
const {
    journalKeyToString, journalTextToString, stringToJournalKey, stringToJournalText,
} = require("../database");
const {
    decodeHeadHeader, deserializeRetainedReplayState, encodeHeadHeader, headHeaderWithHash, makeRetainedHead,
} = require("../journal_retained");
const { fetchRangeRows, rangesOfJournal, recordKeyText, recordRowAt } = require("./dropped_rows");
const { currentJournalBugReport, currentJournalItemFetcher } = require("./journal_item_fetcher");
const { headerStubOf, journalStubText } = require("./journal_stub");
const {
    NODE_PREFIX, emptyStateFromMetadata, shardKeyText,
} = require("./retained_shard_codec");
const { ZERO_DIGEST, memberDigest, xorDigest } = require("./retained_shard_integrity");

/** @typedef {import('../database/root_database').JournalDatabase} JournalDatabase */
/** @typedef {import('../journal_retained').CurrentInputKeysOfNode} CurrentInputKeysOfNode */
/** @typedef {import('../journal/types').JournalAuthor} JournalAuthor */
/** @typedef {import('../journal_retained').HeadHeader} HeadHeader */
/** @typedef {import('../journal_retained').RetainedHead} RetainedHead */

/**
 * The header of one node's head record, as a cold start keeps it.
 *
 * This is the one place a cold start turns a head reference into header fields, so
 * a head row which no longer holds its payload can be read here too. A head in a
 * dropped range keeps a header stub at its key (`journal_stub.js`), whose hash is
 * checked against the shard's and whose header is taken as it is, with no fetch. A
 * head with neither its row nor a header stub, inside a dropped range, breaks the rule
 * every step that admits a head keeps (`retained_shard_writer.js`); it is read from its
 * range when a maintenance pass is running, and is `MissingDataError` otherwise. Read so,
 * it is logged as a bug and its header stub is written back at its key: a maintenance
 * pass holds the exclusive lock, so the write races with no other, and the next cold
 * start reads the header with no fetch (`mendHeadHeader`).
 *
 * @param {JournalDatabase} journalDatabase
 * @param {string} recordIdText
 * @param {string} node
 * @param {string} expectedHash
 * @returns {Promise<HeadHeader | Error>}
 */
async function readHeadHeader(journalDatabase, recordIdText, node, expectedHash) {
    const id = parseJournalRecordId(recordIdText);
    if (id instanceof Error) return id;
    const sequence = BigInt(journalSequenceToString(id.sequence));
    const row = await recordRowAt(rangesOfJournal(journalDatabase), journalAuthorToString(id.author), sequence);
    if (row.status === 'absent') {
        return makeJournalSourceReadError("the retained summary names a missing head record " + recordIdText);
    }
    if (row.status === 'stub') {
        if (row.stub.sha256 !== expectedHash) {
            return makeJournalSourceReadError("a retained head's header stub differs from the committed shard hash");
        }
        const header = decodeHeadHeader({ record: row.stub.header, hash: expectedHash });
        if (header instanceof Error) return header;
        if (nodeKeyToCanonicalString(header.node) !== node || journalRecordIdToString(header.id) !== recordIdText) {
            return makeJournalSourceReadError("a retained head shard disagrees with its header stub");
        }
        return header;
    }
    const text = row.status === 'record'
        ? row.text
        : (await fetchRangeRows(row.range, currentJournalItemFetcher())).get(sequence) ?? '';
    if (createHash("sha256").update(text, "utf8").digest("hex") !== expectedHash) {
        return makeJournalSourceReadError(
            "the retained head record's content differs from the committed shard hash"
        );
    }
    const record = tryDecodeJournalRecord(text);
    if (record instanceof Error) return record;
    if ((!isValueEvent(record) && !isDeleteEvent(record)) ||
        nodeKeyToCanonicalString(record.node) !== node ||
        journalRecordIdToString(record.id) !== recordIdText) {
        return makeJournalSourceReadError("a retained head shard disagrees with its Journal record");
    }
    const header = headHeaderWithHash(record, expectedHash);
    if (row.status !== 'record') await mendHeadHeader(journalDatabase, header, recordIdText, node);
    return header;
}

/**
 * Log a head that had neither its row nor a header stub, which the rule that every
 * head has one says never happens, and write its header stub back at its key. Only a
 * maintenance pass reaches this (only it has a fetcher), and it holds the exclusive lock.
 * @param {JournalDatabase} journalDatabase
 * @param {HeadHeader} header
 * @param {string} recordIdText
 * @param {string} node
 * @returns {Promise<void>}
 */
async function mendHeadHeader(journalDatabase, header, recordIdText, node) {
    currentJournalBugReport()?.(
        "A head had neither its row nor a header stub; it was read from its dropped range and its header stub written back",
        { head: recordIdText, node });
    const key = recordKeyText(journalAuthorToString(header.id.author), BigInt(journalSequenceToString(header.id.sequence)));
    const stub = headerStubOf(header.recordHash, encodeHeadHeader(header).record);
    await journalDatabase.put(stringToJournalKey(key), stringToJournalText(journalStubText(stub)));
}

/**
 * @param {JournalDatabase} journalDatabase
 * @param {unknown} meta
 * @param {{localWriter: JournalAuthor, currentInputKeysOfNode: CurrentInputKeysOfNode, mergeOf: import('../journal').MergeOf}} request
 * @returns {Promise<import('../journal_retained').RetainedReplayState | Error>}
 */
async function readShardState(journalDatabase, meta, request) {
    if (meta === null || typeof meta !== "object" ||
        !Number.isSafeInteger(Reflect.get(meta, "nodeCount")) ||
        Reflect.get(meta, "nodeCount") < 0 ||
        !/^[0-9a-f]{64}$/.test(String(Reflect.get(meta, "nodeDigest")))) {
        return makeJournalSourceReadError("the retained summary has malformed shard-integrity metadata");
    }
    const reconstructed = emptyStateFromMetadata(meta);
    /** @type {Map<string, RetainedHead>} */
    const heads = new Map();
    /** @type {Map<string, string>} */
    const digests = new Map();
    let accumulator = ZERO_DIGEST;
    for await (const key of journalDatabase.keys({
        gte: stringToJournalKey(NODE_PREFIX),
        lt: stringToJournalKey("retained_state|node}"),
    })) {
        const physical = journalKeyToString(key);
        if (!physical.startsWith(NODE_PREFIX)) continue;
        const textValue = await journalDatabase.get(key);
        if (textValue === undefined) {
            return makeJournalSourceReadError("a retained summary shard disappeared during read");
        }
        const text = journalTextToString(textValue);
        let shard;
        try {
            shard = JSON.parse(text);
        } catch {
            return makeJournalSourceReadError("a retained summary shard is not valid JSON");
        }
        if (shard === null || typeof shard !== "object" ||
            typeof shard.node !== "string" || physical !== shardKeyText(shard.node) ||
            digests.has(shard.node)) {
            return makeJournalSourceReadError("a retained summary shard's physical identity is inconsistent");
        }
        const digest = memberDigest(physical, text);
        digests.set(shard.node, digest);
        accumulator = xorDigest(accumulator, digest);
        const failure = await appendShard(journalDatabase, reconstructed, heads, shard);
        if (failure !== undefined) return failure;
    }
    if (digests.size !== Reflect.get(meta, "nodeCount") ||
        accumulator !== Reflect.get(meta, "nodeDigest")) {
        return makeJournalSourceReadError("the persisted retained summary has missing or corrupt node shards");
    }
    // The heads are already headers, so they are not passed through the text form.
    const decoded = deserializeRetainedReplayState(JSON.stringify(reconstructed), request);
    if (decoded instanceof Error) return decoded;
    decoded.heads = heads;
    decoded.shardDigests = digests;
    decoded.shardAccumulator = accumulator;
    return decoded;
}

/**
 * @param {JournalDatabase} journalDatabase
 * @param {ReturnType<typeof emptyStateFromMetadata>} reconstructed
 * @param {Map<string, RetainedHead>} heads
 * @param {object} shard
 * @returns {Promise<Error | undefined>}
 */
async function appendShard(journalDatabase, reconstructed, heads, shard) {
    const node = Reflect.get(shard, "node");
    const id = Reflect.get(shard, "headId");
    const hash = Reflect.get(shard, "headHash");
    if ((id === null && hash !== null) ||
        (id !== null && (typeof id !== "string" ||
            typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)))) {
        return makeJournalSourceReadError("a retained node shard has an invalid head reference or hash");
    }
    if (id !== null) {
        const header = await readHeadHeader(journalDatabase, id, node, hash);
        if (header instanceof Error) return header;
        heads.set(node, makeRetainedHead(header.node, header));
    }
    for (const field of ["selected", "certificates"]) {
        const values = Reflect.get(shard, field);
        if (!Array.isArray(values)) {
            return makeJournalSourceReadError("a retained node shard has invalid " + field);
        }
        if (field === "selected") reconstructed.selected.push(...values);
        else reconstructed.certificates.push(...values);
    }
    const proofs = Reflect.get(shard, "proofs");
    if (!proofs || typeof proofs !== "object") {
        return makeJournalSourceReadError("a retained node shard has no proof state");
    }
    for (const field of [
        "selected", "certificates", "nodeScoped", "valueScoped", "proofScoped", "folds",
    ]) {
        const values = Reflect.get(proofs, field);
        if (!Array.isArray(values)) {
            return makeJournalSourceReadError("a retained node shard has invalid proof " + field);
        }
        if (field === "selected") reconstructed.proofs.selected.push(...values);
        else if (field === "certificates") reconstructed.proofs.certificates.push(...values);
        else if (field === "nodeScoped") reconstructed.proofs.nodeScoped.push(...values);
        else if (field === "valueScoped") reconstructed.proofs.valueScoped.push(...values);
        else if (field === "folds") reconstructed.proofs.folds.push(...values);
        else reconstructed.proofs.proofScoped.push(...values);
    }
    return undefined;
}

module.exports = { readShardState };
