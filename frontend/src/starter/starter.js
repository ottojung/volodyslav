/**
 * The starter page of the browser build (`docs/specs/skrynia-browser-runtime.md`,
 * "Installing and updating the app"). It belongs to no build and never touches the
 * data itself.
 *
 * It takes the Web Lock, so only this tab runs an engine, and holds it for the life of
 * the tab. It tries a waiting update first: the new build's engine migrates from the
 * build the data was last opened with, or stays away and says why; an update that runs
 * long can be skipped. Then it opens the build of the version the data is at, so code
 * and data always match. It mounts that build's screens, records it as `live`, and only
 * then removes builds no longer needed. While the app is open, and also when nothing
 * could start, it downloads a new release beside the running one, which the next start
 * tries (`choose.js`, `registry.js`). What it keeps of these is a hint, written as far
 * as the browser's storage lets it: a start whose writes fail goes on, as the version
 * stored in the data decides which build opens.
 */

import { afterOutcome, beforeAttempt, firstAttempt } from "./choose.js";
import { buildFileUrl, fetchManifest, lookForUpdates, readRegistry, registryFromBuilds, writeRegistry } from "./registry.js";
import { loadEntry } from "./contract.js";
import { mountBuild, retryUpdate, starterHandle } from "./mount.js";
import { takeTabLock } from "./lock.js";

/** @typedef {import('./choose.js').Attempt} Attempt */
/** @typedef {import('./choose.js').Outcome} Outcome */
/** @typedef {import('./choose.js').Registry} Registry */
/** @typedef {import('./registry.js').Manifest} Manifest */
/** @typedef {{ raw: object, terminate: () => void }} Engine */

const CHECK_MILLIS = 60 * 60 * 1000;
/** An update running this long offers "Skip for now". */
const SKIP_OFFER_MILLIS = 20 * 1000;
/** The note that this browser's storage refused a write, shown above the app. */
const STORAGE_NOTE = "volodyslav-storage-note";

const WORDS = {
    noLocks: "This browser cannot make sure Volodyslav runs in one tab only, so it does not start here. Open it in a current version of Chrome, Firefox or Safari.",
    elsewhere: "Volodyslav is open in another tab. To use it in this tab instead, close the other one, then press the button.",
    useHere: "Use it here",
    noCaches: "This browser cannot keep Volodyslav's files, so it does not start here. Open it in a current version of Chrome, Firefox or Safari.",
    firstOffline: "Volodyslav could not be fetched from vau.place. Press Try again once this browser is online.",
    updating: "Updating Volodyslav to a new version…",
    updatingLong: "This is taking a while. You can skip the update for now: this version opens as it is, with every entry, and the update is tried again later.",
    skip: "Skip for now",
    tryAgain: "Try again",
    storageFull: "This browser's storage for Volodyslav is full. Volodyslav opens as it is, but it may fail to save new entries, and it cannot download a new version. Free some space on this device, or set a lower storage limit in Settings.",
};

/** @param {string} version */
function missingWords(version) {
    return [
        `This browser's data was last opened by Volodyslav ${version}, and the app's files of that version are neither in this browser nor could be fetched from vau.place.`,
        "Nothing is opened or changed until they are here. Press Try again once this browser is online, and they are fetched from vau.place.",
        "Only if vau.place no longer has them: the data can be loaded into this browser again from another owner device, with a restore link, after clearing this site's data here. Clearing this site's data deletes every entry saved in this browser that has not reached vau.place yet, so do it only when the restore link is ready.",
    ];
}

/** The button that starts the app again in a fresh page. */
const TRY_AGAIN = { label: WORDS.tryAgain, onClick: () => globalThis.location.reload() };

function nowMillis() {
    return performance.timeOrigin + performance.now();
}

/** The app's own address, which the starter page names (`index.html`). */
function appRoot() {
    const meta = document.querySelector('meta[name="volodyslav-root"]');
    return new URL(meta?.getAttribute("content") ?? "/", globalThis.location.href);
}

/** @param {unknown} error */
function isQuotaError(error) {
    return error !== null && typeof error === "object" && "name" in error && error.name === "QuotaExceededError";
}

