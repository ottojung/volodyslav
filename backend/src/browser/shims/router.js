/**
 * Express-style routing for the browser build's `express` (`./express.js`).
 *
 * Paths follow Express 5: `:name` parameters and `*name` wildcards. Handlers run in
 * order; a handler with four parameters handles errors; a mounted router sees the
 * path below its mount point.
 */

/** @typedef {(...args: Array<unknown>) => unknown} Handler */
/** @typedef {{ method: string | undefined, pattern: string, prefix: boolean, handlers: Array<Handler | Router> }} Layer */

/**
 * @typedef {object} RoutedResponse
 * @property {boolean} finished
 * @property {(listener: () => void) => void} onFinish
 */

/**
 * @param {string} pattern
 * @param {string} pathname
 * @param {boolean} prefix
 * @returns {{ params: Record<string, string>, rest: string } | undefined}
 */
function match(pattern, pathname, prefix) {
    const want = pattern.split("/").filter((p) => p !== "");
    const have = pathname.split("/").filter((p) => p !== "");
    /** @type {Record<string, string>} */
    const params = {};
    for (let i = 0; i < want.length; i += 1) {
        const w = want[i] ?? "";
        if (w.startsWith("*")) {
            if (i >= have.length) return undefined;
            params[w.slice(1)] = have.slice(i).map(decodeURIComponent).join("/");
            return { params, rest: "/" };
        }
        const h = have[i];
        if (h === undefined) return undefined;
        if (w.startsWith(":")) params[w.slice(1)] = decodeURIComponent(h);
        else if (w !== h) return undefined;
    }
    if (!prefix && have.length !== want.length) return undefined;
    return { params, rest: "/" + have.slice(want.length).join("/") };
}

const STOP = Symbol("stop");

/**
 * @param {unknown} value
 * @returns {value is Handler | Router}
 */
function isHandler(value) {
    return typeof value === "function" || value instanceof Router;
}

class Router {
    constructor() {
        /** @type {Array<Layer>} */
        this.layers = [];
    }

    /**
     * @param {string | undefined} method
     * @param {Array<unknown>} args
     * @returns {Router}
     */
    add(method, args) {
        const first = args[0];
        const pattern = typeof first === "string" ? first : "/";
        const handlers = (typeof first === "string" ? args.slice(1) : args).filter(isHandler);
        this.layers.push({ method, pattern, prefix: method === undefined, handlers });
        return this;
    }

    /** @param {...unknown} args */
    use(...args) { return this.add(undefined, args); }
    /** @param {...unknown} args */
    get(...args) { return this.add("GET", args); }
    /** @param {...unknown} args */
    post(...args) { return this.add("POST", args); }
    /** @param {...unknown} args */
    put(...args) { return this.add("PUT", args); }
    /** @param {...unknown} args */
    delete(...args) { return this.add("DELETE", args); }
    /** @param {...unknown} args */
    patch(...args) { return this.add("PATCH", args); }

    /**
     * Run the layers on a request. Answers the error left over, `undefined` when no
     * layer answered, or `STOP` once the response is finished.
     * @param {{ path: string, method: string, params: Record<string, string> }} req
     * @param {RoutedResponse} res
     * @param {unknown} [initialError]
     * @returns {Promise<unknown>}
     */
    async dispatch(req, res, initialError) {
        const basePath = req.path;
        const baseParams = req.params;
        let error = initialError;
        try {
            for (const layer of this.layers) {
                if (layer.method !== undefined && (layer.method !== req.method || error !== undefined)) continue;
                const found = match(layer.pattern, basePath, layer.prefix);
                if (found === undefined) continue;
                req.params = { ...baseParams, ...found.params };
                req.path = layer.prefix ? found.rest : basePath;
                for (const handler of layer.handlers) {
                    error = await runHandler(handler, error, req, res);
                    if (error === STOP || res.finished) return STOP;
                }
                req.path = basePath;
                req.params = baseParams;
            }
            return error;
        } finally {
            req.path = basePath;
            req.params = baseParams;
        }
    }
}

/**
 * Run one handler; answer the error to pass on, `undefined` to go on, or `STOP`.
 * @param {Handler | Router} handler
 * @param {unknown} error
 * @param {{ path: string, method: string, params: Record<string, string> }} req
 * @param {RoutedResponse} res
 * @returns {Promise<unknown>}
 */
function runHandler(handler, error, req, res) {
    if (handler instanceof Router) {
        return error === undefined ? handler.dispatch(req, res) : Promise.resolve(error);
    }
    const isErrorHandler = handler.length === 4;
    if ((error !== undefined) !== isErrorHandler) return Promise.resolve(error);
    return new Promise((resolve) => {
        /** @param {unknown} [nextError] */
        const next = (nextError) => resolve(nextError === "route" ? undefined : nextError);
        res.onFinish(() => resolve(STOP));
        try {
            const result = isErrorHandler ? handler(error, req, res, next) : handler(req, res, next);
            Promise.resolve(result).then(() => { if (res.finished) resolve(STOP); }, resolve);
        } catch (thrown) {
            resolve(thrown);
        }
    });
}

module.exports = { Router, STOP, match };
