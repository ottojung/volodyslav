/**
 * Whether this browser may delete what Volodyslav keeps here, and asking it not to
 * (`docs/specs/skrynia-local-storage-limit.md`, "A browser may delete it all").
 *
 * A browser keeps a site's data as "best effort" until the site is granted persistent
 * storage: under storage pressure, and in Firefox also at its start when the site holds
 * more than its share, it may delete all of it, entries not yet on vau.place included,
 * before any page of the site runs. Firefox grants it only after a prompt the user
 * answers, which it shows only for a request made from a user action; Chromium decides
 * by itself without asking, and grants it to an installed app; Safari grants it to an
 * app on the Home Screen or in the Dock. So the app asks from a button, and says what
 * is true for the engine it runs in.
 */

/** @typedef {'firefox' | 'chromium' | 'webkit' | 'other'} BrowserEngine */

/**
 * What this browser says of keeping the data: `persisted` is `undefined` when it cannot
 * say, `denied` whether the user refused it before.
 * @typedef {{ persisted: boolean | undefined, denied: boolean }} KeepState
 */

/**
 * The engine a user agent string names. Every browser on an iPhone or iPad is WebKit.
 * @param {string} userAgent
 * @returns {BrowserEngine}
 */
export function engineOf(userAgent) {
    if (/iPhone|iPad|iPod/.test(userAgent)) return "webkit";
    if (/Firefox\//.test(userAgent)) return "firefox";
    if (/Chrome\/|Chromium\//.test(userAgent)) return "chromium";
    if (/AppleWebKit\//.test(userAgent) && /Safari\//.test(userAgent)) return "webkit";
    return "other";
}

/** @returns {StorageManager | undefined} */
function storageManager() {
    return globalThis.navigator?.storage;
}

/**
 * Whether this browser keeps Volodyslav's data, and whether keeping it was refused.
 * @returns {Promise<KeepState>}
 */
export async function readKeepState() {
    const storage = storageManager();
    const persisted = typeof storage?.persisted === "function" ? await storage.persisted().catch(() => undefined) : undefined;
    const permissions = globalThis.navigator?.permissions;
    let denied = false;
    if (typeof permissions?.query === "function") {
        const status = await permissions.query({ name: "persistent-storage" }).catch(() => undefined);
        denied = status?.state === "denied";
    }
    return { persisted, denied };
}

/**
 * Ask this browser to keep Volodyslav's data. Call it from a user action, as Firefox
 * shows its prompt only then.
 * @returns {Promise<boolean | undefined>} - Whether it keeps it; `undefined` when it cannot be asked.
 */
export async function askToKeep() {
    const storage = storageManager();
    if (typeof storage?.persist !== "function") return undefined;
    return await storage.persist().catch(() => false);
}
