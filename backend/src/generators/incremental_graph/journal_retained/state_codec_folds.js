/**
 * The persisted form of the merge folds of the retained proof summary
 * (`../journal/merge_fold.js`).
 *
 * One fold is persisted as its floor (the authority of the greatest delete, or
 * `null`), its coverage and its admitted merge records above the floor, each as
 * the coordinate and authority time which rank it, its reason, its change and its
 * `modifiedAt`. The rule's state is not persisted: reading a fold back gives every
 * record as pending, so the state is rebuilt in one batch when it is next read,
 * and the fold is the one admitting the same merge records would build.
 */
const {
    journalAuthorToString,
    journalSequenceToString,
    makeAuthorityTime,
    makeJournalAuthor,
    makeJournalRecordId,
    makeJournalSequence,
} = require("../journal");
const { admitMerge, isPlainJson, makeMergeFold } = require("../journal");
const { compareText, malformed } = require("./state_codec_records");

/** @typedef {import('../journal/merge_fold').MergeFold} MergeFold */
/** @typedef {import('../journal/merge_fold').MergeAuthority} MergeAuthority */
/** @typedef {import('../journal/merge_fold').AdmittedMerge} AdmittedMerge */
/** @typedef {import('../journal/errors').AnyJournalError} JournalError */

/**
 * @param {MergeAuthority} winner
 * @returns {[string, string, number, string]}
 */
function encodeAuthority(winner) {
    return [
        journalAuthorToString(winner.id.author),
        journalSequenceToString(winner.id.sequence),
        winner.authorityTime.physical,
        journalSequenceToString(winner.authorityTime.logical),
    ];
}

/**
 * @param {unknown} value
 * @returns {MergeAuthority | JournalError}
 */
function decodeAuthority(value) {
    if (!Array.isArray(value) || value.length !== 4 || typeof value[0] !== "string" ||
        typeof value[1] !== "string" || typeof value[2] !== "number" || typeof value[3] !== "string") {
        return malformed("a merge fold authority");
    }
    const author = makeJournalAuthor(value[0]);
    if (author instanceof Error) {
        return author;
    }
    const sequence = makeJournalSequence(value[1]);
    if (sequence instanceof Error) {
        return sequence;
    }
    const id = makeJournalRecordId(author, sequence);
    if (id instanceof Error) {
        return id;
    }
    const authorityTime = makeAuthorityTime(value[2], value[3]);
    if (authorityTime instanceof Error) {
        return authorityTime;
    }
    return { id, authorityTime };
}

/**
 * @param {Map<string, AdmittedMerge>} merges
 * @returns {Array<[[string, string, number, string], string, unknown, string]>}
 */
function encodeMerges(merges) {
    return [...merges.entries()]
        .sort(([left], [right]) => compareText(left, right))
        .map(([, merge]) => [encodeAuthority(merge.winner), merge.reason, merge.change, merge.modifiedAt]);
}

/**
 * Read the admitted merge records of one fold into it.
 * @param {unknown[]} merges
 * @param {MergeFold} fold
 * @returns {JournalError | undefined}
 */
function decodeMerges(merges, fold) {
    for (const entry of merges) {
        if (!Array.isArray(entry) || entry.length !== 4 || typeof entry[1] !== "string" ||
            typeof entry[3] !== "string" || !isPlainJson(entry[2])) {
            return malformed("a merge fold record");
        }
        const winner = decodeAuthority(entry[0]);
        if (winner instanceof Error) {
            return winner;
        }
        admitMerge(fold, { winner, reason: entry[1], change: entry[2], modifiedAt: entry[3] });
    }
    return undefined;
}

/**
 * @param {Map<string, MergeFold>} folds
 * @returns {Array<[string, object]>}
 */
function encodeFolds(folds) {
    /** @type {Array<[string, object]>} */
    const encoded = [];
    for (const [nodeKeyString, fold] of [...folds.entries()].sort(([left], [right]) => compareText(left, right))) {
        encoded.push([nodeKeyString, {
            floor: fold.floor === undefined ? null : encodeAuthority(fold.floor),
            coverage: [...fold.coverage.entries()]
                .sort(([left], [right]) => compareText(left, right))
                .map(([name, sequence]) => [name, journalSequenceToString(sequence)]),
            merges: encodeMerges(fold.merges),
        }]);
    }
    return encoded;
}

/**
 * @param {unknown} body
 * @returns {MergeFold | JournalError}
 */
function decodeFold(body) {
    if (typeof body !== "object" || body === null) {
        return malformed("a merge fold");
    }
    const merges = Reflect.get(body, "merges");
    const coverage = Reflect.get(body, "coverage");
    const floor = Reflect.get(body, "floor");
    if (!Array.isArray(merges) || !Array.isArray(coverage) || floor === undefined) {
        return malformed("a merge fold's merge records, floor or coverage");
    }
    const fold = makeMergeFold();
    if (floor !== null) {
        const decodedFloor = decodeAuthority(floor);
        if (decodedFloor instanceof Error) {
            return decodedFloor;
        }
        fold.floor = decodedFloor;
    }
    const mergesFailure = decodeMerges(merges, fold);
    if (mergesFailure !== undefined) {
        return mergesFailure;
    }
    for (const entry of coverage) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
            return malformed("a merge fold coverage entry");
        }
        const sequence = makeJournalSequence(entry[1]);
        if (sequence instanceof Error) {
            return sequence;
        }
        fold.coverage.set(entry[0], sequence);
    }
    return fold;
}

/**
 * @param {unknown} value
 * @returns {Map<string, MergeFold> | JournalError}
 */
function decodeFolds(value) {
    if (!Array.isArray(value)) {
        return malformed("proofs.folds");
    }
    /** @type {Map<string, MergeFold>} */
    const folds = new Map();
    for (const entry of value) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") {
            return malformed("proofs.folds entry");
        }
        const fold = decodeFold(entry[1]);
        if (fold instanceof Error) {
            return fold;
        }
        folds.set(entry[0], fold);
    }
    return folds;
}

module.exports = {
    decodeFolds,
    encodeFolds,
};
