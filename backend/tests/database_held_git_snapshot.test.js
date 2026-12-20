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

describe("openHeldGitSnapshot", () => {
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
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    }
});
