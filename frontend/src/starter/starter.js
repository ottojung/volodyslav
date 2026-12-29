/**
 * The starter page of the browser build (`docs/specs/skrynia-browser-runtime.md`,
 * "Installing and updating the app"). It belongs to no build and never touches the
 * data itself.
 *
 * It takes the Web Lock, so only this tab runs an engine, and holds it for the life of
 * the tab. It tries a waiting update first: the new build's engine migrates from the
 * build the data was last opened with, or stays away and says why. Then it opens the
 * build of the version the data is at, so code and data always match. It mounts that
 * build's screens, records it as `live`, and only then removes builds no longer needed.
 * While the app is open it downloads a new release beside the running one, which the
 * next start tries (`choose.js`, `registry.js`).
 */

import { afterOutcome, beforeAttempt, firstAttempt, waitingUpdate } from "./choose.js";
import { buildFileUrl, download, isComplete, parseManifest, prune, readRegistry, writeRegistry } from "./registry.js";
import { loadEntry } from "./contract.js";

/** @typedef {import('./choose.js').Attempt} Attempt */
/** @typedef {import('./choose.js').Outcome} Outcome */
/** @typedef {import('./choose.js').Registry} Registry */
/** @typedef {import('./registry.js').Manifest} Manifest */
/** @typedef {{ raw: object, terminate: () => void }} Engine */

const LOCK = "volodyslav-engine";
const CHECK_MILLIS = 60 * 60 * 1000;

const WORDS = {
    noLocks: "This browser cannot make sure Volodyslav runs in one tab only, so it does not start here. Open it in a current version of Chrome, Firefox or Safari.",
    elsewhere: "Volodyslav is open in another tab. Close it there to use it here.",
    noCaches: "This browser cannot keep Volodyslav's files, so it does not start here. Open it in a current version of Chrome, Firefox or Safari.",
    firstOffline: "Volodyslav could not be fetched from vau.place. Open it once while this browser is online.",
    updating: "Updating Volodyslav to a new version…",
};

/** @param {string} version */
function missingWords(version) {
    return [
        `This browser's data was last opened by Volodyslav ${version}, and the app's files of that version are not in this browser.`,
        "Open Volodyslav once while this browser is online, so they are fetched from vau.place. Nothing is opened or changed until then.",
        "If vau.place does not have them either, the data can be loaded into this browser again: on another owner device, make a restore link that continues this browser; clear this site's data in this browser; open the link here. Anything saved in this browser that never reached vau.place is lost that way.",
    ];
}

function nowMillis() {
    return performance.timeOrigin + performance.now();
}

/** The app's own address, which the starter page names (`index.html`). */
function appRoot() {
    const meta = document.querySelector('meta[name="volodyslav-root"]');
    return new URL(meta?.getAttribute("content") ?? "/", globalThis.location.href);
}

/**
 * Show plain words in place of the app, with a button if `button` is given.
 * @param {HTMLElement} element
 * @param {Array<string>} paragraphs
 * @param {{ label: string, onClick: () => void }} [button]
 */
function show(element, paragraphs, button) {
    element.replaceChildren(...paragraphs.map((text) => {
        const paragraph = document.createElement("p");
        paragraph.textContent = text;
        return paragraph;
    }));
    if (button !== undefined) {
        const control = document.createElement("button");
        control.textContent = button.label;
        control.addEventListener("click", button.onClick);
        element.appendChild(control);
    }
}

/** @param {LockManager} locks @returns {Promise<boolean>} */
function takeLock(locks) {
    return new Promise((resolve) => {
        locks.request(LOCK, { ifAvailable: true }, (lock) => {
            if (lock === null) { resolve(false); return undefined; }
            resolve(true);
            // Kept for as long as this tab lives.
            return new Promise(() => {});
        }).catch(() => resolve(false));
    });
}

/**
 * @param {string} url
 * @returns {Promise<Manifest | undefined>}
 */
