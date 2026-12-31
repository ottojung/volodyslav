/**
 * Planning one author's segments for a publish
 * (`docs/specs/skrynia-store-layout.md` §How a device keeps the number of objects small).
 *
 * Per author and per publish:
 * 1. new records are cut into segments of at most `SEGMENT_BYTES`; segments that were
 *    cut because they were full are sealed at once, the last one joins the tail;
 * 2. when the tail holds `TAIL_SEGMENTS` segments or `SEGMENT_BYTES`, it is merged
 *    into sealed segments;
 * 3. every `PAGE_SEGMENTS` sealed segments not yet in a page become one page.
 *
 * The publisher keeps every author's expanded layout (pages with their segments)
 * locally. A migration that rewrites record bytes re-encodes every segment along the
 * same boundaries, so a segment whose records did not change keeps its name and is
 * not uploaded again.
 */

const { sha256Hex, utf8 } = require("./bytes");
const {
    BIG_RECORD_BYTES, PAGE_SEGMENTS, SEGMENT_BYTES, TAIL_SEGMENTS, encodeBigRecord, encodePage, encodeSegment,
} = require("./segments");

/** @typedef {import('./state_codec').SegmentRef} SegmentRef */
/** @typedef {import('./state_codec').AuthorCoverage} AuthorCoverage */
/** @typedef {import('./segments').SegmentLine} SegmentLine */

/**
 * @typedef {object} PagedSegments
 * @property {string} sha
 * @property {string} start
 * @property {string} end
 * @property {Array<SegmentRef>} segments
 */

/**
 * @typedef {object} AuthorLayout
 * @property {Array<PagedSegments>} pages
 * @property {Array<SegmentRef>} sealed
 * @property {Array<SegmentRef>} tail
 */

/**
 * An object to upload. A big record's manifest and chunks also name the segment that
 * holds the record and the record's coordinate: they are on vau.place already when that
 * segment is, or when a confirmed state covers the record (`isPublishedObject`).
 * @typedef {{ sha: string, bytes: Uint8Array, segment?: string, sequence?: bigint }} PlannedObject
 */

/**
 * Record texts of one author, in order, from `start` to `end` inclusive.
 * @typedef {(start: bigint, end: bigint) => AsyncIterable<string>} RecordTexts
 */

/**
 * Encode one run of records as segments of at most `SEGMENT_BYTES`.
 * @param {string} author
 * @param {bigint} start
 * @param {bigint} end
 * @param {RecordTexts} texts
 * @param {Array<PlannedObject>} objects - Receives every object to upload.
 * @param {ReadonlyArray<{ start: bigint, end: bigint }> | undefined} boundaries - When
 *   given, cut exactly there instead of by size.
 * @returns {Promise<Array<{ ref: SegmentRef, full: boolean }>>}
 */
async function cutSegments(author, start, end, texts, objects, boundaries) {
    /** @type {Array<{ ref: SegmentRef, full: boolean }>} */
    const out = [];
    /** @type {Array<SegmentLine>} */
    let lines = [];
    /** @type {Array<PlannedObject>} - The big records' objects of `lines`. */
    let bigObjects = [];
    let size = 0;
    let first = start;
    let sequence = start;
    let boundaryIndex = 0;
    /** @param {boolean} full */
    const flush = (full) => {
        if (lines.length === 0) return;
        const last = first + BigInt(lines.length) - BigInt(1);
        const bytes = encodeSegment(author, first.toString(), last.toString(), lines);
        const sha = sha256Hex(bytes);
        for (const big of bigObjects) objects.push({ ...big, segment: sha });
        bigObjects = [];
        objects.push({ sha, bytes });
        out.push({ ref: { sha, start: first.toString(), end: last.toString(), bytes: bytes.length }, full });
        first = last + BigInt(1);
        lines = [];
        size = 0;
    };
    for await (const text of texts(start, end)) {
        /** @type {SegmentLine} */
        let line = { text };
        /** @type {Array<PlannedObject>} */
        const own = [];
        if (utf8(text).length > BIG_RECORD_BYTES) {
            const big = encodeBigRecord(text);
            const manifestSha = sha256Hex(big.manifest);
            for (const chunk of big.chunks) own.push({ sha: sha256Hex(chunk), bytes: chunk, sequence });
            own.push({ sha: manifestSha, bytes: big.manifest, sequence });
            line = { bigRecord: manifestSha };
        }
        const lineBytes = utf8("text" in line ? line.text : JSON.stringify(line)).length + 1;
        if (boundaries === undefined && lines.length > 0 && size + lineBytes > SEGMENT_BYTES) flush(true);
        lines.push(line);
        bigObjects.push(...own);
        size += lineBytes;
        const boundary = boundaries === undefined ? undefined : boundaries[boundaryIndex];
        if (boundary !== undefined && boundary.end === sequence) {
            flush(false);
            boundaryIndex += 1;
        }
        sequence += BigInt(1);
    }
    if (sequence !== end + BigInt(1)) {
        throw new Error(`planning ${author}: records ${start}..${end} are not all held locally`);
    }
    flush(false);
    return out;
}

