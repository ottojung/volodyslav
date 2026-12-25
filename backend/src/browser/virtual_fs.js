/**
 * A small file system kept in the browser's own storage, with the part of Node's `fs`
 * API that `backend/src/filesystem/*` uses (`docs/specs/skrynia-browser-runtime.md`,
 * "Storage").
 *
 * The browser build resolves `fs` to the instance the worker installs here, so every
 * filesystem capability, the assets directory, the media library and temporary
 * directories work unchanged. A directory that holds a Level database is a mount: the
 * database lives in its own IndexedDB database, and renaming or deleting the directory
 * moves or drops the mount, which gives the same all-or-nothing result as renaming a
 * directory on disk.
 *
 * Metadata is held in memory and written through on every change; file contents are
 * read from the backing store on demand.
 */

const path = require("path");
const { DateTime: LuxonDateTime } = require("luxon");
const { randomLetters } = require("../skrynia");

/**
 * @typedef {object} VfsBacking
 * @property {(key: string) => Promise<Uint8Array | undefined>} get
 * @property {(operations: Array<BackingOperation>) => Promise<void>} batch
 * @property {() => AsyncIterable<[string, Uint8Array]>} metadata - Every `m`-prefixed entry.
 * @property {(name: string) => Promise<void>} dropLevel - Delete one Level database's storage.
 */

/** @typedef {{ kind: 'file', size: number, mtimeMs: number } | { kind: 'dir', mtimeMs: number } | { kind: 'level', name: string, mtimeMs: number }} Meta */
/** @typedef {{ type: 'put', key: string, value: Uint8Array } | { type: 'del', key: string }} BackingOperation */

/**
 * @param {string} key
 * @param {Uint8Array} value
 * @returns {BackingOperation}
 */
function putOp(key, value) {
    return { type: "put", key, value };
}

/**
 * @param {string} key
 * @returns {BackingOperation}
 */
function delOp(key) {
    return { type: "del", key };
}