async function fetchManifest(url) {
    try {
        const response = await fetch(url, { cache: "no-store" });
        return response.ok ? parseManifest(await response.json()) : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The engine an entry's `openEngine` gave, and what it answered.
 * @param {unknown} engine
 * @returns {{ engine: Engine | undefined, outcome: Outcome }}
 */
function readEngine(engine) {
    if (engine === null || typeof engine !== "object" || !("answer" in engine) || !("terminate" in engine)) {
        return { engine: undefined, outcome: { kind: "crashed", detail: "The build answered no engine." } };
    }
    const terminate = engine.terminate;
    const answer = engine.answer;
    const handle = { raw: engine, terminate: () => { if (typeof terminate === "function") terminate(); } };
    if (answer === null || typeof answer !== "object" || !("status" in answer)) {
        return { engine: handle, outcome: { kind: "crashed", detail: "The engine gave no answer." } };
    }
    const text = (/** @type {string} */ name) => (name in answer && typeof Reflect.get(answer, name) === "string" ? String(Reflect.get(answer, name)) : "");
    if (answer.status === "open") return { engine: handle, outcome: { kind: "open" } };
    if (answer.status === "stayed") {
        const stored = text("storedVersion");
        return { engine: handle, outcome: { kind: "stayed", storedVersion: stored === "" ? undefined : stored, reason: text("reason"), detail: text("detail") } };
    }
    return { engine: handle, outcome: { kind: "crashed", detail: text("detail") || "The engine stopped." } };
}

/**
 * Load the build of `attempt` and start its engine.
 * @param {URL} root
 * @param {Attempt} attempt
 * @returns {Promise<{ engine: Engine | undefined, manifest: Manifest | undefined, outcome: Outcome }>}
 */
async function tryBuild(root, attempt) {
    const { version } = attempt;
    const manifest = await fetchManifest(buildFileUrl(root, version, "build.json"));
    if (manifest === undefined || manifest.version !== version) {
        return { engine: undefined, manifest: undefined, outcome: { kind: "missing", detail: `The files of ${version} are not here.` } };
    }
    let openEngine;
    try {
        openEngine = (await loadEntry(document, buildFileUrl(root, version, manifest.boot), "boot", version))["openEngine"];
    } catch (error) {
        return { engine: undefined, manifest, outcome: { kind: "missing", detail: String(error) } };
    }
    if (typeof openEngine !== "function") return { engine: undefined, manifest, outcome: { kind: "missing", detail: "No engine." } };
    /** @type {unknown} */
    const engine = await Promise.resolve(openEngine(attempt.migrateFrom)).catch((error) => ({ answer: { status: "crashed", detail: String(error) }, terminate: undefined }));
    return { ...readEngine(engine), manifest };
}

/**
 * Show the screens of the build whose engine just opened.
 * @param {HTMLElement} element
 * @param {URL} root
 * @param {Manifest} manifest
 * @param {unknown} engine
 * @param {{ update: () => unknown, retryUpdate: () => Promise<void> }} starter
 */
async function mountBuild(element, root, manifest, engine, starter) {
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
 * Keep the live build whole, and download a new release beside it.
 * @param {URL} root
 * @param {{ registry: Registry }} state
 */
async function lookForUpdates(root, state) {
    const { live } = state.registry;
    if (live !== undefined && !(await isComplete(caches, root, live))) {
        const own = await fetchManifest(buildFileUrl(root, live, "build.json"));
        if (own !== undefined) await download(caches, fetch, root, own);
    }
    const newest = await fetchManifest(new URL("build.json", root).href);
    const waiting = newest !== undefined && newest.version === state.registry.next && await isComplete(caches, root, newest.version);
    if (newest !== undefined && newest.version !== state.registry.live && !waiting) {
        await download(caches, fetch, root, newest);
        state.registry = { ...state.registry, next: newest.version };
        await writeRegistry(caches, root, state.registry);
    }
    // Only now, with the data's build live, is any other build's cache removed.
    await prune(caches, [state.registry.live, state.registry.next]);
}

async function start() {
    const element = document.getElementById("root");
    if (element === null) return;
    const root = appRoot();
    globalThis.navigator.serviceWorker?.register(new URL("sw.js", root).href, { scope: root.pathname, updateViaCache: "none" }).catch(() => undefined);
    const locks = globalThis.navigator.locks;
    if (locks === undefined || typeof locks.request !== "function") { show(element, [WORDS.noLocks]); return; }
    if (globalThis.caches === undefined) { show(element, [WORDS.noCaches]); return; }
    if (!(await takeLock(locks))) {
        show(element, [WORDS.elsewhere]);
        // Once the other tab closes, start afresh, with the newest starter.
        locks.request(LOCK, () => { globalThis.location.reload(); return new Promise(() => {}); }).catch(() => undefined);
        return;
    }
    globalThis.navigator.storage?.persist?.().catch(() => undefined);
    const state = { registry: await readRegistry(caches, root) };
    let attempt = firstAttempt(state.registry, nowMillis());
    if (attempt === undefined) {
        const newest = await fetchManifest(new URL("build.json", root).href);
        if (newest === undefined) { show(element, [WORDS.firstOffline]); return; }
        attempt = { version: newest.version, migrateFrom: [], candidate: false };
    }
    /** @type {Array<Attempt>} */
    const attempts = [];
    for (;;) {
        attempts.push(attempt);
        state.registry = beforeAttempt(state.registry, attempt, nowMillis());
        await writeRegistry(caches, root, state.registry);
        if (attempt.candidate) show(element, [WORDS.updating]);
        const tried = await tryBuild(root, attempt);
        const { registry, step } = afterOutcome(state.registry, attempts, tried.outcome, nowMillis());
        state.registry = registry;
        await writeRegistry(caches, root, state.registry);
        if (step.kind === "mount" && tried.manifest !== undefined && tried.engine !== undefined) {
            const starter = {
                update: () => waitingUpdate(state.registry) ?? null,
                retryUpdate: async () => {
                    state.registry = { ...state.registry, retry: true };
                    await writeRegistry(caches, root, state.registry);
                    globalThis.location.reload();
                },
            };
            await mountBuild(element, root, tried.manifest, tried.engine.raw, starter);
            const look = () => { lookForUpdates(root, state).catch(() => undefined); };
            look();
            setInterval(look, CHECK_MILLIS);
            return;
        }
        tried.engine?.terminate();
        if (step.kind === "try") { attempt = step.attempt; continue; }
        if (step.kind === "missing") { show(element, missingWords(step.version)); return; }
        show(element, ["Volodyslav could not start: " + (step.kind === "fail" ? step.detail : "the app's files did not load.")], {
            label: "Try again", onClick: () => globalThis.location.reload(),
        });
        return;
    }
}

start().catch((error) => {
    const element = document.getElementById("root");
    if (element !== null) show(element, ["Volodyslav could not start: " + String(error)], { label: "Try again", onClick: () => globalThis.location.reload() });
});
