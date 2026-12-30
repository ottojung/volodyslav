/**
 * Where the starter keeps its builds and what it knows of them, in the browser's
 * Cache Storage (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the
 * app").
 *
 * Each build lives in a cache of its own, `vy-build-<version>`, under `b/<version>/`
 * of the app. A build is complete once its `build.json` is in its cache: that is put
 * last, after every file it lists, each checked against the hash `build.json` gives
 * it, so a download cut off halfway or fetched wrong is never taken for a whole build,
 * and the next download fills in what is missing. A build's files never change, so
 * nothing already downloaded is fetched again. The registry, one entry of
 * `vy-registry`, names `live` and `next` (`choose.js`). Only the tab that holds the
 * Web Lock writes either, so no two writers race.
 */

import { emptyRegistry, mayBeNext, newestFirst } from "./choose.js";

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

/** @param {unknown} value @returns {value is Array<string>} */
function isStringList(value) {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * @param {unknown} value
 * @returns {Record<string, string> | undefined}
 */
function parseHashes(value) {
    if (value === undefined) return {};
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    /** @type {Record<string, string>} */
    const hashes = {};
    for (const [file, hash] of Object.entries(value)) {
        if (typeof hash !== "string") return undefined;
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
    const hashes = parseHashes("hashes" in value ? value.hashes : undefined);
    const boot = "boot" in value ? value.boot : undefined;
    const main = "main" in value ? value.main : undefined;
    const css = "css" in value ? value.css : undefined;
    if (typeof contract !== "number" || !CONTRACTS.includes(contract) || typeof version !== "string" || version === "" || !isStringList(files) || hashes === undefined) return undefined;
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
 * Every build this browser has a cache of: those whose files are whole first, then
 * those whose files are partly here or gone, each part newest first (`newestFirst`).
 * A cache whose files are gone still names a build, whose files are then fetched from
 * vau.place: WebKit's automation sessions drop every file a site keeps in Cache
 * Storage and keep the caches' names, so the names may be all that says which build
 * the data was at.
 * @param {CacheStorage} caches
 * @param {URL} root
 * @returns {Promise<Array<string>>}
 */
export async function buildsHere(caches, root) {
    const whole = await completeBuilds(caches, root);
    const named = (await caches.keys()).filter((name) => name.startsWith(BUILD_CACHE_PREFIX)).map((name) => name.slice(BUILD_CACHE_PREFIX.length));
    return [...whole, ...named.filter((version) => !whole.includes(version)).sort(newestFirst)];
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
 * The response of `url` as it is to be stored, fetched past the HTTP cache, and fetched
 * again when its bytes do not match `hash`.
 * @param {typeof fetch} fetcher
 * @param {string} url
 * @param {string | undefined} hash
 * @returns {Promise<Response>}
 */
async function fetchChecked(fetcher, url, hash) {
    for (let fetches = 0; fetches < FETCHES_PER_FILE; fetches += 1) {
        const response = await fetcher(url, { cache: "no-store" });
        if (!response.ok) throw new Error(`Fetching ${url} answered ${String(response.status)}`);
        if (hash === undefined) return response;
        const bytes = await response.arrayBuffer();
        // Only its type is kept: the body is the decoded bytes, so the server's length
        // and encoding, of a gzipped answer for one, would not describe it.
        if ((await sha256Hex(bytes)) === hash) return new Response(bytes, { status: response.status, headers: contentTypeOf(response) });
    }
    throw new Error(`${url} does not match the hash its build.json gives it`);
}

/**
 * Download every file of the build that its cache lacks, then its `build.json`.
 * @param {CacheStorage} caches
 * @param {typeof fetch} fetcher
 * @param {URL} root
 * @param {Manifest} manifest
 */
export async function download(caches, fetcher, root, manifest) {
    const cache = await caches.open(buildCacheName(manifest.version));
    for (const file of manifest.files) {
        const url = buildFileUrl(root, manifest.version, file);
        if ((await cache.match(url)) !== undefined) continue;
        await cache.put(url, await fetchChecked(fetcher, url, manifest.hashes[file]));
    }
    const body = JSON.stringify(manifest);
    await cache.put(buildFileUrl(root, manifest.version, "build.json"), new Response(body, { headers: { "content-type": "application/json" } }));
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
 * none or it cannot be read.
 * @param {typeof fetch} fetcher
 * @param {string} url
 * @returns {Promise<Manifest | undefined>}
 */
export async function fetchManifest(fetcher, url) {
    try {
        const response = await fetcher(url, { cache: "no-store" });
        return response.ok ? parseManifest(await response.json()) : undefined;
    } catch {
        return undefined;
    }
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
 * be one (`mayBeNext`). A live build that cannot be made whole does not hold back a
 * newer release. With `prune`, once the data's build is open, delete every build's
 * cache but the open one, those the registry here names and the newest release's
 * half download (`pruneAfterLook`), whether or not the download works: a download that
 * fails for a full storage, offline or halfway, holds back no space the old builds take,
 * and the next look goes on with the files of the newest release it already has. Until
 * the registry here names a new `next`, the one it named before is kept too, as the
 * next start may try it.
 * @param {CacheStorage} caches
 * @param {typeof fetch} fetcher
 * @param {URL} root
 * @param {{ registry: Registry }} state
 * @param {{ prune: boolean }} options
 */
export async function lookForUpdates(caches, fetcher, root, state, options) {
    const before = state.registry;
    /** @type {string | undefined} */
    let downloading = undefined;
    try {
        if (before.live !== undefined && !(await isComplete(caches, root, before.live))) {
            const own = await fetchManifest(fetcher, buildFileUrl(root, before.live, "build.json"));
            if (own !== undefined) await download(caches, fetcher, root, own).catch(() => undefined);
        }
        const newest = await fetchManifest(fetcher, new URL("build.json", root).href);
        if (newest !== undefined && mayBeNext(state.registry, newest.version)) {
            const waiting = newest.version === state.registry.next && await isComplete(caches, root, newest.version);
            if (!waiting) {
                downloading = newest.version;
                await download(caches, fetcher, root, newest);
                state.registry = { ...state.registry, next: newest.version };
                await writeRegistry(caches, root, state.registry);
            }
        }
    } finally {
        if (options.prune) await pruneAfterLook(caches, root, state.registry.live, downloading);
    }
}
