/**
 * `multer` for the browser build: the page hands over form parts already split, so
 * this only puts them where multer would (`req.file`, `req.files`, `req.body`).
 * Files are held in memory, as with multer's memory storage.
 */

const { Buffer } = require("buffer");

/**
 * @typedef {object} UploadedFile
 * @property {string} fieldname
 * @property {string} originalname
 * @property {string} mimetype
 * @property {number} size
 * @property {Buffer} buffer
 */

/**
 * @typedef {object} FormRequest
 * @property {Array<import('./express').BridgeFormPart> | undefined} form
 * @property {unknown} body
 * @property {UploadedFile | undefined} [file]
 * @property {unknown} [files]
 */

/**
 * @param {FormRequest} req
 * @returns {{ files: Array<UploadedFile>, fields: Record<string, string> }}
 */
function split(req) {
    /** @type {Array<UploadedFile>} */
    const files = [];
    /** @type {Record<string, string>} */
    const fields = {};
    for (const part of req.form ?? []) {
        if (part.file !== undefined) {
            files.push({
                fieldname: part.name,
                originalname: part.file.filename,
                mimetype: part.file.type,
                size: part.file.bytes.length,
                buffer: Buffer.from(part.file.bytes),
            });
        } else {
            fields[part.name] = part.value ?? "";
        }
    }
    return { files, fields };
}

/**
 * @param {FormRequest} req
 * @param {Record<string, string>} fields
 */
function setFields(req, fields) {
    req.body = { ...(typeof req.body === "object" && req.body !== null ? req.body : {}), ...fields };
}

/** @typedef {(error?: unknown) => void} Next */

function multer() {
    return {
        /** @param {string} name */
        single: (name) => (/** @type {FormRequest} */ req, /** @type {unknown} */ _res, /** @type {Next} */ next) => {
            const { files, fields } = split(req);
            req.file = files.find((f) => f.fieldname === name);
            setFields(req, fields);
            next();
        },
        /** @param {string} name */
        array: (name) => (/** @type {FormRequest} */ req, /** @type {unknown} */ _res, /** @type {Next} */ next) => {
            const { files, fields } = split(req);
            req.files = files.filter((f) => f.fieldname === name);
            setFields(req, fields);
            next();
        },
        /** @param {Array<{ name: string }>} specs */
        fields: (specs) => (/** @type {FormRequest} */ req, /** @type {unknown} */ _res, /** @type {Next} */ next) => {
            const { files, fields } = split(req);
            /** @type {Record<string, Array<UploadedFile>>} */
            const byField = {};
            for (const spec of specs) byField[spec.name] = files.filter((f) => f.fieldname === spec.name);
            req.files = byField;
            setFields(req, fields);
            next();
        },
        any: () => (/** @type {FormRequest} */ req, /** @type {unknown} */ _res, /** @type {Next} */ next) => {
            const { files, fields } = split(req);
            req.files = files;
            setFields(req, fields);
            next();
        },
        none: () => (/** @type {FormRequest} */ req, /** @type {unknown} */ _res, /** @type {Next} */ next) => {
            setFields(req, split(req).fields);
            next();
        },
    };
}

multer.memoryStorage = () => ({ kind: "memory" });

module.exports = multer;
