/**
 * The transport's local bookkeeping, in its own Level database beside the Volodyslav
 * database (a directory in Node, an IndexedDB database in browsers).
 *
 * It holds the transport settings, the last published state and the expanded layout
 * of every author it names, the publish outbox, the last state seen from every peer,
 * the cached writer of every device folder, and garbage-collection candidates. None
 * of it is Journal state, and none of it is in the Volodyslav database.
 */

const { fromBase64Url, toBase64Url } = require("./bytes");
const { parseTransportSettings, serializeTransportSettings } = require("./settings");

/** @typedef {import('./settings').TransportSettings} TransportSettings */
/** @typedef {import('./plan').AuthorLayout} AuthorLayout */

/**
 * The part of the abstract-level API this store uses.
 * @typedef {object} LocalLevel
 * @property {(key: string) => Promise<unknown>} get
 * @property {(key: string, value: unknown) => Promise<void>} put
 * @property {(key: string) => Promise<void>} del
 * @property {(operations: Array<{ type: 'put', key: string, value: unknown } | { type: 'del', key: string }>) => Promise<void>} batch
 * @property {(options: { gte: string, lt: string }) => AsyncIterable<[string, unknown]>} iterator
 * @property {() => Promise<void>} close
 */

/**
 * The last state this device published, as it confirmed it.
 * @typedef {object} PublishedRecord
 * @property {string} stateText
 * @property {string} sha
 * @property {number} counter
 * @property {Record<string, AuthorLayout>} layouts
 */

/**
 * A publish decided under the engine's lock and not yet confirmed in the store.
 * @typedef {object} OutboxRecord
 * @property {string} stateText
 * @property {string} sha
 * @property {Array<string>} objects - Names of objects still to upload.
 * @property {Record<string, AuthorLayout>} layouts
 * @property {Array<string>} replaced - Names the new layouts no longer reference.
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Layouts are written by this module only; reading checks the outer shape and keeps
 * the inner one as written.
 * @param {unknown} value
 * @returns {Record<string, AuthorLayout>}
 */
function layoutsOf(value) {
    /** @type {Record<string, AuthorLayout>} */
    const out = {};
    if (!isRecord(value)) return out;
    for (const [author, layout] of Object.entries(value)) {
        if (!isRecord(layout)) continue;
        const pages = layout["pages"];
        const sealed = layout["sealed"];
        const tail = layout["tail"];
        if (!Array.isArray(pages) || !Array.isArray(sealed) || !Array.isArray(tail)) continue;
        out[author] = { pages, sealed, tail };
    }
    return out;
}

/**
 * @param {string} key
 * @param {unknown} value
 * @returns {{ type: 'put', key: string, value: unknown }}
 */
function putOp(key, value) {
    return { type: "put", key, value };
}

/**
 * @param {string} key
 * @returns {{ type: 'del', key: string }}
 */
function delOp(key) {
    return { type: "del", key };
}

/**
 * @param {LocalLevel} level
 */
