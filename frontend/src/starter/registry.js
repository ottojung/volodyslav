/**
 * Where the starter keeps its builds and what it knows of them, in the browser's
 * Cache Storage (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the
 * app").
 *
 * Each build lives in a cache of its own, `vy-build-<version>`, under `b/<version>/`
 * of the app. A build is complete once its `build.json` is in its cache: that is put
 * last, after every file it lists, each checked against the hash `build.json` gives
 * it, so a download cut off halfway or fetched wrong is never taken for a whole build,
 * and the next download fills in what is missing. A file already here is kept when its
 * bytes match that hash, and fetched again when they don't, so one name never holds
 * the files of two builds. The registry, one entry of
 * `vy-registry`, names `live` and `next` (`choose.js`). Only the tab that holds the
 * Web Lock writes either, so no two writers race.
 */

import { emptyRegistry, mayBeNext, newestFirst, refusedRelease } from "./choose.js";

/**
 * The contracts this starter runs builds of (`contract.js`): every contract of a build
 * it may still have to open, so a new starter never drops one.
 */
export const CONTRACTS = [1];

const REGISTRY_CACHE = "vy-registry";
const BUILD_CACHE_PREFIX = "vy-build-";

/** How many times a file whose bytes do not match its hash is fetched. */
const FETCHES_PER_FILE = 2;

/**
 * How long a fetch of a build's file or of a `build.json` may go with nothing arriving:
 * no answer yet, or no more of its body. One that stalls so long fails, so it holds back
 * no later download of the same build, which waits for it (`download`); one that keeps
 * receiving, however slowly, as a build's largest file, a few megabytes, over a slow
 * phone connection, takes as long as it needs.
 */
const STALL_MILLIS = 2 * 60 * 1000;

/** @param {Array<Uint8Array>} parts @returns {ArrayBuffer} */
function joined(parts) {
    const bytes = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
    let at = 0;
    for (const part of parts) {
        bytes.set(part, at);
        at += part.byteLength;
    }
    return bytes.buffer;
}

/**
 * The answer to `url` with its body's bytes, or a failure once `STALL_MILLIS` pass with
 * nothing arriving: before the answer, or between two parts of its body. The fetch is
 * ended then too, where `fetcher` heeds the signal it is given.
 * @param {typeof fetch} fetcher
 * @param {string} url
 * @param {RequestInit} init
 * @returns {Promise<{ response: Response, bytes: ArrayBuffer }>}
 */
