/**
 * `pino` for the browser build: log lines go to the worker's console.
 * The browser runtime never sets up file logging, so only the shape is needed.
 */

const LEVELS = ["debug", "info", "warn", "error"];

/**
 * @param {{ level?: string }} [options]
 */
function pino(options) {
    const threshold = Math.max(0, LEVELS.indexOf(options?.level ?? "info"));
    /** @param {string} level */
    const at = (level) => (/** @type {unknown} */ obj, /** @type {string | undefined} */ msg) => {
        if (LEVELS.indexOf(level) < threshold) return;
        const line = msg === undefined ? obj : [msg, obj];
        if (level === "error") globalThis.console.error(line);
        else if (level === "warn") globalThis.console.warn(line);
        else globalThis.console.log(line);
    };
    const logger = {
        level: options?.level ?? "info",
        debug: at("debug"),
        info: at("info"),
        warn: at("warn"),
        error: at("error"),
        fatal: at("error"),
        trace: at("debug"),
        child: () => logger,
        flush: () => undefined,
    };
    return logger;
}

pino.default = pino;
pino.destination = () => ({ write: () => true });
pino.transport = () => ({ write: () => true });
pino.multistream = () => ({ write: () => true });
pino.stdSerializers = {};

module.exports = pino;