/**
 * Turn every `PAGE_SEGMENTS` sealed segments into a page.
 * @param {string} author
 * @param {AuthorLayout} layout
 * @param {Array<PlannedObject>} objects
 */
function pageSealed(author, layout, objects) {
    while (layout.sealed.length >= PAGE_SEGMENTS) {
        const segments = layout.sealed.splice(0, PAGE_SEGMENTS);
        const bytes = encodePage(author, segments);
        const sha = sha256Hex(bytes);
        objects.push({ sha, bytes });
        const first = segments[0];
        const last = segments[segments.length - 1];
        if (first === undefined || last === undefined) throw new Error("pageSealed: empty page");
        layout.pages.push({ sha, start: first.start, end: last.end, segments });
    }
}

/**
 * Extend `previous` with records `previous end + 1 .. end`.
 * @param {string} author
 * @param {AuthorLayout | undefined} previous
 * @param {bigint} previousEnd
 * @param {bigint} end
 * @param {RecordTexts} texts
 * @returns {Promise<{ layout: AuthorLayout, objects: Array<PlannedObject> }>}
 */
async function extendLayout(author, previous, previousEnd, end, texts) {
    /** @type {AuthorLayout} */
    const layout = previous === undefined
        ? { pages: [], sealed: [], tail: [] }
        : { pages: [...previous.pages], sealed: [...previous.sealed], tail: [...previous.tail] };
    /** @type {Array<PlannedObject>} */
    const objects = [];
    if (end > previousEnd) {
        const cut = await cutSegments(author, previousEnd + BigInt(1), end, texts, objects, undefined);
        for (const { ref, full } of cut) {
            if (full && layout.tail.length === 0) layout.sealed.push(ref);
            else layout.tail.push(ref);
        }
    }
    const tailBytes = layout.tail.reduce((n, s) => n + s.bytes, 0);
    const firstTail = layout.tail[0];
    const lastTail = layout.tail[layout.tail.length - 1];
    if (firstTail !== undefined && lastTail !== undefined && (layout.tail.length >= TAIL_SEGMENTS || tailBytes >= SEGMENT_BYTES)) {
        const merged = await cutSegments(author, BigInt(firstTail.start), BigInt(lastTail.end), texts, objects, undefined);
        layout.tail = [];
        layout.sealed.push(...merged.map((m) => m.ref));
    }
    pageSealed(author, layout, objects);
    return { layout, objects };
}

/**
 * Whether the records `start..end` of an author are known to be exactly the records a
 * published segment over those coordinates holds, without reading them.
 * @typedef {(start: bigint, end: bigint) => Promise<boolean>} UnchangedRun
 */

/**
 * Re-encode every segment and page of `layout` from local records along the same
 * boundaries, for a database version whose records may have other bytes. A segment
 * whose records `unchanged` vouches for keeps its reference and is not read: the
 * publisher's local records there may not be held locally at all. A run is vouched for
 * only when its records kept their bytes, and then every segment encodes to the bytes
 * it had, so kept segments do not lie beside changed ones while the segment encoding
 * stays as it is (a test pins it). Should they (a build that encodes segments otherwise),
 * every segment is encoded again, the kept ones too, from `fetchingTexts`, which reads
 * a dropped record from vau.place inside the pass: a publish with no connection then
 * fails, saying that it needs vau.place, and is done again later.
 * @param {string} author
 * @param {AuthorLayout} layout
 * @param {RecordTexts} texts
 * @param {UnchangedRun} [unchanged]
 * @param {RecordTexts} [fetchingTexts] - The same records, a dropped one fetched.
 * @returns {Promise<{ layout: AuthorLayout, objects: Array<PlannedObject> }>}
 */
async function reencodeLayout(author, layout, texts, unchanged = async () => false, fetchingTexts = texts) {
    const vouched = await reencodeLayoutWith(author, layout, texts, unchanged);
    if (vouched !== undefined) return vouched;
    const every = await reencodeLayoutWith(author, layout, fetchingTexts, async () => false);
    if (every === undefined) throw new Error(`planning ${author}: a segment was kept with nothing vouching for it`);
    return every;
}

