/**
 * A peer's published state as the Journal layer's held snapshot.
 *
 * `docs/specs/skrynia-journal-sync.md` §Code seams: the Journal reads a peer only through
 * `HeldKeyReader` and `HeldSourceSummary`. This module answers both from one pinned state
 * object: the global values and the committed writer state come from the state's own
 * fields, and every record comes from the immutable segment that covers it, fetched on
 * demand, checked against its name and its reference, and cached by name. A record
 * beyond the state's coverage is not in the snapshot.
 */

const skrynia = require('../../../skrynia');
const {
    GRAPH_SCHEME_KEY,
    LAST_NODE_INDEX_KEY,
    stringToJournalText,
} = require('../database');
const { decodeRecordCoordinate } = require('../journal_store');
const { StoreIntegrityError } = require('./errors');
const { memoryCaps } = require('../memory_caps');

/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').DeviceState} DeviceState */
/** @typedef {import('../../../skrynia').Root} Root */
/** @typedef {import('../../../skrynia').DeviceName} DeviceName */
/** @typedef {import('../../../skrynia').SegmentRef} SegmentRef */
/** @typedef {import('../journal_publish/held_sync_source').HeldKeyReader} HeldKeyReader */
/** @typedef {import('../journal_publish').HeldSourceSummary} HeldSourceSummary */

/**
 * A segment the state names is not in the store. The synchronizer re-pins the peer
 * once, because garbage collection may have replaced the state it read.
 */
