/**
 * The persisted form of the merge folds of the retained proof summary
 * (`../journal/merge_fold.js`).
 *
 * One fold is persisted as its per-key winners of each rank (`entries` for the
 * ordinary rank, `legacy` for the legacy rank), its floor (the authority of the
 * greatest delete, or `null`), its coverage and its latest record. A winner is
 * written as the coordinate and authority time which rank it and its element, or
 * `null` for a key its winner removed. Reading a fold back
 * gives the fold that admitting the same merge records would build.
 */

const {
    journalAuthorToString,
    journalSequenceToString,
    makeAuthorityTime,
    makeJournalAuthor,
    makeJournalRecordId,
    makeJournalSequence,
} = require("../journal");
const { compareText, malformed } = require("./state_codec_records");

/** @typedef {import('../journal/merge_fold').MergeFold} MergeFold */
/** @typedef {import('../journal/merge_fold').MergeAuthority} MergeAuthority */
/** @typedef {import('../journal/merge_fold').MergeEntry} MergeEntry */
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
 * @param {Map<string, MergeEntry>} entries
 * @returns {Array<[string, [string, string, number, string], MergeEntry["element"] | null]>}
 */
function encodeEntries(entries) {
    return [...entries.entries()]
        .sort(([left], [right]) => compareText(left, right))
        .map(([key, entry]) => [key, encodeAuthority(entry.winner), entry.element ?? null]);
}

/**
 * Read one rank's per-key winners into `into`.
 * @param {unknown[]} entries
 * @param {Map<string, MergeEntry>} into
 * @returns {JournalError | undefined}
 */
function decodeEntries(entries, into) {
    for (const entry of entries) {
        if (!Array.isArray(entry) || entry.length !== 3 || typeof entry[0] !== "string") {
            return malformed("a merge fold entry");
        }
        const winner = decodeAuthority(entry[1]);
        if (winner instanceof Error) {
            return winner;
        }
        const element = entry[2];
        if (element !== null && typeof element !== "string" && (typeof element !== "object" || Array.isArray(element))) {
            return malformed("a merge fold element");
        }
        into.set(entry[0], { winner, element: element === null ? undefined : element });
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
            entries: encodeEntries(fold.entries),
            legacy: encodeEntries(fold.legacy),
            floor: fold.floor === undefined ? null : encodeAuthority(fold.floor),
            coverage: [...fold.coverage.entries()]
                .sort(([left], [right]) => compareText(left, right))
                .map(([name, sequence]) => [name, journalSequenceToString(sequence)]),
            latest: fold.latest === undefined ? null : [encodeAuthority(fold.latest.winner), fold.latest.modifiedAt],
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
    const entries = Reflect.get(body, "entries");
    const legacy = Reflect.get(body, "legacy");
    const coverage = Reflect.get(body, "coverage");
    const latest = Reflect.get(body, "latest");
    const floor = Reflect.get(body, "floor");
    if (!Array.isArray(entries) || !Array.isArray(legacy) || !Array.isArray(coverage) || floor === undefined) {
        return malformed("a merge fold's entries, legacy entries, floor or coverage");
    }
    /** @type {MergeFold} */
    const fold = { entries: new Map(), legacy: new Map(), floor: undefined, coverage: new Map(), latest: undefined };
    if (floor !== null) {
        const decodedFloor = decodeAuthority(floor);
        if (decodedFloor instanceof Error) {
            return decodedFloor;
        }
        fold.floor = decodedFloor;
    }
    const ordinaryFailure = decodeEntries(entries, fold.entries);
    if (ordinaryFailure !== undefined) {
        return ordinaryFailure;
    }
    const legacyFailure = decodeEntries(legacy, fold.legacy);
    if (legacyFailure !== undefined) {
        return legacyFailure;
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
    if (latest !== null) {
        if (!Array.isArray(latest) || latest.length !== 2 || typeof latest[1] !== "string") {
            return malformed("a merge fold's latest record");
        }
        const winner = decodeAuthority(latest[0]);
        if (winner instanceof Error) {
            return winner;
        }
        fold.latest = { winner, modifiedAt: latest[1] };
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
