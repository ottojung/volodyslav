/**
 * `pino` for the browser build: log lines go to the worker's console.
 * The browser runtime never sets up file logging, so only the shape is needed.
 *
 * Each line is written as one string, its fields turned into text and cut at
 * `MAX_LINE_CHARACTERS`, never as the objects themselves: a console keeps the arguments
 * of its messages alive while an inspector is attached (DevTools, or a test driver that
 * reads the console), so a logged error that held bytes, or a large result, would stay
 * in memory for as long as the page runs.
 */

const LEVELS = ["debug", "info", "warn", "error"];

/** A logged line is cut after this many characters. */
const MAX_LINE_CHARACTERS = 4000;

/**
 * A field's value as JSON can hold it: an error by its name, message, stack and cause,
 * a big integer as text, bytes by their length.
 * @param {string} _key
 * @param {unknown} value
 * @returns {unknown}
 */
function plain(_key, value) {
    if (value instanceof Error) {
        return { ...value, name: value.name, message: value.message, stack: value.stack, cause: Reflect.get(value, "cause") };
    }
    if (typeof value === "bigint") return value.toString();
    if (value instanceof Uint8Array) return `<${value.byteLength} bytes>`;
    if (value instanceof ArrayBuffer) return `<${value.byteLength} bytes>`;
    return value;
}

/**
 * The text of a log line's fields.
 * @param {unknown} obj
 * @returns {string}
 */
function fieldsText(obj) {
    if (typeof obj === "string") return obj;
    try {
        return JSON.stringify(obj, plain) ?? String(obj);
    } catch {
        return String(obj);
    }
}

/**
 * @param {unknown} obj
 * @param {string | undefined} msg
 * @returns {string}
 */
function lineText(obj, msg) {
    const line = msg === undefined ? fieldsText(obj) : msg + " " + fieldsText(obj);
    return line.length > MAX_LINE_CHARACTERS ? line.slice(0, MAX_LINE_CHARACTERS) + "…" : line;
}

/**
 * @param {{ level?: string }} [options]
 */
function pino(options) {
    const threshold = Math.max(0, LEVELS.indexOf(options?.level ?? "info"));
    /** @param {string} level */
    const at = (level) => (/** @type {unknown} */ obj, /** @type {string | undefined} */ msg) => {
        if (LEVELS.indexOf(level) < threshold) return;
        const line = lineText(obj, msg);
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
