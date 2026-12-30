/**
 * Showing the screens of the build whose engine opened, and what those screens learn
 * of the starter (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the
 * app"): whether an update waits, why its last try did not open it, and a way to try
 * it again.
 */

import { waitingUpdate } from "./choose.js";
import { buildFileUrl, writeRegistry } from "./registry.js";
import { loadEntry } from "./contract.js";

/** @typedef {import('./choose.js').Registry} Registry */
/** @typedef {import('./registry.js').Manifest} Manifest */

/**
 * Show the screens of the build whose engine just opened.
 * @param {HTMLElement} element
 * @param {URL} root
 * @param {Manifest} manifest
 * @param {unknown} engine
 * @param {{ update: () => unknown, retryUpdate: () => Promise<void> }} starter
 */
export async function mountBuild(element, root, manifest, engine, starter) {
    for (const sheet of manifest.css) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = buildFileUrl(root, manifest.version, sheet);
        document.head.appendChild(link);
    }
    const mount = (await loadEntry(document, buildFileUrl(root, manifest.version, manifest.main), "main", manifest.version))["mount"];
    if (typeof mount !== "function") throw new Error(`The build ${manifest.version} has no screens.`);
    element.replaceChildren();
    await mount(element, engine, starter);
}

/**
 * Start the app again, trying the waiting update whatever its last try said; with the
 * storage full it starts again all the same.
 * @param {{ registry: Registry }} state
 * @param {URL} root
 */
export async function retryUpdate(state, root) {
    state.registry = { ...state.registry, retry: true };
    await writeRegistry(caches, root, state.registry).catch(() => undefined);
    globalThis.location.reload();
}

/**
 * The starter as a build's screens see it (`frontend/src/engine/starter_link.js`):
 * `refused` is the newest release when this browser may not take it as the update,
 * with the version the data is at.
 * @param {{ registry: Registry, refused?: string }} state
 * @param {URL} root
 */
export function starterHandle(state, root) {
    return {
        update: () => waitingUpdate(state.registry) ?? null,
        refused: () => (state.refused === undefined || state.registry.live === undefined ? null : { version: state.refused, live: state.registry.live }),
        retryUpdate: async () => { await retryUpdate(state, root); },
    };
}
