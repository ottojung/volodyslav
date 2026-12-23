/**
 * The part of Node's `path` module the engine uses, for POSIX paths, in plain
 * JavaScript, so the engine runs in a browser (`docs/specs/skrynia-browser-runtime.md`).
 *
 * The browser build resolves `path` to this module. Every path in the browser is a
 * virtual path under the working directory (`./virtual_fs.js`), so only POSIX
 * semantics are needed.
 */

/** The current directory every relative path resolves against. */
const ROOT = "/";

/**
 * @param {string} path
 * @returns {string}
 */
function normalize(path) {
    if (path === "") return ".";
    const absolute = path.startsWith("/");
    /** @type {Array<string>} */
    const parts = [];
    for (const part of path.split("/")) {
        if (part === "" || part === ".") continue;
        if (part === "..") {
            if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
            else if (!absolute) parts.push("..");
            continue;
        }
        parts.push(part);
    }
    const body = parts.join("/");
    if (absolute) return "/" + body;
    return body === "" ? "." : body;
}

/**
 * @param {...string} parts
 * @returns {string}
 */
function join(...parts) {
    const joined = parts.filter((p) => p !== "").join("/");
    return normalize(joined);
}

/**
 * @param {...string} parts
 * @returns {string}
 */
function resolve(...parts) {
    let resolved = "";
    for (let i = parts.length - 1; i >= 0 && !resolved.startsWith("/"); i -= 1) {
        const part = parts[i];
        if (part === undefined || part === "") continue;
        resolved = resolved === "" ? part : part + "/" + resolved;
    }
    if (!resolved.startsWith("/")) resolved = ROOT + resolved;
    const normal = normalize(resolved);
    return normal.length > 1 && normal.endsWith("/") ? normal.slice(0, -1) : normal;
}

/**
 * @param {string} path
 * @returns {boolean}
 */
function isAbsolute(path) {
    return path.startsWith("/");
}

/**
 * @param {string} path
 * @returns {string}
 */
function dirname(path) {
    const normal = normalize(path);
    const index = normal.lastIndexOf("/");
    if (index < 0) return ".";
    if (index === 0) return "/";
    return normal.slice(0, index);
}

/**
 * @param {string} path
 * @param {string} [suffix]
 * @returns {string}
 */
function basename(path, suffix) {
    const trimmed = path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/, "") : path;
    const index = trimmed.lastIndexOf("/");
    const base = index < 0 ? trimmed : trimmed.slice(index + 1);
    if (suffix !== undefined && suffix !== base && base.endsWith(suffix)) {
        return base.slice(0, base.length - suffix.length);
    }
    return base;
}

/**
 * @param {string} path
 * @returns {string}
 */
function extname(path) {
    const base = basename(path);
    const index = base.lastIndexOf(".");
    if (index <= 0) return "";
    return base.slice(index);
}

/**
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
function relative(from, to) {
    const a = resolve(from).split("/").filter((p) => p !== "");
    const b = resolve(to).split("/").filter((p) => p !== "");
    let common = 0;
    while (common < a.length && common < b.length && a[common] === b[common]) common += 1;
    const up = a.slice(common).map(() => "..");
    return [...up, ...b.slice(common)].join("/");
}

const posix = { normalize, join, resolve, isAbsolute, dirname, basename, extname, relative, sep: "/", delimiter: ":" };

module.exports = { ...posix, posix };
