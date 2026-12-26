/**
 * The dropped Journal ranges a maintenance pass keeps once fetched
 * (`journal_store/fetched_ranges.js`): a range read again in the same pass is not
 * fetched again, a failed fetch is not kept, another pass fetches for itself, and what
 * is kept is bounded by the memory setting, least recently used first out.
 */

const { createHash } = require("node:crypto");
const { memoryCaps } = require("../src/generators/incremental_graph");
const { fetchRangeRows, packJournalRows, rangeStubOf, recordKeyText } = require("../src/generators/incremental_graph/journal_store");

const { applyMemoryCap, DEFAULT_MEMORY_CAP_BYTES, MINIMUM_MEMORY_CAP_BYTES } = memoryCaps;

/**
 * A stored range of `count` rows of `author`, each of about `rowChars` characters, and its packed text.
 * @param {string} author
 * @param {number} count
 * @param {number} rowChars
 */
function rangeOf(author, count, rowChars) {
    /** @type {Array<{ key: string, text: string }>} */
    const rows = [];
    for (let i = 1; i <= count; i += 1) rows.push({ key: recordKeyText(author, BigInt(i)), text: '{"id":"' + "x".repeat(rowChars) + String(i) + '"}' });
    const packed = packJournalRows(rows);
    const stub = rangeStubOf(createHash("sha256").update(packed, "utf8").digest("hex"), packed.length);
    return { range: { key: "dropped|" + author, author, from: BigInt(1), to: BigInt(count), stub }, packed };
}

/**
 * A fetcher that serves `packedBySha` and counts its calls.
 * @param {Map<string, string>} packedBySha
 */
function countingFetcher(packedBySha) {
    /** @type {Array<string>} */
    const calls = [];
    const fetcher = async (/** @type {string} */ sha256) => {
        calls.push(sha256);
        const packed = packedBySha.get(sha256);
        if (packed === undefined) throw new Error("offline");
        return packed;
    };
    return { fetcher, calls };
}

describe("ranges a maintenance pass fetched", () => {
    afterEach(() => { applyMemoryCap(DEFAULT_MEMORY_CAP_BYTES); });

    test("are fetched once however often the pass reads them, and again by another pass", async () => {
        const { range, packed } = rangeOf("a", 50, 100);
        const served = new Map([[range.stub.sha256, packed]]);
        const one = countingFetcher(served);
        for (let i = 0; i < 50; i += 1) {
            const rows = await fetchRangeRows(range, one.fetcher);
            expect(rows.get(BigInt(i + 1))).toContain(String(i + 1));
        }
        expect(one.calls).toHaveLength(1);
        const other = countingFetcher(served);
        await fetchRangeRows(range, other.fetcher);
        expect(other.calls).toHaveLength(1);
    });

    test("a failed fetch is not kept", async () => {
        const { range, packed } = rangeOf("b", 3, 10);
        /** @type {Map<string, string>} */
        const served = new Map();
        const pass = countingFetcher(served);
        await expect(fetchRangeRows(range, pass.fetcher)).rejects.toThrow("offline");
        served.set(range.stub.sha256, packed);
        expect((await fetchRangeRows(range, pass.fetcher)).size).toBe(3);
        expect(pass.calls).toHaveLength(2);
    });

    test("keep at most the memory setting's share, the least recently used going first", async () => {
        applyMemoryCap(MINIMUM_MEMORY_CAP_BYTES);
        // Three ranges of about 1.5 MB each; the pass keeps 4 MB of them.
        const made = ["c", "d", "e"].map((author) => rangeOf(author, 15, 100000));
        const pass = countingFetcher(new Map(made.map(({ range, packed }) => [range.stub.sha256, packed])));
        const [c, d, e] = made.map(({ range }) => range);
        if (c === undefined || d === undefined || e === undefined) throw new Error("three ranges");
        await fetchRangeRows(c, pass.fetcher);
        await fetchRangeRows(d, pass.fetcher);
        await fetchRangeRows(c, pass.fetcher);
        await fetchRangeRows(e, pass.fetcher);
        expect(pass.calls).toEqual([c.stub.sha256, d.stub.sha256, e.stub.sha256]);
        // `d` was the least recently used, so it went when `e` came.
        await fetchRangeRows(c, pass.fetcher);
        await fetchRangeRows(d, pass.fetcher);
        expect(pass.calls).toEqual([c.stub.sha256, d.stub.sha256, e.stub.sha256, d.stub.sha256]);
    });
});
