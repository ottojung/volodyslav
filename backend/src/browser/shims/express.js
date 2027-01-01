/**
 * `express` for the browser build: the part of its API the routes use, answering
 * requests the page hands over instead of a socket
 * (`docs/specs/skrynia-browser-runtime.md`, "Screens to engine").
 *
 * `express().handle(request)` runs one request through the app and answers the
 * response as bytes.
 */

const path = require("path");
const fs = require("./fs");
const { Router, STOP } = require("./router");

/**
 * @typedef {object} BridgeFormPart
 * @property {string} name
 * @property {string} [value]
 * @property {{ bytes: Uint8Array, filename: string, type: string }} [file]
 */

/**
 * @typedef {object} BridgeRequest
 * @property {string} method
 * @property {string} url - Path and query, such as `/api/entries?page=2`.
 * @property {Record<string, string>} headers - Lower-case names.
 * @property {Uint8Array} [body]
 * @property {Array<BridgeFormPart>} [form]
 */

/**
 * @typedef {object} BridgeResponse
 * @property {number} status
 * @property {Record<string, string>} headers
 * @property {Uint8Array} body
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const TYPES = {
    ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
    ".svg": "image/svg+xml", ".webm": "audio/webm", ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
    ".ogg": "audio/ogg", ".mp4": "video/mp4", ".txt": "text/plain",
};

/** @param {string} file */
function typeOf(file) {
    const ext = path.extname(file).toLowerCase();
    return Object.entries(TYPES).find(([e]) => e === ext)?.[1] ?? "application/octet-stream";
}

/** @param {BridgeRequest} request */
function makeRequest(request) {
    const url = new URL(request.url, "http://volodyslav.invalid");
    /** @type {Record<string, string>} */
    const query = {};
    for (const [k, v] of url.searchParams) query[k] = v;
    const headers = request.headers;
    /** @type {Record<string, string>} */
    const params = {};
    /** @type {unknown} */
    const body = undefined;
    return {
        method: request.method.toUpperCase(),
        url: request.url,
        originalUrl: request.url,
        // As it came, as Express gives it: the router decodes what it takes from it, so a
        // file name that holds a `%` is decoded once.
        path: url.pathname,
        params,
        query,
        headers,
        body,
        rawBody: request.body,
        form: request.form,
        ip: "127.0.0.1",
        protocol: "http",
        /** @param {string} name */
        get: (name) => headers[name.toLowerCase()],
    };
}

function makeResponse() {
    /** @type {Array<() => void>} */
    const listeners = [];
    const res = {
        statusCode: 200,
        /** @type {Record<string, string>} */
        headers: {},
        /** @type {Uint8Array} */
        body: new Uint8Array(0),
        finished: false,
        get headersSent() { return res.finished; },
        /** @param {() => void} listener */
        onFinish(listener) { if (res.finished) listener(); else listeners.push(listener); },
        /** @param {number} code */
        status(code) { res.statusCode = code; return res; },
        /** @param {string} name @param {string} value */
        setHeader(name, value) { res.headers[name.toLowerCase()] = String(value); return res; },
        /** @param {string} name @param {string} value */
        set(name, value) { return res.setHeader(name, value); },
        /** @param {string} type */
        type(type) { return res.setHeader("content-type", type); },
        /** @param {Uint8Array} bytes */
        finish(bytes) {
            if (res.finished) return res;
            res.body = bytes;
            res.finished = true;
            for (const listener of listeners.splice(0)) listener();
            return res;
        },
        /** @param {unknown} value */
        json(value) {
            res.headers["content-type"] ??= "application/json";
            return res.finish(encoder.encode(JSON.stringify(value)));
        },
        /** @param {unknown} [value] */
        send(value) {
            if (value instanceof Uint8Array) return res.finish(value);
            if (typeof value === "string") {
                res.headers["content-type"] ??= "text/html";
                return res.finish(encoder.encode(value));
            }
            if (value === undefined) return res.finish(new Uint8Array(0));
            return res.json(value);
        },
        /** @param {number} code */
        sendStatus(code) { res.statusCode = code; return res.finish(encoder.encode(String(code))); },
        /** @param {unknown} [value] */
        end(value) { return res.send(value); },
        /** @param {string} file @param {{ root?: string }} [options] */
        async sendFile(file, options) {
            const full = options?.root === undefined ? file : path.join(options.root, file);
            try {
                const bytes = await fs.promises.readFile(full);
                res.headers["content-type"] ??= typeOf(full);
                if (bytes instanceof Uint8Array) res.finish(bytes);
            } catch {
                res.status(404).json({ error: "not found" });
            }
        },
    };
    return res;
}

