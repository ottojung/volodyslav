/**
 * The rows of a browser database that name blobs, and the blob rows themselves, read
 * and written raw (`docs/specs/skrynia-local-storage-limit.md`, "Where the bytes live
 * locally", "Dropping: upload first, then drop", "Fetching without holding the graph
 * lock").
 *
 * A blob is **dropped** exactly when a stub names it and its `blobs` row is absent.
 * Nothing else records the drop: the write path never stores a stub without its blob
 * (`stored_bytes_hook.js`), and the only deletes of a blob a stub still names are
 * `deleteLocalBlob`, called by the drop step after the bytes are confirmed in the cache
 * folder, and never while a damaged stub row that shows no hash is known, nor of a blob
 * a damaged stub row shows the hash of (`BrowserStorage.deleteLocalBlob`).
 * A blob row is at least 4 KiB, so the count records its size and deleting it subtracts
 * exactly what it held; putting it back adds it again.
 */

const crypto = require('crypto');
const { VALUES_ROW_PREFIXES, BLOBS_SUBLEVEL_NAME, VALUE_BLOB_THRESHOLD_BYTES, valueStubOfText } = require('./value_blobs');
const { storedText } = require('./stored_bytes');
const { rawRows } = require('./stored_bytes_recount');

/** @typedef {import('./types').RootLevelType} RootLevelType */
/** @typedef {import('./value_blobs').ValueStub} ValueStub */

/** @typedef {'x' | 'y' | 'sync_staging'} BlobNamespace */

/**
 * The namespaces whose `values` rows may be stubs, in the order of `VALUES_ROW_PREFIXES`.
 * @type {ReadonlyArray<BlobNamespace>}
 */
const NAMESPACES = Object.freeze(['x', 'y', 'sync_staging']);

/**
 * One `values` row that is a stub naming a blob.
 * @typedef {object} BlobNamingRow
 * @property {BlobNamespace} namespace
 * @property {string} identifier - The row's node identifier.
 * @property {ValueStub} stub
 */

class BlobRowError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'BlobRowError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is BlobRowError}
 */
function isBlobRowError(object) {
    return object instanceof BlobRowError;
}

/**
 * The raw key of the `values` row of `identifier` in `namespace`.
 * @param {BlobNamespace} namespace
 * @param {string} identifier
 * @returns {string}
 */
function valuesRowKey(namespace, identifier) {
    return '!' + namespace + '!!values!' + identifier;
}

/**
 * The text every stub row starts with, exactly as `valueStubText` writes it. A row under
 * the blob threshold that starts with it and does not parse as a stub is taken for a
 * damaged stub. Nothing else about a row counts: a value that holds a key named `stub`
 * anywhere is an ordinary value, since this layer knows nothing of value shapes.
 */
const STUB_TEXT_PREFIX = '{"stub":1,"sha256":"';

/**
 * The hash a damaged stub row still shows whole right after `STUB_TEXT_PREFIX`, ended
 * by its closing quote or by the end of the text, or `undefined` when none can be read
 * there: only then may the row name any blob.
 * @param {string} text
 * @returns {string | undefined}
 */