class VirtualFsError extends Error {
    /**
     * @param {string} code
     * @param {string} syscall
     * @param {string} target
     */
    constructor(code, syscall, target) {
        super(`${code}: ${syscall} '${target}'`);
        this.name = "VirtualFsError";
        this.code = code;
        this.syscall = syscall;
        this.path = target;
    }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * @param {unknown} data
 * @returns {Uint8Array}
 */
function toBytes(data) {
    if (typeof data === "string") return encoder.encode(data);
    if (data instanceof Uint8Array) return Uint8Array.from(data);
    throw new TypeError("file data must be a string or bytes");
}

/**
 * @param {VfsBacking} backing
 * @param {{ now: () => number }} clock
 */
async function makeVirtualFs(backing, clock) {
    /** @type {Map<string, Meta>} */
    const metas = new Map([["/", { kind: "dir", mtimeMs: clock.now() }]]);
    for await (const [key, value] of backing.metadata()) {
        metas.set(key.slice(1), JSON.parse(decoder.decode(value)));
    }

    /** @param {string} p */
    const abs = (p) => path.resolve(String(p));
    /** @param {string} p @param {string} syscall */
    const parentDir = (p, syscall) => {
        const parent = metas.get(path.dirname(p));
        if (parent === undefined) throw new VirtualFsError("ENOENT", syscall, p);
        if (parent.kind === "file") throw new VirtualFsError("ENOTDIR", syscall, p);
    };
    /** @param {string} p @param {Meta} meta */
    const putMeta = (p, meta) => putOp("m" + p, encoder.encode(JSON.stringify(meta)));
    /** @param {string} p */
    const children = (p) => [...metas.keys()].filter((k) => k !== p && path.dirname(k) === p);
    /** @param {string} p */
    const subtree = (p) => [...metas.keys()].filter((k) => k === p || k.startsWith(p === "/" ? "/" : p + "/"));

    /** @param {string} p @param {Uint8Array} bytes @param {boolean} append */
    async function write(p, bytes, append) {
        const target = abs(p);
        parentDir(target, "open");
        const meta = metas.get(target);
        if (meta !== undefined && meta.kind !== "file") throw new VirtualFsError("EISDIR", "open", target);
        const content = append && meta !== undefined ? concat(await read(target), bytes) : bytes;
        /** @type {Meta} */
        const next = { kind: "file", size: content.length, mtimeMs: clock.now() };
        await backing.batch([putMeta(target, next), putOp("c" + target, content)]);
        metas.set(target, next);
    }

    /** @param {string} target */
    async function read(target) {
        const meta = metas.get(target);
        if (meta === undefined) throw new VirtualFsError("ENOENT", "open", target);
        if (meta.kind !== "file") throw new VirtualFsError("EISDIR", "read", target);
        return (await backing.get("c" + target)) ?? new Uint8Array(0);
    }

    /** @param {string} p @param {{ recursive?: boolean }} [options] */
    async function mkdir(p, options) {
        const target = abs(p);
        if (metas.has(target)) {
            if (options?.recursive && metas.get(target)?.kind !== "file") return undefined;
            throw new VirtualFsError("EEXIST", "mkdir", target);
        }
        if (!metas.has(path.dirname(target))) {
            if (!options?.recursive) throw new VirtualFsError("ENOENT", "mkdir", target);
            await mkdir(path.dirname(target), options);
        }
        parentDir(target, "mkdir");
        /** @type {Meta} */
        const meta = { kind: "dir", mtimeMs: clock.now() };
        await backing.batch([putMeta(target, meta)]);
        metas.set(target, meta);
        return target;
    }

    /** @param {string} p @param {{ recursive?: boolean, force?: boolean }} [options] */
    async function rm(p, options) {
        const target = abs(p);
        const meta = metas.get(target);
        if (meta === undefined) {
            if (options?.force) return;
            throw new VirtualFsError("ENOENT", "rm", target);
        }
        if (meta.kind !== "file" && children(target).length > 0 && !options?.recursive) {
            throw new VirtualFsError("ENOTEMPTY", "rm", target);
        }
        const doomed = subtree(target);
        for (const key of doomed) {
            const m = metas.get(key);
            if (m?.kind === "level") await backing.dropLevel(m.name);
        }
        await backing.batch(doomed.flatMap((key) => [delOp("m" + key), delOp("c" + key)]));
        for (const key of doomed) metas.delete(key);
    }

    /** @param {string} from @param {string} to */
    async function rename(from, to) {
        const source = abs(from);
        const target = abs(to);
        const meta = metas.get(source);
        if (meta === undefined) throw new VirtualFsError("ENOENT", "rename", source);
        parentDir(target, "rename");
        const existing = metas.get(target);
        if (existing !== undefined) {
            if (meta.kind === "file" && existing.kind === "file") await rm(target);
            else if (existing.kind !== "file" && children(target).length === 0 && meta.kind !== "file") await rm(target);
            else throw new VirtualFsError(existing.kind === "file" ? "EEXIST" : "ENOTEMPTY", "rename", target);
        }
        const moved = subtree(source);
        /** @type {Array<BackingOperation>} */
        const operations = [];
        /** @type {Array<[string, Meta]>} */
        const renamed = [];
        for (const key of moved) {
            const m = metas.get(key);
            if (m === undefined) continue;
            const destination = target + key.slice(source.length);
            renamed.push([destination, m]);
            operations.push(delOp("m" + key), putMeta(destination, m));
            if (m.kind === "file") {
                operations.push(delOp("c" + key), putOp("c" + destination, await read(key)));
            }
        }
        await backing.batch(operations);
        for (const key of moved) metas.delete(key);
        for (const [key, m] of renamed) metas.set(key, m);
    }

    /** @param {string} p */
    function stat(p) {
        const target = abs(p);
        const meta = metas.get(target);
        if (meta === undefined) throw new VirtualFsError("ENOENT", "stat", target);
        return {
            size: meta.kind === "file" ? meta.size : 0,
            mtimeMs: meta.mtimeMs,
            mtime: LuxonDateTime.fromMillis(meta.mtimeMs).toJSDate(),
            isFile: () => meta.kind === "file",
            isDirectory: () => meta.kind !== "file",
        };
    }

    /**
     * The IndexedDB name of the Level database in directory `p`, making the directory
     * a mount on first use. Synchronous, because opening a Level database is.
     * @param {string} p
     * @returns {string}
     */
    function levelNameFor(p) {
        const target = abs(p);
        const meta = metas.get(target);
        if (meta?.kind === "level") return meta.name;
        /** @type {Meta} */
        const mount = { kind: "level", name: "vy-level-" + randomLetters(16), mtimeMs: clock.now() };
        metas.set(target, mount);
        for (let dir = path.dirname(target); !metas.has(dir); dir = path.dirname(dir)) {
            metas.set(dir, { kind: "dir", mtimeMs: clock.now() });
        }
        pending = pending.then(() => backing.batch(subtreeUp(target).map((key) => putMeta(key, metas.get(key) ?? mount))));
        return mount.name;
    }
    /** @param {string} target */
    const subtreeUp = (target) => {
        /** @type {Array<string>} */
        const keys = [];
        for (let dir = target; dir !== "/"; dir = path.dirname(dir)) keys.push(dir);
        return keys;
    };
    let pending = Promise.resolve();
    const settled = async () => { await pending; };

    const promises = {
        /** @param {string} p @param {string} [encoding] */
        readFile: async (p, encoding) => {
            const bytes = await (settled().then(() => read(abs(p))));
            return encoding === undefined ? bytes : decoder.decode(bytes);
        },
        /** @param {string} p @param {unknown} data */
        writeFile: async (p, data) => { await settled(); await write(p, toBytes(data), false); },
        /** @param {string} p @param {unknown} data */
        appendFile: async (p, data) => { await settled(); await write(p, toBytes(data), true); },
        mkdir: async (/** @type {string} */ p, /** @type {{ recursive?: boolean }} */ options) => { await settled(); return mkdir(p, options); },
        stat: async (/** @type {string} */ p) => { await settled(); return stat(p); },
        /** A handle that syncs: a write is in IndexedDB once its batch has resolved. */
        open: async (/** @type {string} */ p) => { await settled(); stat(p); return { sync: settled, close: async () => {} }; },
        readdir: async (/** @type {string} */ p) => {
            const target = abs(p);
            if (!metas.has(target)) throw new VirtualFsError("ENOENT", "scandir", target);
            return children(target).map((k) => path.basename(k)).sort();
        },
        unlink: async (/** @type {string} */ p) => {
            const meta = metas.get(abs(p));
            if (meta !== undefined && meta.kind !== "file") throw new VirtualFsError("EISDIR", "unlink", abs(p));
            await rm(p);
        },
        rename: async (/** @type {string} */ from, /** @type {string} */ to) => { await settled(); await rename(from, to); },
        copyFile: async (/** @type {string} */ from, /** @type {string} */ to) => { await write(to, await read(abs(from)), false); },
        rm: async (/** @type {string} */ p, /** @type {{ recursive?: boolean, force?: boolean }} */ options) => { await settled(); await rm(p, options); },
        mkdtemp: async (/** @type {string} */ prefix) => {
            const target = prefix + randomLetters(6);
            await mkdir(target);
            return target;
        },
    };

    return {
        promises,
        levelNameFor,
        /** @param {string} p */
        createReadStream: (p) => ({ path: abs(p), bytes: () => read(abs(p)) }),
        settled,
    };
}

/**
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {Uint8Array}
 */
function concat(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}

/** @typedef {Awaited<ReturnType<typeof makeVirtualFs>>} VirtualFs */

module.exports = {
    VirtualFsError,
    makeVirtualFs,
};