async function fetchWhileArriving(fetcher, url, init) {
    const controller = new AbortController();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer = undefined;
    /** @type {(error: Error) => void} */
    let fail = () => undefined;
    /** @type {Promise<never>} */
    const stalled = new Promise((_resolve, reject) => { fail = reject; });
    // Each time something arrives, the fetch has `STALL_MILLIS` again, until it is ended.
    const waitForMore = () => {
        clearTimeout(timer);
        if (controller.signal.aborted) return;
        timer = setTimeout(() => {
            controller.abort();
            fail(new Error(`Fetching ${url} received nothing for ${String(STALL_MILLIS / 1000)} seconds`));
        }, STALL_MILLIS);
    };
    const receive = async () => {
        const response = await fetcher(url, { ...init, signal: controller.signal });
        /** @type {Array<Uint8Array>} */
        const parts = [];
        if (response.body !== null) {
            const reader = response.body.getReader();
            for (waitForMore(); !controller.signal.aborted; waitForMore()) {
                const part = await reader.read();
                if (part.done) break;
                parts.push(part.value);
            }
            // A body still coming once the fetch is ended is let go of.
            if (controller.signal.aborted) reader.cancel().catch(() => undefined);
        }
        return { response, bytes: joined(parts) };
    };
    waitForMore();
    try {
        const received = receive();
        // Once stalled, the fetch's own failure, as it is ended, is no one's to hear.
        received.catch(() => undefined);
        return await Promise.race([received, stalled]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * What a release says of one build (`build.json`).
 * @typedef {object} Manifest
 * @property {number} contract
 * @property {string} version
 * @property {Array<string>} files - Every file of the build, under `b/<version>/`.
 * @property {Record<string, string>} hashes - The SHA-256 of each file, in hex.
 * @property {string} boot - The entry that starts the engine.
 * @property {string} main - The entry that shows the screens.
 * @property {Array<string>} css - The style sheets the screens need.
 */

/** @typedef {import('./choose.js').Registry} Registry */

/** @param {string} version */
export function buildCacheName(version) {
    return BUILD_CACHE_PREFIX + version;
}

/**
 * The address of a build's file.
 * @param {URL} root - The app's own address, such as `https://vau.place/a/volodyslav/`.
 * @param {string} version
 * @param {string} file
 */
export function buildFileUrl(root, version, file) {
    return new URL("b/" + encodeURIComponent(version) + "/" + file, root).href;
}

/**
 * `url` marked so that the starter's service worker passes it to vau.place, past the
 * cache of the build it is a file of, which may hold it damaged or not at all (`sw.js`).
 * @param {string} url
 */
export function pastCache(url) {
    const marked = new URL(url);
    marked.searchParams.set("vy-past-cache", "1");
    return marked.href;
}

/** @param {unknown} value @returns {value is Array<string>} */
function isStringList(value) {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * The SHA-256 of every file in `files`, or `undefined` when one has none: a file that
 * can't be checked is never kept as a build's.
 * @param {unknown} value
 * @param {Array<string>} files
 * @returns {Record<string, string> | undefined}
 */
function parseHashes(value, files) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    /** @type {Record<string, string>} */
    const hashes = {};
    for (const file of files) {
        const hash = file in value ? Reflect.get(value, file) : undefined;
        if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return undefined;
        hashes[file] = hash;
    }
    return hashes;
}

/**
 * A release's `build.json`, or `undefined` when it is not one this starter can run.
 * @param {unknown} value
 * @returns {Manifest | undefined}
 */
export function parseManifest(value) {
    if (value === null || typeof value !== "object") return undefined;
    const contract = "contract" in value ? value.contract : undefined;
    const version = "version" in value ? value.version : undefined;
    const files = "files" in value ? value.files : undefined;
    const boot = "boot" in value ? value.boot : undefined;
    const main = "main" in value ? value.main : undefined;
    const css = "css" in value ? value.css : undefined;
    if (typeof contract !== "number" || !CONTRACTS.includes(contract) || typeof version !== "string" || version === "" || !isStringList(files)) return undefined;
    const hashes = parseHashes("hashes" in value ? value.hashes : undefined, files);
    if (hashes === undefined) return undefined;
    if (typeof boot !== "string" || typeof main !== "string" || !isStringList(css)) return undefined;
    return { contract, version, files, hashes, boot, main, css };
}

/**
 * @param {unknown} value
 * @returns {import('./choose.js').Failure | undefined}
 */
function parseFailure(value) {
    if (value === null || typeof value !== "object") return undefined;
    const version = "version" in value ? value.version : undefined;
    const reason = "reason" in value ? value.reason : undefined;
    const detail = "detail" in value ? value.detail : undefined;
    const atMillis = "atMillis" in value ? value.atMillis : undefined;
    if (typeof version !== "string" || typeof reason !== "string" || typeof detail !== "string" || typeof atMillis !== "number") return undefined;
    return { version, reason, detail, atMillis };
}

/**
 * @param {unknown} value
 * @returns {{ version: string, atMillis: number } | undefined}
 */
function parseChecked(value) {
    if (value === null || typeof value !== "object") return undefined;
    const version = "version" in value ? value.version : undefined;
    const atMillis = "atMillis" in value ? value.atMillis : undefined;
    if (typeof version !== "string" || typeof atMillis !== "number") return undefined;
    return { version, atMillis };
}

/** @param {unknown} value @returns {string | undefined} */
function optionalString(value) {
    return typeof value === "string" ? value : undefined;
}

/** @param {URL} root */
function registryUrl(root) {
    return new URL("registry/state", root).href;
}

/**
 * @param {CacheStorage} caches
 * @param {URL} root
 * @returns {Promise<Registry>}
 */
export async function readRegistry(caches, root) {
    const stored = await caches.match(registryUrl(root), { cacheName: REGISTRY_CACHE });
    if (stored === undefined) return emptyRegistry();
    /** @type {unknown} */
    const value = await stored.json().catch(() => undefined);
    if (value === null || typeof value !== "object") return emptyRegistry();
    return {
        live: optionalString("live" in value ? value.live : undefined),
        next: optionalString("next" in value ? value.next : undefined),
        failure: parseFailure("failure" in value ? value.failure : undefined),
        retry: "retry" in value && value.retry === true,
        checked: parseChecked("checked" in value ? value.checked : undefined),
    };
}

/**
 * @param {CacheStorage} caches
 * @param {URL} root
 * @param {Registry} registry
 */
export async function writeRegistry(caches, root, registry) {
    const cache = await caches.open(REGISTRY_CACHE);
    await cache.put(registryUrl(root), new Response(JSON.stringify(registry), { headers: { "content-type": "application/json" } }));
}

/**
 * Whether every file of the build is in its cache.
 * @param {CacheStorage} caches
 * @param {URL} root
 * @param {string} version
 */
export async function isComplete(caches, root, version) {
    return (await caches.match(buildFileUrl(root, version, "build.json"), { cacheName: buildCacheName(version) })) !== undefined;
}

/**
 * The builds whose caches are whole, newest first as far as their names are ordered,
 * in one order whatever order the caches are listed in (`newestFirst`).
 * @param {CacheStorage} caches
 * @param {URL} root
 * @returns {Promise<Array<string>>}
 */
export async function completeBuilds(caches, root) {
    /** @type {Array<string>} */
    const complete = [];
    for (const name of await caches.keys()) {
        if (!name.startsWith(BUILD_CACHE_PREFIX)) continue;
        const version = name.slice(BUILD_CACHE_PREFIX.length);
        if (await isComplete(caches, root, version)) complete.push(version);
    }
    return complete.sort(newestFirst);
}

/**
 * A registry made again from the builds whose caches are whole, for when the registry
 * itself is gone: the newest of them as `live`. Its engine opens the data only at its
 * own version, and otherwise answers the version the data is at, whose build is then
 * opened (`choose.js`), so the guess opens nothing at another version.
 * @param {CacheStorage} caches
 * @param {URL} root
 * @returns {Promise<Registry>}
 */
export async function registryFromBuilds(caches, root) {
    return { ...emptyRegistry(), live: (await completeBuilds(caches, root))[0] };
}

/** @param {ArrayBuffer} bytes @returns {Promise<string>} */
async function sha256Hex(bytes) {
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
    return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The content type of `response`, the one header a stored copy of its bytes keeps.
 * @param {Response} response
 * @returns {Record<string, string>}
 */
function contentTypeOf(response) {
    const type = response.headers.get("content-type");
    return type === null ? {} : { "content-type": type };
}

/**
 * The response of `url` as it is to be stored, fetched from vau.place past the HTTP
 * cache and the build's own cache (`pastCache`), and fetched again when its bytes do
 * not match `hash`.
 * @param {typeof fetch} fetcher
 * @param {string} url
 * @param {string} hash
 * @returns {Promise<Response>}
 */
async function fetchChecked(fetcher, url, hash) {
    for (let fetches = 0; fetches < FETCHES_PER_FILE; fetches += 1) {
        const { response, bytes } = await fetchWhileArriving(fetcher, pastCache(url), { cache: "no-store" });
        if (!response.ok) throw new Error(`Fetching ${url} answered ${String(response.status)}`);
        // Only its type is kept: the body is the decoded bytes, so the server's length
        // and encoding, of a gzipped answer for one, would not describe it.
        if ((await sha256Hex(bytes)) === hash) return new Response(bytes, { status: response.status, headers: contentTypeOf(response) });
    }
    throw new Error(`${url} does not match the hash its build.json gives it`);
}

/**
 * Whether `cache` holds `url` with the bytes `hash` names.
 * @param {Cache} cache
 * @param {string} url
 * @param {string} hash
 */
async function holdsChecked(cache, url, hash) {
    const cached = await cache.match(url);
    return cached !== undefined && (await sha256Hex(await cached.arrayBuffer())) === hash;
}

/**
 * The file `file` with the bytes `hash` names, as another build's cache here holds it
 * under its own folder, kept as `fetchChecked` keeps a file; `undefined` when none does.
 * @param {CacheStorage} caches
 * @param {URL} root
 * @param {string} version - The build the file is wanted for, whose own cache is not looked in.
 * @param {string} file
 * @param {string} hash
 * @returns {Promise<Response | undefined>}
 */
async function sameFileHere(caches, root, version, file, hash) {
    for (const name of await caches.keys()) {
        if (!name.startsWith(BUILD_CACHE_PREFIX) || name === buildCacheName(version)) continue;
        const cached = await caches.match(buildFileUrl(root, name.slice(BUILD_CACHE_PREFIX.length), file), { cacheName: name });
        if (cached === undefined) continue;
        const bytes = await cached.arrayBuffer();
        if ((await sha256Hex(bytes)) === hash) return new Response(bytes, { status: cached.status, headers: contentTypeOf(cached) });
    }
    return undefined;
}

/**
 * The download of each build under way in this page, per Cache Storage, by cache name:
 * it settles to the `build.json` it made whole, or to `undefined` when it failed.
 * @type {WeakMap<CacheStorage, Map<string, Promise<string | undefined>>>}
 */
const underWay = new WeakMap();

/**
 * Make the build's cache whole and checked: every file it lacks, or holds with other
 * bytes than its `build.json` gives (a file another build of the same name left, a file
 * damaged in the cache, or one the service worker filled in from the network), is
 * taken from another build here that holds the same file with those bytes, as most
 * files of two builds are, or else fetched from vau.place past the build's cache
 * (`fetchChecked`); then its `build.json`. So no file a build or a half download here
 * already has is fetched again for a newer release. A file held with other bytes is
 * replaced by one `put` over it, never deleted first, so a download cut off at any
 * point leaves each file as it was or as it is to be, never missing. A cache already
 * whole and checked is not written to.
 *
 * Downloads of one build run one after the other in a page, never on one cache at once,
 * where one could replace a file the other just checked: one that finds another of the
 * same build under way waits for it, and where that one makes the same `build.json`
 * whole, takes its check as its own, so the download a start begins at once and the
 * update's own download of the same build check each file once.
 * @param {CacheStorage} caches
 * @param {typeof fetch} fetcher
 * @param {URL} root
 * @param {Manifest} manifest
 */
export async function download(caches, fetcher, root, manifest) {
    const name = buildCacheName(manifest.version);
    const body = JSON.stringify(manifest);
    /** @type {Map<string, Promise<string | undefined>>} */
    const running = underWay.get(caches) ?? new Map();
    underWay.set(caches, running);
    const mine = (running.get(name) ?? Promise.resolve(undefined)).then(async (done) => {
        if (done !== body) await makeWhole(caches, fetcher, root, manifest);
    });
    const settled = mine.then(() => body, () => undefined);
    running.set(name, settled);
    settled.then(() => { if (running.get(name) === settled) running.delete(name); });
    await mine;
}

/**
 * `download`'s own work, on a cache no other download in this page writes meanwhile.
 * @param {CacheStorage} caches
 * @param {typeof fetch} fetcher
 * @param {URL} root
 * @param {Manifest} manifest
 */
async function makeWhole(caches, fetcher, root, manifest) {
    const cache = await caches.open(buildCacheName(manifest.version));
    let fetched = false;
    for (const file of manifest.files) {
        const url = buildFileUrl(root, manifest.version, file);
        const hash = manifest.hashes[file] ?? "";
        if (await holdsChecked(cache, url, hash)) continue;
        await cache.put(url, (await sameFileHere(caches, root, manifest.version, file, hash)) ?? await fetchChecked(fetcher, url, hash));
        fetched = true;
    }
    const manifestUrl = buildFileUrl(root, manifest.version, "build.json");
    const body = JSON.stringify(manifest);
    const kept = await cache.match(manifestUrl);
    if (!fetched && kept !== undefined && (await kept.text()) === body) return;
    await cache.put(manifestUrl, new Response(body, { headers: { "content-type": "application/json" } }));
}

/**
 * Delete every build's cache but those of `keep`.
 * @param {CacheStorage} caches
 * @param {Array<string | undefined>} keep
 */
export async function prune(caches, keep) {
    const kept = keep.flatMap((version) => (version === undefined ? [] : [buildCacheName(version)]));
    for (const name of await caches.keys()) {
        if (name.startsWith(BUILD_CACHE_PREFIX) && !kept.includes(name)) await caches.delete(name);
    }
}

/**
 * A `build.json` from vau.place, past the HTTP cache, or `undefined` when there is
 * none or it cannot be read, also when its fetch stalls (`STALL_MILLIS`).
 * @param {typeof fetch} fetcher
 * @param {string} url
 * @returns {Promise<Manifest | undefined>}
 */
export async function fetchManifest(fetcher, url) {
    try {
        const { response, bytes } = await fetchWhileArriving(fetcher, url, { cache: "no-store" });
        return response.ok ? parseManifest(JSON.parse(new TextDecoder().decode(bytes))) : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The `build.json` of the build `version`, as the service worker answers it, from that
 * build's cache first; one that can't be read there, or is of another version, as a
 * damaged copy in the cache would be, is fetched again from vau.place past that cache
 * (`pastCache`). `undefined` when neither gives one.
 * @param {typeof fetch} fetcher
 * @param {URL} root
 * @param {string} version
 * @returns {Promise<Manifest | undefined>}
 */
export async function fetchBuildManifest(fetcher, root, version) {
    const url = buildFileUrl(root, version, "build.json");
    const kept = await fetchManifest(fetcher, url);
    if (kept !== undefined && kept.version === version) return kept;
    const fetched = await fetchManifest(fetcher, pastCache(url));
    return fetched !== undefined && fetched.version === version ? fetched : undefined;
}

/**
 * Whether the cache of `version` holds a `build.json` this starter reads, of that
 * version, and every file it lists. A cache whose `build.json` is there but not every
 * file, or whose `build.json` is damaged, counts as damaged: the look checks it again.
 * @param {CacheStorage} caches
 * @param {URL} root
 * @param {string} version
 */
async function holdsEveryFile(caches, root, version) {
    const cacheName = buildCacheName(version);
    const kept = await caches.match(buildFileUrl(root, version, "build.json"), { cacheName });
    const manifest = kept === undefined ? undefined : parseManifest(await kept.json().catch(() => undefined));
    if (manifest === undefined || manifest.version !== version) return false;
    for (const file of manifest.files) {
        if ((await caches.match(buildFileUrl(root, version, file), { cacheName })) === undefined) return false;
    }
    return true;
}

/**
 * Download the newest release beside the builds here, where it may be the update
 * (`mayBeNext`), and write no registry: a start does this as it begins, beside whatever
 * build it opens, and the look for updates once the start is done records it as `next`
 * (`lookForUpdates`).
 * @param {CacheStorage} caches
 * @param {typeof fetch} fetcher
 * @param {URL} root
 * @param {Registry} registry
 */
export async function downloadNewest(caches, fetcher, root, registry) {
    const newest = await fetchManifest(fetcher, new URL("build.json", root).href);
    if (newest !== undefined && mayBeNext(registry, newest.version)) await download(caches, fetcher, root, newest);
}

/**
 * The newest release half downloaded here, if no whole build is newer: its files stay,
 * so the next look goes on with them.
 * @param {CacheStorage} caches
 * @param {URL} root
 * @returns {Promise<string | undefined>}
 */
async function newestHalfDownload(caches, root) {
    /** @type {Array<string>} */
    const versions = [];
    for (const name of await caches.keys()) {
        if (name.startsWith(BUILD_CACHE_PREFIX)) versions.push(name.slice(BUILD_CACHE_PREFIX.length));
    }
    const newest = versions.sort(newestFirst)[0];
    return newest === undefined || (await isComplete(caches, root, newest)) ? undefined : newest;
}

/**
 * Delete every build's cache but the build just opened (`live` in `state`), the
 * builds the registry here names, which the next start may try, and the newest
 * release's half download. The registry is read as it is here, so a registry that
 * could not be written holds back no build it does not name. Where it cannot be read,
 * nothing is deleted.
 * @param {CacheStorage} caches
 * @param {URL} root
 * @param {string | undefined} opened
 * @param {string | undefined} downloading - The release this look downloads, if any.
 */
async function pruneAfterLook(caches, root, opened, downloading) {
    const here = await readRegistry(caches, root).catch(() => undefined);
    if (here === undefined) return;
    const half = downloading ?? await newestHalfDownload(caches, root);
    await prune(caches, [opened, here.live, here.next, half]);
}

/**
 * Keep the live build whole, and download a new release beside it as `next`, if it may
 * be one (`mayBeNext`). Every look checks the newest release's files against its
 * `build.json`, also when they are all here, and with `recheck`, after the live build's
 * entry or screens did not load, the live build's files too, so a file damaged in its
 * cache, or one of a release published with other bytes, is fetched again (`download`).
 * A live build whose cache lacks a file its `build.json` lists, or whose `build.json`
 * is damaged, is checked again at every look (`holdsEveryFile`), as the service worker
 * fills such a file in from vau.place unchecked and keeps it nowhere, and offline it
 * would not start.
 * A live build that cannot be made whole does not hold back a newer release. With
 * `prune`, once the data's build is open, delete every build's
 * cache but the open one, those the registry here names and the newest release's
 * half download (`pruneAfterLook`), whether or not the download works: a download that
 * fails for a full storage, offline or halfway, holds back no space the old builds take,
 * and the next look goes on with the files of the newest release it already has. Until
 * the registry here names a new `next`, the one it named before is kept too, as the
 * next start may try it.
 * @param {CacheStorage} caches
 * @param {typeof fetch} fetcher
 * @param {URL} root
 * @param {{ registry: Registry, refused?: string }} state - `refused` is set to the newest
 *   release when it may not be the update.
 * @param {{ prune: boolean, recheck?: boolean, nowMillis?: number }} options - With
 *   `nowMillis`, a check that leaves the live build whole is recorded as made then
 *   (`checked` in the registry, which `recheckDue` reads), as far as the storage lets it.
 */
export async function lookForUpdates(caches, fetcher, root, state, options) {
    const before = state.registry;
    /** @type {string | undefined} */
    let downloading = undefined;
    try {
        const live = before.live;
        if (live !== undefined && (options.recheck === true || !(await holdsEveryFile(caches, root, live)))) {
            const own = await fetchBuildManifest(fetcher, root, live);
            const whole = own !== undefined && await download(caches, fetcher, root, own).then(() => true, () => false);
            if (whole && options.nowMillis !== undefined) {
                state.registry = { ...state.registry, checked: { version: live, atMillis: options.nowMillis } };
                await writeRegistry(caches, root, state.registry).catch(() => undefined);
            }
        }
        const newest = await fetchManifest(fetcher, new URL("build.json", root).href);
        // A release this browser can't take by itself, as its name is not ordered against
        // the data's, is said in Settings (`frontend/src/ConfigPage/UpdateCard.jsx`); one
        // that goes back, which the release step never publishes, is not.
        if (newest !== undefined) state.refused = refusedRelease(state.registry, newest.version);
        if (newest !== undefined && mayBeNext(state.registry, newest.version)) {
            downloading = newest.version;
            await download(caches, fetcher, root, newest);
            if (state.registry.next !== newest.version) {
                state.registry = { ...state.registry, next: newest.version };
                await writeRegistry(caches, root, state.registry);
            }
        }
    } finally {
        if (options.prune) await pruneAfterLook(caches, root, state.registry.live, downloading);
    }
}
