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
 * stored in the data decides which build opens. But an update runs only once its try is
 * marked, so one that ends the tab does not run at every start, and builds are removed
 * only once the registry names the one just opened.
 */

import { afterOutcome, beforeAttempt, firstAttempt } from "./choose.js";
import { buildFileUrl, completeBuilds, fetchManifest, lookForUpdates, readRegistry, registryFromBuilds, writeRegistry } from "./registry.js";
import { loadEntry } from "./contract.js";
import { mountBuild, retryUpdate, starterHandle } from "./mount.js";
import { takeTabLock } from "./lock.js";
import { WORDS, isQuotaError, missingWords, noteStorage, show } from "./page.js";

/** @typedef {import('./choose.js').Attempt} Attempt */
/** @typedef {import('./choose.js').Outcome} Outcome */
/** @typedef {import('./choose.js').Registry} Registry */
/** @typedef {import('./registry.js').Manifest} Manifest */
/** @typedef {{ raw: object, terminate: () => void }} Engine */

const CHECK_MILLIS = 60 * 60 * 1000;
/** An update running this long offers "Skip for now". */
const SKIP_OFFER_MILLIS = 20 * 1000;
/** How long "Try again" waits for a look for updates still running. */
const LOOK_WAIT_MILLIS = 60 * 1000;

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

/**
 * Keep the registry as far as the storage lets it, and say so when it does not.
 * @param {HTMLElement} element
 * @param {URL} root
 * @param {Registry} registry
 * @returns {Promise<boolean>} - Whether it was kept.
 */
async function keepRegistry(element, root, registry) {
    return await writeRegistry(caches, root, registry).then(() => true, (error) => {
        noteStorage(element, error);
        return false;
    });
}

/**
 * The build of the version the data is at, as far as the registry knows, opened with
 * nothing to migrate from.
 * @param {Registry} registry
 * @param {Attempt} attempt
 * @returns {Attempt}
 */
function dataBuild(registry, attempt) {
    return { version: registry.live ?? attempt.version, migrateFrom: [], candidate: false };
}

/** Whether this page is the camera hop's, which a photo in progress loads. */
function cameraHop() {
    return new URL(globalThis.location.href).searchParams.has("request_identifier");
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
    // An engine that could not open for a full storage says so (`engine/boot.js`).
    return { engine: handle, outcome: { kind: "crashed", detail: text("detail") || "The engine stopped.", storageFull: text("reason") === "storage-full" } };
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
 * Wait for `looking`, at most `LOOK_WAIT_MILLIS`, as a look that never ends may hold
 * nobody back.
 * @param {Promise<void>} looking
 */
async function waitForLook(looking) {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer = undefined;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, LOOK_WAIT_MILLIS); });
    try {
        await Promise.race([looking, limit]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Look for a new release now and hourly. When nothing could start, say why, with a
 * button that starts again and tries a downloaded update whatever its last try said;
 * pressed while a look runs, it waits for that look, so a fix being downloaded is the
 * one tried.
 * @param {HTMLElement} element
 * @param {URL} root
 * @param {{ registry: Registry }} state
 * @param {{ failure: Array<string> | undefined, prune: boolean }} how
 */
function keepLooking(element, root, state, how) {
    const { failure } = how;
    let looking = Promise.resolve();
    let busy = false;
    const again = () => {
        if (busy && failure !== undefined) show(element, [...failure, WORDS.looking]);
        waitForLook(looking).then(() => retryUpdate(state, root)).catch(() => globalThis.location.reload());
    };
    const say = () => {
        if (failure === undefined) return;
        const update = firstAttempt({ ...state.registry, retry: true }, nowMillis());
        const words = update?.candidate === true ? [...failure, `Volodyslav ${update.version} is downloaded, and is tried when you start again.`] : failure;
        show(element, words, { label: WORDS.tryAgain, onClick: again });
    };
    say();
    // Offline a look fails at once; only a full storage is worth a word.
    const look = () => {
        busy = true;
        looking = lookForUpdates(caches, fetch, root, state, { prune: how.prune })
            .then(say, (error) => { if (isQuotaError(error)) noteStorage(element, error); })
            .finally(() => { busy = false; });
    };
    look();
    setInterval(look, CHECK_MILLIS);
}

/**
 * Another complete build here to try when the data's build is missing: its engine
 * opens only its own version, or answers the one the data is at.
 * @param {URL} root
 * @param {Array<Attempt>} attempts
 * @returns {Promise<Attempt | undefined>}
 */
async function otherBuild(root, attempts) {
    const tried = (/** @type {string} */ version) => attempts.some((attempt) => attempt.version === version && attempt.migrateFrom.length === 0);
    const version = (await completeBuilds(caches, root)).find((complete) => !tried(complete));
    return version === undefined ? undefined : { version, migrateFrom: [], candidate: false };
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
    if (attempt?.candidate === true && cameraHop()) attempt = dataBuild(state.registry, attempt);
    if (attempt === undefined) {
        const newest = await fetchManifest(fetch, new URL("build.json", root).href);
        if (newest === undefined) { show(element, [WORDS.firstOffline], TRY_AGAIN); return; }
        attempt = { version: newest.version, migrateFrom: [], candidate: false };
    }
    /** @type {Array<Attempt>} */
    const attempts = [];
    /** The latest version whose build is neither here nor on vau.place. @type {string | undefined} */
    let missing = undefined;
    for (;;) {
        const before = beforeAttempt(state.registry, attempt, nowMillis());
        // An update runs only once it is marked interrupted, so one that ends the tab or
        // fails on a full storage is not run again at every start.
        if (!(await keepRegistry(element, root, before)) && attempt.candidate) { attempt = dataBuild(state.registry, attempt); continue; }
        attempts.push(attempt);
        state.registry = before;
        const tried = await tryWithWayOut(element, root, attempt);
        const { registry, step } = afterOutcome(state.registry, attempts, tried.outcome, nowMillis());
        state.registry = registry;
        const kept = await keepRegistry(element, root, state.registry);
        if (step.kind === "mount" && tried.manifest !== undefined && tried.engine !== undefined) {
            const failed = await mountBuild(element, root, tried.manifest, tried.engine.raw, starterHandle(state, root)).then(() => undefined, (error) => error);
            // The data's build is live whether or not its screens load, so a fixed
            // release still comes, and the next start tries it. Other builds go only
            // once the registry here names this one live: until then the next start may
            // try the build it named before.
            keepLooking(element, root, state, { failure: failed === undefined ? undefined : [`Volodyslav could not start: the screens of ${tried.manifest.version} did not load (${String(failed)}).`], prune: kept });
            return;
        }
        tried.engine?.terminate();
        if (step.kind === "try") { attempt = step.attempt; continue; }
        if (step.kind === "missing") missing = step.version;
        // With the data's build missing, another build here may be the data's own.
        const other = missing === undefined ? undefined : await otherBuild(root, attempts);
        if (other !== undefined) { attempt = other; continue; }
        if (missing !== undefined) { show(element, missingWords(missing), TRY_AGAIN); return; }
        const full = tried.outcome.kind === "crashed" && tried.outcome.storageFull === true;
        const failure = full ? WORDS.storageFullStart : ["Volodyslav could not start: " + (step.kind === "fail" ? step.detail : "the app's files did not load.")];
        keepLooking(element, root, state, { failure, prune: false });
        return;
    }
}

// The page's own fallback (`index.html`) stands aside once this module runs.
document.documentElement.dataset["starter"] = "running";
start().catch((error) => {
    const element = document.getElementById("root");
    if (element !== null) show(element, ["Volodyslav could not start: " + String(error)], TRY_AGAIN);
});
