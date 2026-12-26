/**
 * What a drop pass reads of a browser database's value rows to decide which values it
 * may drop (`docs/specs/skrynia-local-storage-limit.md`, "What gets dropped, and
 * when"): the rows naming each blob, and each replica's identifier map.
 *
 * Reading either means scanning every `values` row or loading a whole identifier map,
 * so one index serves a whole pass: it reads each once, and again only after some
 * write to a `values` row or a replica's `global` row since
 * (`BrowserStorage.valueIndexWriteCount`). The pass's own drops delete blob rows and
 * replace Journal rows, which move nothing here, so a pass that meets no other write
 * scans once. Every method is called under the exclusive lock, so what it answers is
 * what the database holds at that step.
 */

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/stored_bytes_open').BrowserStorage} BrowserStorage */
/** @typedef {import('../database/value_blob_rows').BlobNamingRow} BlobNamingRow */
/** @typedef {import('../database/types').NodeKeyString} NodeKeyString */

/**
 * @typedef {object} BlobIndex
 * @property {(storage: BrowserStorage) => Promise<Map<string, Array<BlobNamingRow>>>} rowsByBlob - Every stub row, by the blob it names.
 * @property {(db: RootDatabase, storage: BrowserStorage, sha256: string) => Promise<Array<BlobNamingRow>>} rowsNaming - The rows naming one blob.
 * @property {(db: RootDatabase, storage: BrowserStorage, replica: 'x' | 'y') => Promise<Map<string, NodeKeyString>>} idToKey - A replica's identifier map.
 */

/**
 * A new index, which has read nothing yet.
 * @returns {BlobIndex}
 */
function makeBlobIndex() {
    /** @type {number | undefined} */
    let readAt = undefined;
    /** @type {Map<string, Array<BlobNamingRow>> | undefined} */
    let byBlob = undefined;
    /** @type {Map<string, Map<string, NodeKeyString>>} */
    let lookups = new Map();

    /** @param {BrowserStorage} storage */
    const forgetIfWritten = (storage) => {
        const now = storage.valueIndexWriteCount();
        if (now === readAt) return;
        readAt = now;
        byBlob = undefined;
        lookups = new Map();
    };

    /** @param {BrowserStorage} storage */
    const rowsByBlob = async (storage) => {
        forgetIfWritten(storage);
        if (byBlob === undefined) byBlob = await storage.valueRowsByBlob();
        return byBlob;
    };

    return {
        rowsByBlob,
        async rowsNaming(_db, storage, sha256) {
            return (await rowsByBlob(storage)).get(sha256) ?? [];
        },
        async idToKey(db, storage, replica) {
            forgetIfWritten(storage);
            let idToKey = lookups.get(replica);
            if (idToKey === undefined) {
                idToKey = (await db.loadIdentifierLookupForReplica(replica)).idToKey;
                lookups.set(replica, idToKey);
            }
            return idToKey;
        },
    };
}

module.exports = {
    makeBlobIndex,
};
