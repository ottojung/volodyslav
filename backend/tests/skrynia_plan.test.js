/**
 * Planning an author's segments for a publish (`docs/specs/skrynia-store-layout.md`,
 * `docs/specs/skrynia-local-storage-limit.md`, "Migrations, rebuild and reset").
 *
 * The first publish after a migration keeps a segment over dropped records as it was
 * published, which is right only while segments of unchanged records encode to the
 * bytes they had: the encoding is pinned here, and a kept segment beside a changed one
 * makes the planner encode every segment again instead of refusing the publish for good.
 */

const crypto = require("crypto");
const skrynia = require("../src/skrynia");

const AUTHOR = "a".repeat(64);

/** @param {ReadonlyArray<string>} records - Record 1 first. */
function textsOf(records) {
    /** @type {Array<[bigint, bigint]>} */
    const asked = [];
    /** @param {bigint} start @param {bigint} end */
    async function* texts(start, end) {
        asked.push([start, end]);
        for (let sequence = start; sequence <= end; sequence += BigInt(1)) {
            const text = records[Number(sequence) - 1];
            if (text === undefined) throw new Error("no record " + String(sequence));
            yield text;
        }
    }
    return { texts, asked };
}

/** @param {string} text */
function sha256(text) {
    return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

describe("the segment planner", () => {
    test("encodes a segment and a page of fixed records to fixed bytes", async () => {
        const records = ["{\"r\":1}", "{\"r\":2}", "{\"r\":3}"];
        const planned = await skrynia.extendLayout(AUTHOR, undefined, BigInt(0), BigInt(3), textsOf(records).texts);
        const segment = `{"format":1,"kind":"segment","author":"${AUTHOR}","start":"1","end":"3"}\n{"r":1}\n{"r":2}\n{"r":3}\n`;
        expect(planned.layout.tail).toEqual([{ sha: sha256(segment), start: "1", end: "3", bytes: Buffer.byteLength(segment) }]);
        expect(planned.objects.map((o) => skrynia.fromUtf8(o.bytes))).toEqual([segment]);
        const page = skrynia.fromUtf8(skrynia.encodePage(AUTHOR, planned.layout.tail));
        expect(page).toBe(`{"format":1,"kind":"page","author":"${AUTHOR}","start":"1","end":"3","segments":[{"sha":"${sha256(segment)}","start":"1","end":"3","bytes":${Buffer.byteLength(segment)}}]}`);
    });

    test("encodes every segment again when a kept segment lies beside a changed one", async () => {
        // Records of 400 KiB: about two to a segment of 1 MiB.
        const records = Array.from({ length: 6 }, (_, i) => JSON.stringify({ r: i, pad: "p".repeat(400 * 1024) }));
        const first = await skrynia.extendLayout(AUTHOR, undefined, BigInt(0), BigInt(6), textsOf(records).texts);
        const segments = [...first.layout.sealed, ...first.layout.tail];
        expect(segments.length).toBeGreaterThan(2);
        const kept = segments[segments.length - 1];
        // Every record has other bytes now, as under a build that encodes otherwise, but
        // the last segment is vouched for as unchanged, as a dropped run is.
        const changed = records.map((text) => text.replace("\"pad\"", "\"pad2\""));
        const local = textsOf(changed);
        const fetching = textsOf(changed);
        const again = await skrynia.reencodeLayout(AUTHOR, first.layout, local.texts,
            async (start, end) => String(start) === kept.start && String(end) === kept.end, fetching.texts);
        const after = [...again.layout.sealed, ...again.layout.tail];
        expect(after.map((s) => [s.start, s.end])).toEqual(segments.map((s) => [s.start, s.end]));
        for (const [index, segment] of after.entries()) expect(segment.sha).not.toBe(segments[index].sha);
        // The kept segment's records were read by the fetching reader, never by the local one.
        expect(fetching.asked).toContainEqual([BigInt(kept.start), BigInt(kept.end)]);
        expect(local.asked.some(([, end]) => end >= BigInt(kept.start))).toBe(false);
        // Everything read again is what the new records encode to.
        const fresh = await skrynia.reencodeLayout(AUTHOR, first.layout, textsOf(changed).texts);
        expect(again.layout).toEqual(fresh.layout);
    });

    test("names the segment and the record of a big record's manifest and chunks", async () => {
        const big = JSON.stringify({ r: 2, pad: "b".repeat(4 * 1024 * 1024 + 10) });
        const planned = await skrynia.extendLayout(AUTHOR, undefined, BigInt(0), BigInt(3), textsOf(["{\"r\":1}", big, "{\"r\":3}"]).texts);
        const [segment] = planned.layout.tail;
        const bigObjects = planned.objects.filter((o) => o.sha !== segment.sha);
        expect(bigObjects.length).toBe(3);
        for (const object of bigObjects) expect(object).toMatchObject({ segment: segment.sha, sequence: BigInt(2) });
        // On vau.place once a confirmed state names the segment or covers the record, and not before.
        for (const object of bigObjects) {
            expect(skrynia.isPublishedObject(object, new Set([segment.sha]), BigInt(0))).toBe(true);
            expect(skrynia.isPublishedObject(object, new Set(), BigInt(2))).toBe(true);
            expect(skrynia.isPublishedObject(object, new Set(), BigInt(1))).toBe(false);
        }
        expect(skrynia.isPublishedObject(planned.objects[planned.objects.length - 1], new Set(), BigInt(3))).toBe(false);
    });
});