function readableStubHash(text) {
    const match = /^([0-9a-f]{64})(?:"|$)/.exec(text.slice(STUB_TEXT_PREFIX.length));
    return match === null ? undefined : match[1];
}

/**
 * Told the raw key of a damaged stub row (`stubRows`), with the hash it still shows
 * whole after the stub prefix, or `undefined` when none can be read.
 * @typedef {(rawKey: string, sha256: string | undefined) => void} OnDamagedRow
 */

/**
 * The namespace and node identifier of the `values` row at raw key `rawKey`, or
 * `undefined` when it is not one.
 * @param {string} rawKey
 * @returns {{ namespace: BlobNamespace, identifier: string } | undefined}
 */
function valuesRowOfKey(rawKey) {
    for (let index = 0; index < VALUES_ROW_PREFIXES.length; index += 1) {
        const prefix = VALUES_ROW_PREFIXES[index];
        const namespace = NAMESPACES[index];
        if (prefix !== undefined && namespace !== undefined && rawKey.startsWith(prefix)) {
            return { namespace, identifier: rawKey.slice(prefix.length) };
        }
    }
    return undefined;
}

/**
 * Every stub row of both replicas and the staging namespace. A row that starts like a
 * stub (`STUB_TEXT_PREFIX`) but does not parse as one is damaged: it is not yielded,
 * and `onDamaged`, when given, is told its raw key and the hash it still shows, if any.
 * @param {RootLevelType} db
 * @param {OnDamagedRow} [onDamaged]
 * @returns {AsyncIterable<BlobNamingRow>}
 */
async function* stubRows(db, onDamaged) {
    for (let index = 0; index < VALUES_ROW_PREFIXES.length; index += 1) {
        const prefix = VALUES_ROW_PREFIXES[index];
        const namespace = NAMESPACES[index];
        if (prefix === undefined || namespace === undefined) continue;
        const upper = prefix.slice(0, -1) + '"';
        for await (const [key, value] of rawRows(db, { gte: prefix, lt: upper })) {
            if (value.byteLength >= VALUE_BLOB_THRESHOLD_BYTES) continue;
            const text = storedText(value);
            const stub = valueStubOfText(text);
            if (stub !== undefined) {
                yield { namespace, identifier: key.slice(prefix.length), stub };
            } else if (onDamaged !== undefined && text.startsWith(STUB_TEXT_PREFIX)) {
                onDamaged(key, readableStubHash(text));
            }
        }
    }
}

/**
 * The rows that name the blob of hash `sha256`.
 * @param {RootLevelType} db
 * @param {string} sha256
 * @returns {Promise<Array<BlobNamingRow>>}
 */
async function valueRowsNamingBlob(db, sha256) {
    /** @type {Array<BlobNamingRow>} */
    const rows = [];
    for await (const row of stubRows(db)) {
        if (row.stub.sha256 === sha256) rows.push(row);
    }
    return rows;
}

/**
 * Every row that is a stub, grouped by the blob it names, in one scan.
 * @param {RootLevelType} db
 * @returns {Promise<Map<string, Array<BlobNamingRow>>>}
 */
async function valueRowsByBlob(db) {
    /** @type {Map<string, Array<BlobNamingRow>>} */
    const byBlob = new Map();
    for await (const row of stubRows(db)) {
        const rows = byBlob.get(row.stub.sha256);
        if (rows === undefined) byBlob.set(row.stub.sha256, [row]);
        else rows.push(row);
    }
    return byBlob;
}

/**
 * Every blob some stub names, with the size the stub gives, whether or not its bytes
 * are stored locally. `onDamaged`, when given, is told of every damaged stub row
 * (`stubRows`).
 * @param {RootLevelType} db
 * @param {OnDamagedRow} [onDamaged]
 * @returns {Promise<Map<string, number>>}
 */
async function namedValueBlobs(db, onDamaged) {
    /** @type {Map<string, number>} */
    const named = new Map();
    for await (const row of stubRows(db, onDamaged)) named.set(row.stub.sha256, row.stub.bytes);
    return named;
}

/**
 * @param {string} sha256
 * @returns {string}
 */
function blobKey(sha256) {
    return '!' + BLOBS_SUBLEVEL_NAME + '!' + sha256;
}

/**
 * The stored text of the blob of hash `sha256`, or `undefined` when it is not stored.
 * @param {RootLevelType} db
 * @param {string} sha256
 * @returns {Promise<string | undefined>}
 */
async function readLocalBlob(db, sha256) {
    const key = blobKey(sha256);
    for await (const [found, value] of rawRows(db, { gte: key, lte: key })) {
        if (found === key) return storedText(value);
    }
    return undefined;
}

/**
 * Delete the blob row of hash `sha256` in one batch. The caller holds the exclusive
 * lock and has confirmed the bytes in the cache folder.
 * @param {RootLevelType} db
 * @param {string} sha256
 * @returns {Promise<void>}
 */
async function deleteLocalBlob(db, sha256) {
    await Reflect.apply(db.batch, db, [[{ type: 'del', key: blobKey(sha256), keyEncoding: 'utf8' }], { keyEncoding: 'utf8' }]);
}

/**
 * Put back the blob row of hash `sha256`, after checking that `text` hashes to it.
 * @param {RootLevelType} db
 * @param {string} sha256
 * @param {string} text - The row's stored text.
 * @returns {Promise<void>}
 */
async function restoreLocalBlob(db, sha256, text) {
    if (crypto.createHash('sha256').update(text, 'utf8').digest('hex') !== sha256) {
        throw new BlobRowError(`bytes put back as blob ${sha256} do not hash to it`);
    }
    await Reflect.apply(db.batch, db, [[{
        type: 'put', key: blobKey(sha256), value: text, keyEncoding: 'utf8', valueEncoding: 'utf8',
    }], { keyEncoding: 'utf8' }]);
}

/**
 * The hash a stub would name for a row holding `value`: the SHA-256 of the text the
 * `values` sublevel stores for it, which is its JSON.
 * @param {unknown} value
 * @returns {string}
 */
function storedValueHash(value) {
    return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

module.exports = {
    deleteLocalBlob,
    storedValueHash,
    isBlobRowError,
    namedValueBlobs,
    readLocalBlob,
    restoreLocalBlob,
    stubRows,
    valueRowsByBlob,
    valueRowsNamingBlob,
    valuesRowKey,
    valuesRowOfKey,
};
