/**
 * The engine on the browser host's virtual file system (`docs/specs/skrynia-browser-runtime.md`).
 *
 * Every engine module is loaded with `fs` resolved to the browser shim, as the browser
 * build does, so the database lifecycle, staged restore (a directory renamed into
 * place) and the Skrynia transport all run over the virtual file system. Only the
 * Level databases are Node's, under the names the virtual file system mounts.
 */

const realFs = require("fs");
const realPath = require("path");
const os = require("os");
// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");
jest.doMock("fs", () => require("../src/browser/shims/fs"));

const fsShim = require("../src/browser/shims/fs");
const { stubDatetime, stubLogger } = require("./stubs");
const { openHost } = require("../src/browser/host");
const { getMockedRootCapabilities: makeRoot } = require("./spies");
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isRecoveryExists,
    isSourceSnapshotIncorporated,
    queryInstallationRecovery,
    restoreAbsentFrom,
    skryniaSync,
    syncJournalReceiverFromHeld,
} = require("../src/generators/incremental_graph");
const { fromMinutes } = require("../src/datetime/duration");
const { joinHost, makeSkryniaWorld } = require("./skrynia_helpers");

jest.setTimeout(120000);

const OPTIONS = { journalSourceIncorporated: isSourceSnapshotIncorporated, journalSyncFromHeld: syncJournalReceiverFromHeld };

/** @param {Record<string, string>} values */
function nodeDefs(values) {
    return [{
        output: "leaf(x)", inputs: [],
        computor: async (_i, _o, b) => ({ type: "entry_description", description: "leaf " + b[0] + "=" + String(values[b[0]]) }),
        isDeterministic: false, hasSideEffects: false,
    }];
}

/**
 * One browser: its own virtual file system and its own Level databases.
 * @param {string} name
 */
async function openBrowser(name) {
    const levels = realFs.mkdtempSync(realPath.join(os.tmpdir(), "vy-browser-"));
    /** @type {Map<string, Uint8Array>} */
    const fsStore = new Map();
    const { capabilities, vfs } = await openHost({
        openFsLevel: () => ({
            open: async () => {},
            get: async (key) => fsStore.get(key),
            batch: async (operations) => {
                for (const op of operations) {
                    if (op.type === "put") fsStore.set(op.key, op.value);
                    else fsStore.delete(op.key);
                }
            },
            iterator: async function* iterator({ gte, lt }) {
                for (const [key, value] of [...fsStore].sort()) if (key >= gte && key < lt) yield [key, value];
            },
        }),
        engineLevelLocation: (levelName) => realPath.join(levels, levelName),
        dropLevel: async (levelName) => { realFs.rmSync(realPath.join(levels, levelName), { recursive: true, force: true }); },
        environment: {},
        makeRoot,
        nowMillis: () => 0,
    });
    capabilities.environment = { ...capabilities.environment, workingDirectory: () => "/vy/wd", hostname: () => name };
    stubLogger(capabilities);
    stubDatetime(capabilities);
    return { name, capabilities, vfs, values: { a: name + "-a", b: name + "-b" } };
}

/**
 * Run `fn` as `browser`: its file system is the one `fs` reaches.
 * @template T
 * @param {Awaited<ReturnType<typeof openBrowser>>} browser
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function as(browser, fn) {
    fsShim.holder.current = browser.vfs;
    return await fn();
}

/** @param {Awaited<ReturnType<typeof openBrowser>>} browser @param {string} arg */
async function valueOf(browser, arg) {
    return await as(browser, async () => {
        const db = await getRootDatabase(browser.capabilities);
        try {
            const graph = await createIncrementalGraph(browser.capabilities, db, nodeDefs(browser.values));
            return (await graph.pull("leaf", [arg]))?.description;
        } finally {
            await db.close();
        }
    });
}

/** @param {Awaited<ReturnType<typeof openBrowser>>} browser */
async function sync(browser) {
    browser.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await as(browser, () => skryniaSync.synchronizeSkryniaNoLock(browser.capabilities, OPTIONS));
}

describe("the engine on the browser host", () => {
    test("two browsers share records through the grant store", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser("a");
        const b = await openBrowser("b");
        await as(a, () => joinHost(a.capabilities, world, "a"));
        await as(b, () => joinHost(b.capabilities, world, "b"));
        expect(await valueOf(a, "a")).toBe("leaf a=a-a");
        expect(await valueOf(b, "b")).toBe("leaf b=b-b");
        await sync(a);
        await sync(b);
        await sync(a);
        expect(await valueOf(b, "a")).toBe("leaf a=a-a");
        expect(await valueOf(a, "b")).toBe("leaf b=b-b");
        // Each browser's database lives under its own working directory in its own store.
        await as(a, async () => {
            const live = await a.vfs.promises.readdir("/vy/wd");
            expect(live).toEqual(expect.arrayContaining(["generators-leveldb", "skrynia-transport"]));
        });
    });

    test("a browser that lost its data restores its writer through a staged directory", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser("a");
        const { device } = await as(a, () => joinHost(a.capabilities, world, "a"));
        await valueOf(a, "a");
        await sync(a);
        const restore = await world.invite("a again", { restoreFrom: device });
        const c = await openBrowser("c");
        c.values = a.values;
        c.capabilities.grantTransport = world.store.transport;
        c.capabilities.mediaLibrary = a.capabilities.mediaLibrary;
        await as(c, () => skryniaSync.joinWithInvitationLink(c.capabilities, restore.link));
        const answer = await as(c, () => queryInstallationRecovery(skryniaSync.skryniaInstallationRecoverySource(c.capabilities)));
        expect(isRecoveryExists(answer)).toBe(true);
        if (!isRecoveryExists(answer)) throw new Error("unreachable");
        await as(c, () => restoreAbsentFrom(c.capabilities, answer.snapshot));
        expect(await valueOf(c, "a")).toBe("leaf a=a-a");
        await sync(c);
    });
});
