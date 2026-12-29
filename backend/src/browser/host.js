/**
 * The engine host for a browser (`docs/specs/skrynia-browser-runtime.md`).
 *
 * It opens the virtual file system, installs it as `fs` for the engine's filesystem
 * capabilities, sets the environment from the installation's own settings, and builds
 * the same root capabilities Node uses, with Level databases mounted in the virtual
 * file system. Everything else (the graph, the Journal, the Skrynia transport, the
 * routes' logic) runs unchanged.
 *
 * In the browser, `openLevel` is `browser-level` (IndexedDB) and `dropLevel` its
 * `destroy`; tests pass other Level implementations.
 */

const { Level } = require("level");
const { fs: fsShim } = require("./shims");
const { makeVirtualFs } = require("./virtual_fs");
const { makeBrowserMediaLibrary } = require("./media_library");

/** @typedef {import('../capabilities/root').Capabilities} Capabilities */

/**
 * @typedef {object} LevelLike
 * @property {() => Promise<void>} open
 * @property {(key: string) => Promise<unknown>} get
 * @property {(operations: Array<{ type: 'put', key: string, value: Uint8Array } | { type: 'del', key: string }>) => Promise<void>} batch
 * @property {(options: { gte: string, lt: string }) => AsyncIterable<[string, unknown]>} iterator
 */

/**
 * @typedef {object} HostOptions
 * @property {(name: string) => LevelLike} openFsLevel - The store the virtual file system keeps itself in.
 * @property {(name: string) => string} engineLevelLocation - Where the engine's Level database of a mount lives: the IndexedDB name in a browser.
 * @property {(name: string) => Promise<void>} dropLevel - Delete a Level database's storage.
 * @property {Record<string, string>} environment - The `VOLODYSLAV_*` settings of this installation.
 * @property {() => Capabilities} makeRoot - Builds the root capabilities (`capabilities/root.js` `make`).
 * @property {() => number} nowMillis
 */

/**
 * @param {unknown} value
 * @returns {Uint8Array | undefined}
 */
function asBytes(value) {
    return value instanceof Uint8Array ? value : undefined;
}

/**
 * Open the engine host. Call once per worker, before any engine module touches `fs`.
 * @param {HostOptions} options
 * @returns {Promise<{ capabilities: Capabilities, vfs: import('./virtual_fs').VirtualFs }>}
 */
async function openHost(options) {
    const store = options.openFsLevel("vy-fs");
    await store.open();
    const vfs = await makeVirtualFs({
        get: async (key) => asBytes(await store.get(key)),
        batch: (operations) => store.batch(operations),
        metadata: async function* metadata() {
            for await (const [key, value] of store.iterator({ gte: "m", lt: "n" })) {
                const bytes = asBytes(value);
                if (bytes !== undefined) yield [key, bytes];
            }
        },
        dropLevel: options.dropLevel,
    }, { now: options.nowMillis });
    fsShim.holder.current = vfs;
    for (const [key, value] of Object.entries(options.environment)) {
        process.env[key] = value;
    }
    const capabilities = options.makeRoot();
    /**
     * @template K, V
     * @param {string} databasePath
     * @returns {Level<K, V>}
     */
    function initialize(databasePath) {
        return new Level(options.engineLevelLocation(vfs.levelNameFor(databasePath)), { valueEncoding: 'json' });
    }
    // The engine's databases here are browser databases: large value rows go to the
    // shared blob table and stored bytes are counted (`skrynia-local-storage-limit.md`).
    capabilities.levelDatabase = { initialize, databaseKind: 'browser' };
    // Its media library may drop a synced file's contents and keep its entry.
    capabilities.mediaLibrary = makeBrowserMediaLibrary(
        capabilities.mediaLibrary, vfs, () => capabilities.environment.eventLogAssetsDirectory()
    );
    return { capabilities, vfs };
}

/**
 * Write the release the engine reads (`version.js`) into its `VERSION` file, only when
 * the file names another one, so opening the data's own build again writes nothing,
 * also when the browser's storage is full.
 * @param {import('./virtual_fs').VirtualFs} vfs
 * @param {string} file
 * @param {string} version
 */
async function writeRelease(vfs, file, version) {
    const written = await vfs.promises.readFile(file, "utf8").catch(() => undefined);
    if (written === version) return;
    await vfs.promises.writeFile(file, version);
}

module.exports = {
    openHost,
    writeRelease,
};
