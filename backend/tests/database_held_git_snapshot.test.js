/**
 * `openHeldGitSnapshot` reads a rendered snapshot key by key from one Git commit.
 *
 * A small read resolves each key by its path; a read of many keys of one directory lists
 * the directory once and reads each value by object id. Both must answer exactly what the
 * rendered files hold, including text with newlines and non-ASCII characters, and answer
 * `undefined` for a key the snapshot does not hold.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { openHeldGitSnapshot } = require("../src/generators/incremental_graph/database/held_git_snapshot");
const { keyToRelativePath } = require("../src/generators/incremental_graph/database");
const { getMockedRootCapabilities } = require("./spies");
const { stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(60000);

/** Commit `files` (relative path → content) on branch `host-main` of a fresh repository. */
async function repositoryWith(capabilities, files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "held-git-"));
    const git = (...args) => capabilities.git.call("-C", dir, "-c", "user.name=v", "-c", "user.email=v", ...args);
    await capabilities.git.call("init", "--quiet", "--initial-branch", "host-main", "--", dir);
    for (const [relative, content] of files) {
        const full = path.join(dir, relative);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    }
    await git("add", "--all");
    await git("commit", "--quiet", "-m", "snapshot");
    return dir;
}

/** The rendered path of one journal key under `rendered/r`. */
function journalPath(key) {
    return path.posix.join("rendered", "r", keyToRelativePath("!x!!journal!" + key).slice(2));
}

/** Record the standard input of every `git cat-file --batch` call. */
function recordCatFileInputs(capabilities) {
    /** @type {Array<string>} */
    const inputs = [];
    const original = capabilities.git;
    const wrapped = Object.create(original);
    wrapped.callWithInput = (input, ...args) => {
        if (args.includes("cat-file")) inputs.push(input);
        return original.callWithInput(input, ...args);
    };
    capabilities.git = wrapped;
    return inputs;
}

describe("openHeldGitSnapshot", () => {
    test("reads a key from Git once, and answers later reads with an equal fresh value", async () => {
        const capabilities = getMockedRootCapabilities();
        stubEnvironment(capabilities);
        stubLogger(capabilities);
        const files = new Map([[path.posix.join("rendered", "r", "global", "object"), JSON.stringify({ a: [1] })]]);
        const dir = await repositoryWith(capabilities, files);
        const catFileInputs = recordCatFileInputs(capabilities);
        try {
            const held = await openHeldGitSnapshot(capabilities, dir, "host-main", "rendered/r", "x");
            const request = { sublevel: "global", key: "object" };
            const [first] = await held.readValues([request, request]);
            first.a.push(2);
            const [second] = await held.readValues([request]);
            expect(second).toEqual({ a: [1] });
            expect(catFileInputs).toHaveLength(1);
            expect(held.requestCount()).toBe(1);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test("reads many keys of one large directory without listing it", async () => {
        const capabilities = getMockedRootCapabilities();
        stubEnvironment(capabilities);
        stubLogger(capabilities);
        const files = new Map();
        const count = 7000;
        const pad = "p".repeat(150);
        for (let i = 0; i < count; i += 1) files.set(journalPath("record|" + pad + "|" + i), String(i));
        const dir = await repositoryWith(capabilities, files);
        const catFileInputs = recordCatFileInputs(capabilities);
        try {
            const held = await openHeldGitSnapshot(capabilities, dir, "host-main", "rendered/r", "x");
            const requests = [];
            for (let i = 0; i < count; i += 1) requests.push({ sublevel: "journal", key: "record|" + pad + "|" + i });
            const values = await held.readValues(requests);
            for (let i = 0; i < count; i += 1) expect(String(values[i])).toBe(String(i));
            // Every key is named by its path; nothing lists the directory into memory.
            const lines = catFileInputs.join("").split("\n").filter((line) => line !== "");
            expect(lines).toHaveLength(count);
            expect(lines.every((line) => line.includes(":rendered/r/journal/"))).toBe(true);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    for (const count of [5, 300]) {
        test(`answers ${count} keys exactly, and missing keys as undefined`, async () => {
            const capabilities = getMockedRootCapabilities();
            stubEnvironment(capabilities);
            stubLogger(capabilities);
            const files = new Map();
            for (let i = 0; i < count; i += 1) {
                files.set(journalPath("record|w|" + i), `{"i":${i},"text":"line\\nzweite Zeile ✓ ${i}"}\n`);
            }
            files.set(path.posix.join("rendered", "r", "global", "version"), JSON.stringify("1.2.3", null, 2));
            const dir = await repositoryWith(capabilities, files);
            const catFileInputs = recordCatFileInputs(capabilities);
            try {
                const held = await openHeldGitSnapshot(capabilities, dir, "host-main", "rendered/r", "x");
                const requests = [{ sublevel: "global", key: "version" }];
                for (let i = 0; i < count; i += 1) requests.push({ sublevel: "journal", key: "record|w|" + i });
                requests.push({ sublevel: "journal", key: "record|w|absent" });
                requests.push({ sublevel: "nothing", key: "here" });
                const values = await held.readValues(requests);
                expect(values[0]).toBe("1.2.3");
                for (let i = 0; i < count; i += 1) {
                    expect(String(values[i + 1])).toBe(`{"i":${i},"text":"line\\nzweite Zeile ✓ ${i}"}\n`);
                }
                expect(values[count + 1]).toBeUndefined();
                expect(values[count + 2]).toBeUndefined();
                expect(held.requestCount()).toBe(count + 3);
                // Every journal key, present or absent, is asked for by its path.
                const pathLookups = catFileInputs.join("").split("\n").filter((line) => line.includes("journal/record"));
                expect(pathLookups).toHaveLength(count + 1);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    }
});
