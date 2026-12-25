/**
 * `fs` for the browser build: forwards to the virtual file system the engine worker
 * installs at start (`../virtual_fs.js`). Until it is installed, every call fails.
 */

/** @typedef {import('../virtual_fs').VirtualFs} VirtualFs */

/** @type {{ current: VirtualFs | undefined }} */
const holder = { current: undefined };

/** @returns {VirtualFs} */
function current() {
    if (holder.current === undefined) throw new Error("the browser file system is not open yet");
    return holder.current;
}

const promises = {
    /** @param {string} p @param {string} [encoding] */
    readFile: (p, encoding) => current().promises.readFile(p, encoding),
    /** @param {string} p @param {unknown} data */
    writeFile: (p, data) => current().promises.writeFile(p, data),
    /** @param {string} p @param {unknown} data */
    appendFile: (p, data) => current().promises.appendFile(p, data),
    /** @param {string} p @param {{ recursive?: boolean }} [options] */
    mkdir: (p, options) => current().promises.mkdir(p, options ?? {}),
    /** @param {string} p */
    stat: (p) => current().promises.stat(p),
    /** @param {string} p @param {string} [_flags] */
    open: (p, _flags) => current().promises.open(p),
    /** @param {string} p */
    readdir: (p) => current().promises.readdir(p),
    /** @param {string} p */
    unlink: (p) => current().promises.unlink(p),
    /** @param {string} from @param {string} to */
    rename: (from, to) => current().promises.rename(from, to),
    /** @param {string} from @param {string} to */
    copyFile: (from, to) => current().promises.copyFile(from, to),
    /** @param {string} p @param {{ recursive?: boolean, force?: boolean }} [options] */
    rm: (p, options) => current().promises.rm(p, options ?? {}),
    /** @param {string} prefix */
    mkdtemp: (prefix) => current().promises.mkdtemp(prefix),
};

module.exports = {
    holder,
    promises,
    /** @param {string} p */
    createReadStream: (p) => current().createReadStream(p),
};