class SegmentMissingError extends Error {
    /** @param {string} key */
    constructor(key) {
        super('a segment the pinned state names is missing: ' + key);
        this.name = 'SegmentMissingError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is SegmentMissingError}
 */
function isSegmentMissingError(object) {
    return object instanceof SegmentMissingError;
}

/**
 * @param {string} key
 * @returns {{ author: string, sequence: bigint } | undefined}
 */
function parseRecordKey(key) {
    const match = /^record\|([a-z]{9,})\|(.+)$/.exec(key);
    if (match === null) return undefined;
    const digits = decodeRecordCoordinate(match[2] ?? '');
    if (digits === undefined || match[1] === undefined) return undefined;
    return { author: match[1], sequence: BigInt(digits) };
}

/**
 * @typedef {object} PinnedPeer
 * @property {DeviceName} device
 * @property {DeviceState} state
 * @property {string} sha - SHA-256 of the state bytes.
 */

/**
 * @param {GrantClient} client
 * @param {Root} root
 * @param {PinnedPeer} pinned
 */
function makePeerReader(client, root, pinned) {
    const { state, device } = pinned;
    /** @type {Map<string, Array<import('../../../skrynia/segments').SegmentLine>>} */
    const segments = new Map();
    /** @type {Map<string, Array<SegmentRef>>} */
    const pages = new Map();
    let requests = 0;

    /**
     * @param {string} sha
     * @returns {Promise<Uint8Array>}
     */
    const fetchObject = async (sha) => {
        requests += 1;
        const key = skrynia.objectKey(root, device, sha);
        try {
            return await skrynia.readImmutable(client, key, sha);
        } catch (error) {
            if (skrynia.isRefusal(error, 'object_not_found')) throw new SegmentMissingError(key);
            if (skrynia.isImmutableObjectConflictError(error)) throw new StoreIntegrityError(error.message);
            throw error;
        }
    };

    /**
     * @param {string} author
     * @param {SegmentRef} ref
     * @returns {Promise<Array<import('../../../skrynia/segments').SegmentLine>>}
     */
    const segmentLines = async (author, ref) => {
        const cached = segments.get(ref.sha);
        if (cached !== undefined) return cached;
        const bytes = await fetchObject(ref.sha);
        /** @type {Array<import('../../../skrynia/segments').SegmentLine>} */
        let lines;
        try {
            lines = skrynia.decodeSegment(bytes, { sha: ref.sha, author, start: ref.start, end: ref.end });
        } catch (error) {
            throw new StoreIntegrityError(error instanceof Error ? error.message : String(error));
        }
        // How many decoded segments one reader keeps, of at most 1 MiB each (`memory_caps.js`).
        if (segments.size >= memoryCaps().segmentCache) {
            const oldest = segments.keys().next();
            if (!oldest.done) segments.delete(oldest.value);
        }
        segments.set(ref.sha, lines);
        return lines;
    };

    /**
     * The segment holding `sequence` of `author`.
     * @param {string} author
     * @param {bigint} sequence
     * @returns {Promise<SegmentRef | undefined>}
     */
    const locate = async (author, sequence) => {
        const coverage = state.authors[author];
        if (coverage === undefined || sequence < BigInt(1) || sequence > BigInt(coverage.end)) return undefined;
        /** @param {{ start: string, end: string }} r */
        const holds = (r) => BigInt(r.start) <= sequence && sequence <= BigInt(r.end);
        const direct = [...coverage.sealed, ...coverage.tail].find(holds);
        if (direct !== undefined) return direct;
        const page = coverage.pages.find(holds);
        if (page === undefined) return undefined;
        let refs = pages.get(page.sha);
        if (refs === undefined) {
            try {
                refs = skrynia.decodePage(await fetchObject(page.sha), { sha: page.sha, author, start: page.start, end: page.end });
            } catch (error) {
                if (isSegmentMissingError(error)) throw error;
                throw new StoreIntegrityError(error instanceof Error ? error.message : String(error));
            }
            pages.set(page.sha, refs);
        }
        return refs.find(holds);
    };

    /**
     * @param {string} manifestSha
     * @returns {Promise<string>}
     */
    const bigRecordText = async (manifestSha) => {
        const manifest = skrynia.decodeBigRecordManifest(await fetchObject(manifestSha), manifestSha);
        /** @type {Array<Uint8Array>} */
        const parts = [];
        for (const chunk of manifest.chunks) parts.push(await fetchObject(chunk.sha256));
        const whole = skrynia.concatBytes(parts);
        if (whole.length !== manifest.bytes || skrynia.sha256Hex(whole) !== manifest.sha256) {
            throw new StoreIntegrityError('big record ' + manifestSha + ' does not reassemble');
        }
        return skrynia.fromUtf8(whole);
    };

    /**
     * @param {string} key
     * @returns {Promise<unknown>}
     */
    const readRecord = async (key) => {
        const parsed = parseRecordKey(key);
        if (parsed === undefined) return undefined;
        const ref = await locate(parsed.author, parsed.sequence);
        if (ref === undefined) return undefined;
        const lines = await segmentLines(parsed.author, ref);
        const line = lines[Number(parsed.sequence - BigInt(ref.start))];
        if (line === undefined) throw new StoreIntegrityError('segment ' + ref.sha + ' lacks a record it covers');
        return stringToJournalText('text' in line ? line.text : await bigRecordText(line.bigRecord));
    };

    /**
     * @param {string} sublevel
     * @param {string} key
     * @returns {Promise<unknown>}
     */
    const readOne = async (sublevel, key) => {
        if (sublevel === 'global') {
            if (key === 'fingerprint') return state.fingerprint;
            if (key === 'version') return state.databaseVersion;
            if (key === GRAPH_SCHEME_KEY) return state.graphScheme;
            if (key === LAST_NODE_INDEX_KEY) return state.lastNodeIndex;
            return undefined;
        }
        if (sublevel !== 'journal') return undefined;
        if (key === 'state') return stringToJournalText(state.writerState);
        return await readRecord(key);
    };

    /** @type {HeldKeyReader} */
    const held = {
        async readValues(requestsList) {
            /** @type {Array<unknown>} */
            const out = [];
            for (const request of requestsList) out.push(await readOne(request.sublevel, request.key));
            return out;
        },
    };

    /** @returns {HeldSourceSummary} */
    const summary = () => ({
        fingerprint: state.fingerprint,
        version: state.databaseVersion,
        graphScheme: state.graphScheme,
        committedState: JSON.parse(state.writerState),
        async readJournalText(key) {
            const parsed = parseRecordKey(key);
            const coverage = parsed === undefined ? undefined : state.authors[parsed.author];
            if (parsed === undefined || coverage === undefined || parsed.sequence < BigInt(1) ||
                parsed.sequence > BigInt(coverage.end)) {
                return undefined;
            }
            try {
                const text = await readRecord(key);
                return text === undefined ? undefined : String(text);
            } catch {
                return undefined;
            }
        },
        async lacksJournalKey(key) {
            const parsed = parseRecordKey(key);
            if (parsed === undefined) return false;
            const coverage = state.authors[parsed.author];
            return coverage === undefined || parsed.sequence > BigInt(coverage.end);
        },
    });

    return { held, summary, requestCount: () => requests };
}

module.exports = {
    isSegmentMissingError,
    makePeerReader,
};