function makeLocalStore(level) {
    /**
     * @param {string} key
     * @returns {Promise<unknown>}
     */
    const read = async (key) => {
        try {
            return await level.get(key);
        } catch {
            return undefined;
        }
    };
    return {
        /** @returns {Promise<TransportSettings | undefined>} */
        async readSettings() {
            const value = await read("settings");
            return value === undefined ? undefined : parseTransportSettings(value);
        },
        /** @param {TransportSettings} settings */
        async writeSettings(settings) {
            await level.put("settings", serializeTransportSettings(settings));
        },
        /** @returns {Promise<PublishedRecord | undefined>} */
        async readPublished() {
            const value = await read("published");
            if (!isRecord(value)) return undefined;
            const { stateText, sha, counter } = value;
            if (typeof stateText !== "string" || typeof sha !== "string" || typeof counter !== "number") return undefined;
            return { stateText, sha, counter, layouts: layoutsOf(value["layouts"]) };
        },
        /** @returns {Promise<OutboxRecord | undefined>} */
        async readOutbox() {
            const value = await read("outbox");
            if (!isRecord(value)) return undefined;
            const { stateText, sha, objects, replaced } = value;
            if (typeof stateText !== "string" || typeof sha !== "string" || !Array.isArray(objects) || !Array.isArray(replaced)) {
                return undefined;
            }
            return {
                stateText, sha, objects: objects.map(String), replaced: replaced.map(String),
                layouts: layoutsOf(value["layouts"]),
            };
        },
        /**
         * Write a decided publish in one batch: its state, its objects' bytes.
         * @param {OutboxRecord} outbox
         * @param {Array<{ sha: string, bytes: Uint8Array }>} objects
         */
        async writeOutbox(outbox, objects) {
            await level.batch([
                ...objects.map((o) => putOp("object/" + o.sha, toBase64Url(o.bytes))),
                putOp("outbox", outbox),
            ]);
        },
        /**
         * @param {string} sha
         * @returns {Promise<Uint8Array | undefined>}
         */
        async readOutboxObject(sha) {
            const value = await read("object/" + sha);
            return typeof value === "string" ? fromBase64Url(value) : undefined;
        },
        /**
         * Record that one outbox object is in the store.
         * @param {OutboxRecord} outbox
         * @param {string} sha
         */
        async markUploaded(outbox, sha) {
            const rest = { ...outbox, objects: outbox.objects.filter((o) => o !== sha) };
            await level.batch([delOp("object/" + sha), putOp("outbox", rest)]);
            return rest;
        },
        /**
         * The outbox's state is confirmed in the store: it becomes the published record.
         * @param {OutboxRecord} outbox
         * @param {number} counter
         * @param {ReadonlyArray<{ sha: string, since: string }>} collectable
         */
        async confirmOutbox(outbox, counter, collectable) {
            const operations = [
                ...outbox.objects.map((sha) => delOp("object/" + sha)),
                delOp("outbox"),
                putOp("published", { stateText: outbox.stateText, sha: outbox.sha, counter, layouts: outbox.layouts }),
                ...collectable.map((c) => putOp("gc/" + c.sha, c.since)),
            ];
            await level.batch(operations);
        },
        /** Drop an outbox that was never committed. */
        async dropOutbox() {
            const outbox = await this.readOutbox();
            const operations = (outbox?.objects ?? []).map((sha) => delOp("object/" + sha));
            operations.push(delOp("outbox"));
            await level.batch(operations);
        },
        /**
         * @param {string} device
         * @returns {Promise<{ counter: number, sha: string } | undefined>}
         */
        async readPeerSeen(device) {
            const value = await read("peer/" + device);
            if (!isRecord(value) || typeof value["counter"] !== "number" || typeof value["sha"] !== "string") return undefined;
            return { counter: value["counter"], sha: value["sha"] };
        },
        /**
         * @param {string} device
         * @param {{ counter: number, sha: string }} seen
         */
        async writePeerSeen(device, seen) {
            await level.put("peer/" + device, seen);
        },
        /**
         * @param {string} device
         * @returns {Promise<string | undefined>}
         */
        async readWriterOf(device) {
            const value = await read("writer/" + device);
            return typeof value === "string" ? value : undefined;
        },
        /**
         * @param {string} device
         * @param {string} writer
         */
        async writeWriterOf(device, writer) {
            await level.put("writer/" + device, writer);
        },
        /** @returns {Promise<Array<{ sha: string, since: string }>>} */
        async readCollectable() {
            /** @type {Array<{ sha: string, since: string }>} */
            const out = [];
            for await (const [key, value] of level.iterator({ gte: "gc/", lt: "gc0" })) {
                if (typeof value === "string") out.push({ sha: key.slice(3), since: value });
            }
            return out;
        },
        /** @param {string} sha */
        async forgetCollectable(sha) {
            await level.del("gc/" + sha);
        },
        /**
         * Small named values of other transport parts (media queue, leases).
         * @param {string} name
         * @returns {Promise<unknown>}
         */
        async readValue(name) {
            return await read("value/" + name);
        },
        /**
         * @param {string} name
         * @param {unknown} value
         */
        async writeValue(name, value) {
            await level.put("value/" + name, value);
        },
        /** @param {string} name */
        async deleteValue(name) {
            await level.del("value/" + name);
        },
        /**
         * @param {string} prefix
         * @returns {Promise<Array<[string, unknown]>>}
         */
        async listValues(prefix) {
            /** @type {Array<[string, unknown]>} */
            const out = [];
            const from = "value/" + prefix;
            for await (const [key, value] of level.iterator({ gte: from, lt: from + "\uffff" })) {
                out.push([key.slice("value/".length), value]);
            }
            return out;
        },
        async close() {
            await level.close();
        },
    };
}

/** @typedef {ReturnType<typeof makeLocalStore>} LocalStore */

module.exports = {
    makeLocalStore,
};
