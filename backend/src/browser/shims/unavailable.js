/**
 * Node modules that do not exist in the browser (`os`, `child_process`, `util`): the
 * few functions the engine's modules name, so they load, with the ones that need a
 * process failing when called. Nothing the browser runtime runs calls those.
 */

class UnavailableInBrowserError extends Error {
    /** @param {string} what */
    constructor(what) {
        super(`${what} is not available in the browser`);
        this.name = "UnavailableInBrowserError";
    }
}

/** @param {string} what */
const unavailable = (what) => () => { throw new UnavailableInBrowserError(what); };

module.exports = {
    UnavailableInBrowserError,
    // os
    tmpdir: () => "/tmp",
    hostname: () => "browser",
    platform: () => "browser",
    EOL: "\n",
    // child_process
    execFile: unavailable("running a program"),
    spawn: unavailable("running a program"),
    exec: unavailable("running a program"),
    // util
    /** @param {Function} fn */
    promisify: (fn) => unavailable("promisify of " + fn.name),
    /** @param {unknown} value */
    inspect: (value) => String(value),
};