/**
 * `reencodeLayout`, or `undefined` when a kept segment lies beside one whose bytes
 * changed.
 * @param {string} author
 * @param {AuthorLayout} layout
 * @param {RecordTexts} texts
 * @param {UnchangedRun} unchanged
 * @returns {Promise<{ layout: AuthorLayout, objects: Array<PlannedObject> } | undefined>}
 */
async function reencodeLayoutWith(author, layout, texts, unchanged) {
    /** @type {Array<PlannedObject>} */
    const objects = [];
    let kept = false;
    let changed = false;
    /**
     * @param {Array<SegmentRef>} refs - Consecutive segments, all read again.
     * @returns {Promise<Array<SegmentRef>>}
     */
    const cutAgain = async (refs) => {
        const first = refs[0];
        const last = refs[refs.length - 1];
        if (first === undefined || last === undefined) return [];
        const bounds = refs.map((r) => ({ start: BigInt(r.start), end: BigInt(r.end) }));
        const cut = await cutSegments(author, BigInt(first.start), BigInt(last.end), texts, objects, bounds);
        cut.forEach((c, index) => { if (c.ref.sha !== refs[index]?.sha) changed = true; });
        return cut.map((c) => c.ref);
    };
    /**
     * @param {Array<SegmentRef>} refs
     * @returns {Promise<Array<SegmentRef>>}
     */
    const again = async (refs) => {
        /** @type {Array<SegmentRef>} */
        const out = [];
        /** @type {Array<SegmentRef>} */
        let run = [];
        for (const ref of refs) {
            if (await unchanged(BigInt(ref.start), BigInt(ref.end))) {
                out.push(...await cutAgain(run), { ...ref });
                run = [];
                kept = true;
            } else {
                run.push(ref);
            }
        }
        out.push(...await cutAgain(run));
        return out;
    };
    /** @type {AuthorLayout} */
    const out = { pages: [], sealed: await again(layout.sealed), tail: await again(layout.tail) };
    for (const page of layout.pages) {
        const segments = await again(page.segments);
        const bytes = encodePage(author, segments);
        const sha = sha256Hex(bytes);
        objects.push({ sha, bytes });
        out.pages.push({ sha, start: page.start, end: page.end, segments });
    }
    return kept && changed ? undefined : { layout: out, objects };
}

/**
 * The coverage a state publishes for a layout.
 * @param {AuthorLayout} layout
 * @param {string} end
 * @param {string} endSha
 * @returns {AuthorCoverage}
 */
function coverageOf(layout, end, endSha) {
    return {
        end,
        endSha,
        pages: layout.pages.map((p) => ({ sha: p.sha, start: p.start, end: p.end })),
        sealed: layout.sealed.map((s) => ({ ...s })),
        tail: layout.tail.map((s) => ({ ...s })),
    };
}

/**
 * Whether a planned object is on vau.place already, by what the confirmed state names:
 * it is one of those objects (`before`, its `namesOf`), or a big record's manifest or
 * chunk whose segment is one of them, or of a record that state covers (at or before
 * `coveredEnd`). Every object a state names, and every big record's objects inside its
 * segments, is uploaded before that state is swapped in (`finishOutbox`). A record the
 * state covers whose bytes a migration changed is in a segment encoded again, with
 * objects named by their new hash, which the planner adds when it encodes it.
 * @param {PlannedObject} object
 * @param {ReadonlySet<string>} before
 * @param {bigint} coveredEnd - The last record of the author the confirmed state covers; 0 for none.
 * @returns {boolean}
 */
function isPublishedObject(object, before, coveredEnd) {
    if (before.has(object.sha)) return true;
    if (object.segment !== undefined && before.has(object.segment)) return true;
    return object.sequence !== undefined && object.sequence <= coveredEnd;
}

/**
 * Every object name a layout references, for garbage collection.
 * @param {AuthorLayout} layout
 * @returns {Array<string>}
 */
function namesOf(layout) {
    return [
        ...layout.pages.flatMap((p) => [p.sha, ...p.segments.map((s) => s.sha)]),
        ...layout.sealed.map((s) => s.sha),
        ...layout.tail.map((s) => s.sha),
    ];
}

module.exports = {
    coverageOf,
    extendLayout,
    isPublishedObject,
    namesOf,
    reencodeLayout,
};
