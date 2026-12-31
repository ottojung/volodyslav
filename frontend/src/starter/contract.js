/**
 * How a build's entries reach the starter (`docs/specs/skrynia-browser-runtime.md`,
 * "Installing and updating the app").
 *
 * A build has two entries under its own folder `b/<version>/`: `boot`, which starts its
 * engine, and `main`, which shows its screens. The starter loads one as a module script,
 * and the entry announces what it exports with an event, so the starter needs no import
 * of a build's code. Contract 1 is `boot` with `openEngine(migrateFrom, signal)`, which
 * ends its engine's worker when `signal` aborts before the engine answered, and `main`
 * with `mount(root, engine, starter)`; a starter keeps understanding every contract of
 * the builds it may still have to open. Each build's `build.json` gives the SHA-256 of
 * every file it lists, which the starter checks as it downloads them (`registry.js`).
 */

const ANNOUNCED = "volodyslav-build-announced";

/**
 * What each entry announced, by its address. A module script runs once per document,
 * so a second script of the same address announces nothing: an entry loaded again in
 * the same start, as a build tried as an update and then opened as the data's build,
 * gets what it announced the first time.
 * @type {Map<string, Promise<Record<string, unknown>>>}
 */
const loaded = new Map();

/**
 * Announce an entry of the build at `version`; it runs as the entry module loads.
 * @param {'boot' | 'main'} kind
 * @param {string} version
 * @param {Record<string, unknown>} exports
 */
export function announce(kind, version, exports) {
    globalThis.dispatchEvent(new CustomEvent(ANNOUNCED, { detail: { kind, version, exports } }));
}

/**
 * Load the entry at `url` and answer what it announced, or fail when it cannot be
 * loaded or announces nothing for `kind` and `version`. An entry already loaded in this
 * document answers what it announced then.
 * @param {Document} document
 * @param {string} url
 * @param {'boot' | 'main'} kind
 * @param {string} version
 * @returns {Promise<Record<string, unknown>>}
 */
export function loadEntry(document, url, kind, version) {
    const known = loaded.get(url);
    if (known !== undefined) return known;
    const loading = loadOnce(document, url, kind, version);
    loaded.set(url, loading);
    return loading;
}

/**
 * @param {Document} document
 * @param {string} url
 * @param {'boot' | 'main'} kind
 * @param {string} version
 * @returns {Promise<Record<string, unknown>>}
 */
function loadOnce(document, url, kind, version) {
    return new Promise((resolve, reject) => {
        /** @type {Record<string, unknown> | undefined} */
        let announced = undefined;
        /** @param {Event} event */
        const listener = (event) => {
            if (!(event instanceof CustomEvent)) return;
            /** @type {unknown} */
            const detail = event.detail;
            if (detail === null || typeof detail !== "object" || !("kind" in detail) || !("version" in detail) || !("exports" in detail)) return;
            const exports = detail.exports;
            if (detail.kind === kind && detail.version === version && exports !== null && typeof exports === "object") {
                announced = { ...exports };
            }
        };
        globalThis.addEventListener(ANNOUNCED, listener);
        const script = document.createElement("script");
        script.type = "module";
        script.src = url;
        script.addEventListener("load", () => {
            globalThis.removeEventListener(ANNOUNCED, listener);
            if (announced === undefined) reject(new Error(`${url} announced no ${kind} entry of version ${version}`));
            else resolve(announced);
        });
        script.addEventListener("error", () => {
            globalThis.removeEventListener(ANNOUNCED, listener);
            reject(new Error(`${url} could not be loaded`));
        });
        document.head.appendChild(script);
    });
}
