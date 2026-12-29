/**
 * Where the starter keeps its builds and what it knows of them, in the browser's
 * Cache Storage (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the
 * app").
 *
 * Each build lives in a cache of its own, `vy-build-<version>`, under `b/<version>/`
 * of the app. A build is complete once its `build.json` is in its cache: that is put
 * last, after every file it lists, so a download cut off halfway is never taken for a
 * whole build, and the next download fills in what is missing. A build's files never
 * change, so nothing already downloaded is fetched again. The registry, one entry of
 * `vy-registry`, names `live` and `next` (`choose.js`). Only the tab that holds
 * the Web Lock writes either, so no two writers race.
 */

import { emptyRegistry } from "./choose.js";

/** The contract a build's entries keep with this starter (`contract.js`). */
export const CONTRACT = 1;

const REGISTRY_CACHE = "vy-registry";
const BUILD_CACHE_PREFIX = "vy-build-";

/**
 * What a release says of one build (`build.json`).
 * @typedef {object} Manifest
 * @property {number} contract
 * @property {string} version
 * @property {Array<string>} files - Every file of the build, under `b/<version>/`.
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
    if (contract !== CONTRACT || typeof version !== "string" || version === "" || !isStringList(files)) return undefined;
    if (typeof boot !== "string" || typeof main !== "string" || !isStringList(css)) return undefined;
    return { contract, version, files, boot, main, css };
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
        const response = await fetcher(url, { cache: "no-store" });
        if (!response.ok) throw new Error(`Fetching ${url} answered ${String(response.status)}`);
        await cache.put(url, response);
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
