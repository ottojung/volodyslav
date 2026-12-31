/**
 * One retained proof-summary node per fixed-width hashed physical key.
 *
 * Writer metadata is a separate small record. Shards contain the full canonical
 * node identity in their VALUE, so even a SHA-256 collision cannot conflate nodes.
 * Heads name their immutable Journal record IDs rather than duplicating payloads.
 */

const { createHash } = require("node:crypto");
const {
    isJournalRecordId,
    journalAuthorToString,
    journalRecordIdToString,
    journalSequenceToString,
    parseJournalRecordId,
} = require("../journal");
const {
    RETAINED_STATE_FORMAT,
    RETAINED_STATE_VERSION,
    ProofSummaryClass,
    encodeCertificates,
    encodeSelected,
    encodeProofs,
} = require("../journal_retained");

/** @typedef {import('../journal_retained/retained').RetainedReplayState} RetainedReplayState */

const NODE_PREFIX = "retained_state|node|";

/** @param {string} node */
function shardKeyText(node) {
    return NODE_PREFIX + createHash("sha256").update(node, "utf8").digest("hex");
}

/**
 * @template V
 * @param {ReadonlyMap<string, V>} mapping
 * @param {string} node
 * @returns {Map<string, V>}
 */
function onlyNode(mapping, node) {
    const value = mapping.get(node);
    return value === undefined ? new Map() : new Map([[node, value]]);
}

/** @param {RetainedReplayState} state */
function nodeNamesOf(state) {
    const names = new Set();
    for (const mapping of [
        state.heads, state.certificates, state.selected, state.proofs.selected,
        state.proofs.certificates, state.proofs.nodeScoped, state.proofs.valueScoped,
        state.proofs.proofScoped, state.proofs.folds,
    ]) {
        for (const name of mapping.keys()) names.add(name);
    }
    for (const name of state.touched) names.add(name);
    return names;
}

/** @param {RetainedReplayState} state @param {string} node */
function encodeNodeShard(state, node) {
    const proofs = state.proofs;
    const selected = state.heads.get(node);
    const summary = new ProofSummaryClass(
        onlyNode(proofs.selected, node), proofs.currentInputKeysOfNode, proofs.mergeOf,
        onlyNode(proofs.certificates, node), onlyNode(proofs.nodeScoped, node),
        onlyNode(proofs.valueScoped, node), onlyNode(proofs.proofScoped, node)
    );
    summary.folds = onlyNode(proofs.folds, node);
    // The header carries the hash of its record's canonical text, so writing a shard
    // reads no head record and no payload.
    const head = selected?.winner;
    return JSON.stringify({
        node,
        headId: head === undefined ? null : journalRecordIdToString(head.id),
        headHash: head === undefined ? null : head.recordHash,
        selected: encodeSelected(onlyNode(state.selected, node)),
        certificates: encodeCertificates(onlyNode(state.certificates, node)),
        proofs: encodeProofs(summary),
    });
}

/** @param {RetainedReplayState} state */
function encodeShardMetadata(state) {
    return JSON.stringify({
        format: RETAINED_STATE_FORMAT,
        version: RETAINED_STATE_VERSION,
        localWriter: journalAuthorToString(state.localWriter),
        lastNodeIndex: state.lastNodeIndex,
        writers: [...state.writers.keys()].sort(),
        admittedLengths: [...state.admittedLengths]
            .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
            .map(([name, sequence]) => [name, journalSequenceToString(sequence)]),
        touched: [...state.touched].sort(),
    });
}

/**
 * The aggregate is transient: only one node shard is loaded at a time.
 * @param {object} metadata
 * @returns {{
 *   heads: Array<[string, string]>,
 *   selected: Array<unknown>,
 *   certificates: Array<unknown>,
 *   proofs: {
 *     selected: Array<unknown>, certificates: Array<unknown>,
 *     nodeScoped: Array<unknown>, valueScoped: Array<unknown>,
 *     proofScoped: Array<unknown>, folds: Array<unknown>
 *   }
 * }}
 */
function emptyStateFromMetadata(metadata) {
    return {
        ...metadata,
        heads: [],
        selected: [],
        certificates: [],
        proofs: {
            selected: [], certificates: [], nodeScoped: [],
            valueScoped: [], proofScoped: [], folds: [],
        },
    };
}

/**
 * The record a stored node shard names as its head, read from the shard's text alone;
 * `undefined` for a shard with no head or one that does not parse.
 * @param {string} text
 * @returns {{ author: string, sequence: bigint } | undefined}
 */
function shardHeadOfText(text) {
    /** @type {unknown} */
    let parsed;
    try { parsed = JSON.parse(text); } catch { return undefined; }
    const headId = parsed !== null && typeof parsed === "object" ? Reflect.get(parsed, "headId") : undefined;
    if (typeof headId !== "string") return undefined;
    const id = parseJournalRecordId(headId);
    if (!isJournalRecordId(id)) return undefined;
    return { author: journalAuthorToString(id.author), sequence: BigInt(journalSequenceToString(id.sequence)) };
}

module.exports = {
    NODE_PREFIX, encodeNodeShard, encodeShardMetadata,
    emptyStateFromMetadata, nodeNamesOf, shardHeadOfText, shardKeyText,
};