/**
 * Say above the app that this browser's storage refused a write, once.
 * @param {HTMLElement} element
 * @param {unknown} error
 */
function noteStorage(element, error) {
    if (document.getElementById(STORAGE_NOTE) !== null) return;
    const note = document.createElement("p");
    note.id = STORAGE_NOTE;
    note.setAttribute("role", "status");
    note.textContent = isQuotaError(error) ? WORDS.storageFull : `Volodyslav could not write to this browser's storage (${String(error)}). It opens as it is, but it may not keep what it learned about updates.`;
    element.before(note);
}

/**
 * Keep the registry as far as the storage lets it, and say so when it does not.
 * @param {HTMLElement} element
 * @param {URL} root
 * @param {Registry} registry
 */
async function keepRegistry(element, root, registry) {
    await writeRegistry(caches, root, registry).catch((error) => noteStorage(element, error));
}

/** Whether this page is the camera hop's, which a photo in progress loads. */
function cameraHop() {
    return new URL(globalThis.location.href).searchParams.has("request_identifier");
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
 * Load the build of `attempt` and start its engine; `signal` ends its worker before it
 * answers.
 * @param {URL} root
 * @param {Attempt} attempt
 * @param {AbortSignal} signal
 * @returns {Promise<{ engine: Engine | undefined, manifest: Manifest | undefined, outcome: Outcome }>}
 */
async function tryBuild(root, attempt, signal) {
    const { version } = attempt;
    const manifest = await fetchManifest(fetch, buildFileUrl(root, version, "build.json"));
    if (manifest === undefined || manifest.version !== version) {
        return { engine: undefined, manifest: undefined, outcome: { kind: "missing", detail: `The files of ${version} are not here.` } };
    }
    // Its files are here or on vau.place, so an entry that does not load is a fault of
    // the build, which counts as its failure, not as files missing.
    let openEngine;
    try {
        openEngine = (await loadEntry(document, buildFileUrl(root, version, manifest.boot), "boot", version))["openEngine"];
    } catch (error) {
        return { engine: undefined, manifest, outcome: { kind: "crashed", detail: `The app's files of ${version} did not load (${String(error)}).` } };
    }
    if (typeof openEngine !== "function") return { engine: undefined, manifest, outcome: { kind: "crashed", detail: `The app's files of ${version} start no engine.` } };
    /** @type {unknown} */
    const engine = await Promise.resolve(openEngine(attempt.migrateFrom, signal)).catch((error) => ({ answer: { status: "crashed", detail: String(error) }, terminate: undefined }));
    return { ...readEngine(engine), manifest };
}

/**
 * Try a build, and an update with a way out: after a while "Skip for now" ends its
 * worker. That is safe whenever it happens: the switch to the new version is one write,
 * made or not, and the next build tried opens the data at whichever version it is. An
 * update has no time limit of its own, as a long migration on a slow phone is no fault.
 * @param {HTMLElement} element
 * @param {URL} root
 * @param {Attempt} attempt
 * @returns {Promise<{ engine: Engine | undefined, manifest: Manifest | undefined, outcome: Outcome }>}
 */
async function tryWithWayOut(element, root, attempt) {
    const controller = new AbortController();
    if (!attempt.candidate) return await tryBuild(root, attempt, controller.signal);
    let done = false;
    show(element, [WORDS.updating]);
    const offer = setTimeout(() => {
        show(element, [WORDS.updating, WORDS.updatingLong], { label: WORDS.skip, onClick: () => { if (!done) controller.abort(); } });
    }, SKIP_OFFER_MILLIS);
    try {
        const tried = await tryBuild(root, attempt, controller.signal);
        if (controller.signal.aborted && tried.outcome.kind === "crashed") return { ...tried, outcome: { kind: "skipped" } };
        return tried;
    } finally {
        done = true;
        clearTimeout(offer);
    }
}

/**
 * Look for a new release now and hourly. When nothing could start, say why, with a
 * button that starts again and tries a downloaded update whatever its last try said.
 * @param {HTMLElement} element
 * @param {URL} root
 * @param {{ registry: Registry }} state
 * @param {{ failure: string | undefined, prune: boolean }} how
 */
function keepLooking(element, root, state, how) {
    const { failure } = how;
    const say = () => {
        if (failure === undefined) return;
        const update = firstAttempt({ ...state.registry, retry: true }, nowMillis());
        const words = update?.candidate === true ? [failure, `Volodyslav ${update.version} is downloaded, and is tried when you start again.`] : [failure];
        show(element, words, { label: WORDS.tryAgain, onClick: () => { retryUpdate(state, root).catch(() => globalThis.location.reload()); } });
    };
    say();
    // Offline a look fails at once; only a full storage is worth a word.
    const look = () => {
        lookForUpdates(caches, fetch, root, state, { prune: how.prune }).then(say, (error) => { if (isQuotaError(error)) noteStorage(element, error); });
    };
    look();
    setInterval(look, CHECK_MILLIS);
}

async function start() {
    const element = document.getElementById("root");
    if (element === null) return;
    const root = appRoot();
    // Every start asks for a new starter, so a fixed one is fetched at once.
    globalThis.navigator.serviceWorker?.register(new URL("sw.js", root).href, { scope: root.pathname, updateViaCache: "none" })
        .then((registration) => registration.update()).catch(() => undefined);
    const locks = globalThis.navigator.locks;
    if (locks === undefined || typeof locks.request !== "function") { show(element, [WORDS.noLocks]); return; }
    if (globalThis.caches === undefined) { show(element, [WORDS.noCaches]); return; }
    const held = await takeTabLock(locks);
    if (!held) {
        // This tab waits for no lock, so it never takes the app from a tab in use.
        show(element, [WORDS.elsewhere], { label: WORDS.useHere, onClick: () => globalThis.location.reload() });
        return;
    }
    globalThis.navigator.storage?.persist?.().catch(() => undefined);
    const stored = await readRegistry(caches, root);
    const state = { registry: stored.live === undefined && stored.next === undefined ? await registryFromBuilds(caches, root) : stored };
    let attempt = firstAttempt(state.registry, nowMillis());
    // The camera hop loads a page in the middle of a photo, which opens the data's
    // build as it is; the update waits for a start of its own.
    if (attempt?.candidate === true && cameraHop()) attempt = { version: state.registry.live ?? attempt.version, migrateFrom: [], candidate: false };
    if (attempt === undefined) {
        const newest = await fetchManifest(fetch, new URL("build.json", root).href);
        if (newest === undefined) { show(element, [WORDS.firstOffline], TRY_AGAIN); return; }
        attempt = { version: newest.version, migrateFrom: [], candidate: false };
    }
    /** @type {Array<Attempt>} */
    const attempts = [];
    for (;;) {
        attempts.push(attempt);
        state.registry = beforeAttempt(state.registry, attempt, nowMillis());
        await keepRegistry(element, root, state.registry);
        const tried = await tryWithWayOut(element, root, attempt);
        const { registry, step } = afterOutcome(state.registry, attempts, tried.outcome, nowMillis());
        state.registry = registry;
        await keepRegistry(element, root, state.registry);
        if (step.kind === "mount" && tried.manifest !== undefined && tried.engine !== undefined) {
            const failed = await mountBuild(element, root, tried.manifest, tried.engine.raw, starterHandle(state, root)).then(() => undefined, (error) => error);
            // The data's build is live whether or not its screens load, so a fixed
            // release still comes, and the next start tries it.
            keepLooking(element, root, state, { failure: failed === undefined ? undefined : `Volodyslav could not start: the screens of ${tried.manifest.version} did not load (${String(failed)}).`, prune: true });
            return;
        }
        tried.engine?.terminate();
        if (step.kind === "try") { attempt = step.attempt; continue; }
        if (step.kind === "missing") { show(element, missingWords(step.version), TRY_AGAIN); return; }
        keepLooking(element, root, state, { failure: "Volodyslav could not start: " + (step.kind === "fail" ? step.detail : "the app's files did not load."), prune: false });
        return;
    }
}

// The page's own fallback (`index.html`) stands aside once this module runs.
document.documentElement.dataset["starter"] = "running";
start().catch((error) => {
    const element = document.getElementById("root");
    if (element !== null) show(element, ["Volodyslav could not start: " + String(error)], TRY_AGAIN);
});
