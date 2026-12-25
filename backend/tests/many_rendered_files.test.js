/**
 * The Journal keeps every record in a file of its own in one directory of a rendered
 * database, so after some years a device has more files there than a function call
 * takes arguments.
 */

const { makeRenderedSource } = require("../src/generators/incremental_graph/database/unification/fs_to_db");
const { makeDbToFsAdapter } = require("../src/generators/incremental_graph/database/unification/db_to_fs");

const COUNT = 130000;

/** A rendered database whose Journal directory holds COUNT files. */
function manyFiles() {
    const files = Array.from({ length: COUNT }, (_, i) => ({ path: `/out/journal/k${i}` }));
    return {
        scanner: { scanDirectory: async (/** @type {string} */ dir) => (dir === "/out" ? [{ path: "/out/journal" }] : files) },
        checker: {
            directoryExists: async (/** @type {string} */ p) => (p === "/out" || p === "/out/journal" ? { path: p } : null),
            fileExists: async (/** @type {string} */ p) => ({ path: p }),
        },
    };
}

/** @param {AsyncIterable<unknown>} keys */
async function countOf(keys) {
    let count = 0;
    for await (const key of keys) {
        count += key === undefined ? 0 : 1;
    }
    return count;
}

test("a rendered database with very many files is read", async () => {
    expect(await countOf(makeRenderedSource(manyFiles(), "/out", "x").listSourceKeys())).toBe(COUNT);
});

test("a rendered database with very many files is rendered over", async () => {
    expect(await countOf(makeDbToFsAdapter(manyFiles(), {}, "/out", "x").listTargetKeys())).toBe(COUNT);
});