/** The app: a router that answers handed-over requests. */
class App extends Router {
    /**
     * @param {BridgeRequest} request
     * @returns {Promise<BridgeResponse>}
     */
    async handle(request) {
        const req = makeRequest(request);
        const res = makeResponse();
        const left = await this.dispatch(req, res);
        if (!res.finished) {
            if (left !== undefined && left !== STOP) {
                const message = left instanceof Error ? left.message : String(left);
                res.status(500).json({ success: false, error: message });
            } else {
                res.status(404).json({ error: "not found" });
            }
        }
        return { status: res.statusCode, headers: res.headers, body: res.body };
    }
}

function express() {
    return new App();
}

express.Router = () => new Router();

/**
 * @typedef {object} MiddlewareRequest
 * @property {string} method
 * @property {string} path
 * @property {Record<string, string>} headers
 * @property {unknown} body
 * @property {Uint8Array | undefined} rawBody
 */

/** @typedef {(error?: unknown) => void} Next */

/**
 * JSON bodies.
 * @returns {(req: MiddlewareRequest, res: unknown, next: Next) => void}
 */
function json() {
    return function parseJson(req, _res, next) {
        const type = req.headers["content-type"] ?? "";
        if (req.body === undefined && req.rawBody !== undefined && type.includes("json")) {
            try {
                req.body = JSON.parse(decoder.decode(req.rawBody));
            } catch (error) {
                next(error);
                return;
            }
        }
        next();
    };
}

/**
 * Form bodies.
 * @param {{ extended?: boolean }} [_options]
 * @returns {(req: MiddlewareRequest, res: unknown, next: Next) => void}
 */
function urlencoded(_options) {
    return function parseForm(req, _res, next) {
        const type = req.headers["content-type"] ?? "";
        if (req.body === undefined && req.rawBody !== undefined && type.includes("x-www-form-urlencoded")) {
            /** @type {Record<string, string>} */
            const body = {};
            for (const [k, v] of new URLSearchParams(decoder.decode(req.rawBody))) body[k] = v;
            req.body = body;
        }
        next();
    };
}

/**
 * @param {string} requestPath
 * @returns {string | undefined} - `undefined` for a path that is not valid percent-encoding.
 */
function decodedPath(requestPath) {
    try {
        return decodeURIComponent(requestPath);
    } catch {
        return undefined;
    }
}

/**
 * Files under `root` in the browser's file system.
 * @param {string} root
 * @returns {(req: MiddlewareRequest, res: ReturnType<typeof makeResponse>, next: Next) => Promise<void>}
 */
function serveStatic(root) {
    return async function serveFile(req, res, next) {
        if (req.method !== "GET" && req.method !== "HEAD") { next(); return; }
        const named = decodedPath(req.path);
        if (named === undefined) { next(); return; }
        const file = path.join(root, named);
        if (!file.startsWith(path.resolve(root))) { next(); return; }
        try {
            const stats = await fs.promises.stat(file);
            if (!stats.isFile()) { next(); return; }
        } catch {
            next();
            return;
        }
        await res.sendFile(file);
    };
}

express.json = json;
express.urlencoded = urlencoded;
express.static = serveStatic;

module.exports = express;
