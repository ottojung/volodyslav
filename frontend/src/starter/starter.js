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
 * then removes builds no longer needed. From the start of the page, while the app is
 * open, and also when nothing could start, it downloads a new release beside the
 * running one, which the next start tries (`choose.js`, `registry.js`). What it keeps of
 * these is a hint, written as far as the browser's storage lets it: a start whose
 * writes fail goes on, as the version stored in the data decides which build opens.
 * But an update runs only once its try is marked, so one that ends the tab does not run
 * at every start, and a build is removed only when it is neither the one just opened
 * nor one the registry here names.
 */

import { afterOutcome, beforeAttempt, firstAttempt, recheckDue } from "./choose.js";
import { buildFileUrl, completeBuilds, download, downloadNewest, fetchBuildManifest, fetchManifest, isComplete, lookForUpdates, readRegistry, registryFromBuilds, writeRegistry } from "./registry.js";
import { loadEntry } from "./contract.js";
import { mountBuild, retryUpdate, starterHandle } from "./mount.js";
import { takeTabLock } from "./lock.js";
import { WORDS, isQuotaError, linkMissingWords, missingWords, noteStorage, screensFailedWords, show, startFailedWords, uncheckedWords } from "./page.js";

/** @typedef {import('./choose.js').Attempt} Attempt */
/** @typedef {import('./choose.js').Outcome} Outcome */
/** @typedef {import('./choose.js').Registry} Registry */
/** @typedef {import('./registry.js').Manifest} Manifest */
/** @typedef {{ raw: object, terminate: () => void }} Engine */

const CHECK_MILLIS = 60 * 60 * 1000;
/** An update running this long offers "Skip for now"; the data's own open, "Try again". */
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
 * The engine an entry's `openEngine` gave, and what it answered; an engine of another
 * build than `version` counts as a crash, as its own version would decide the migration.
 * @param {unknown} engine
 * @param {string} version
 * @returns {{ engine: Engine | undefined, outcome: Outcome }}
 */
function readEngine(engine, version) {
    if (engine === null || typeof engine !== "object" || !("answer" in engine) || !("terminate" in engine)) {
        return { engine: undefined, outcome: { kind: "crashed", detail: "The build answered no engine." } };
    }
    const terminate = engine.terminate;
    const answer = engine.answer;
    const handle = { raw: engine, terminate: () => { if (typeof terminate === "function") terminate(); } };
    if ("build" in engine && engine.build !== version) {
        return { engine: handle, outcome: { kind: "crashed", detail: `The engine of ${version} is of another build (${String(engine.build)}).` } };
    }
    if (answer === null || typeof answer !== "object" || !("status" in answer)) {
        return { engine: handle, outcome: { kind: "crashed", detail: "The engine gave no answer." } };
    }
    const text = (/** @type {string} */ name) => (name in answer && typeof Reflect.get(answer, name) === "string" ? String(Reflect.get(answer, name)) : "");
    if (answer.status === "open") return { engine: handle, outcome: { kind: "open" } };
    if (answer.status === "stayed") {
        const stored = text("storedVersion");
        const fromLink = "fromLink" in answer && answer.fromLink === true;
        return { engine: handle, outcome: { kind: "stayed", storedVersion: stored === "" ? undefined : stored, reason: text("reason"), detail: text("detail"), fromLink } };
    }
    // The engine switched the data to its version, then did not start (`engine_open.js`).
    // An engine that could not open for a full storage says so, then as when it crashed
    // (`engine/boot.js`).
    const storageFull = text("reason") === "storage-full";
    if (answer.status === "failed") return { engine: handle, outcome: { kind: "failed", detail: text("detail"), storageFull } };
    return { engine: handle, outcome: { kind: "crashed", detail: text("detail") || "The engine stopped.", storageFull } };
}

/**
 * `promise`, or a refusal as soon as `signal` aborts, whichever comes first.
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
function untilAborted(promise, signal) {
    return new Promise((resolve, reject) => {
        const stop = () => { reject(new Error("The try was ended.")); };
        if (signal.aborted) stop();
        signal.addEventListener("abort", stop, { once: true });
        promise.then(resolve, reject).finally(() => { signal.removeEventListener("abort", stop); });
    });
}

/**
 * A signal that aborts once `first` or `second` does.
 * @param {AbortSignal} first
 * @param {AbortSignal | null | undefined} second
 * @returns {AbortSignal}
 */
function abortedByEither(first, second) {
    if (second === null || second === undefined) return first;
    const controller = new AbortController();
    const end = () => { controller.abort(); };
    for (const signal of [first, second]) {
        if (signal.aborted) end();
        else signal.addEventListener("abort", end, { once: true });
    }
    return controller.signal;
}

/**
 * Load the build of `attempt` and start its engine; `signal` ends its download and its
 * worker before it answers. Each fetch it makes is ended by `signal`, and also by the
 * signal the registry gives it, which ends a fetch that stalls (`registry.js`).
 * @param {URL} root
 * @param {Attempt} attempt
 * @param {AbortSignal} signal
 * @returns {Promise<{ engine: Engine | undefined, manifest: Manifest | undefined, outcome: Outcome }>}
 */
async function tryBuild(root, attempt, signal) {
    const { version } = attempt;
    /** @type {typeof fetch} */
    const fetchUntilEnded = (input, init) => fetch(input, { ...init, signal: abortedByEither(signal, init?.signal) });
    // A `build.json` damaged in the build's cache is fetched again past it.
    const manifest = await fetchBuildManifest(fetchUntilEnded, root, version);
    if (manifest === undefined) {
        return { engine: undefined, manifest: undefined, outcome: { kind: "missing", detail: `The files of ${version} are not here.` } };
    }
    // A build that may migrate the data runs only from its whole cache, every file
    // checked against its hash, so its engine is the one its name says; a plain open,
    // which writes nothing it does not own, may take a file from vau.place. "Skip for
    // now" ends the download too, also one it waits for (`download`).
    if (attempt.migrateFrom.length > 0) {
        const whole = await untilAborted(download(caches, fetchUntilEnded, root, manifest), signal).then(() => true, () => false);
        if (!whole) return { engine: undefined, manifest: undefined, outcome: { kind: "missing", detail: `The files of ${version} are not all here, checked.` } };
    }
    // Its files are here or on vau.place, so an entry that does not load is a fault of
    // the build, which counts as its failure, not as files missing.
    let openEngine;
    try {
        openEngine = (await loadEntry(document, buildFileUrl(root, version, manifest.boot), "boot", version))["openEngine"];
    } catch {
        // The browser's own text names the file's whole address, which says nothing more.
        return { engine: undefined, manifest, outcome: { kind: "crashed", detail: `The app's files of ${version} did not load. Nothing saved is lost.` } };
    }
    if (typeof openEngine !== "function") return { engine: undefined, manifest, outcome: { kind: "crashed", detail: `The app's files of ${version} start no engine. Nothing saved is lost.` } };
    /** @type {unknown} */
    const engine = await Promise.resolve(openEngine(attempt.migrateFrom, signal)).catch((error) => ({ answer: { status: "crashed", detail: String(error) }, terminate: undefined }));
    return { ...readEngine(engine, version), manifest };
}

/**
 * Try a build with a way out. After a while an update offers "Skip for now", which ends
 * its worker: that is safe whenever it happens, as the switch to the new version is one
 * write, made or not, and the next build tried opens the data at whichever version it
 * is. An update has no time limit of its own, as a long migration on a slow phone is no
 * fault. The data's own open that runs as long says so, with "Try again", which starts
 * afresh; there is nothing to skip to.
 * @param {HTMLElement} element
 * @param {URL} root
 * @param {Attempt} attempt
 * @returns {Promise<{ engine: Engine | undefined, manifest: Manifest | undefined, outcome: Outcome }>}
 */
async function tryWithWayOut(element, root, attempt) {
    const controller = new AbortController();
    if (!attempt.candidate) {
        const slow = setTimeout(() => { show(element, [WORDS.openingLong], TRY_AGAIN); }, SKIP_OFFER_MILLIS);
        try {
            return await tryBuild(root, attempt, controller.signal);
        } finally {
            clearTimeout(slow);
        }
    }
    let done = false;
    show(element, [WORDS.updating]);
    const offer = setTimeout(() => {
        show(element, [WORDS.updating, WORDS.updatingLong], { label: WORDS.skip, onClick: () => { if (!done) controller.abort(); } });
    }, SKIP_OFFER_MILLIS);
    try {
        const tried = await tryBuild(root, attempt, controller.signal);
        // Skipped during its download, its files read as not all here: that is the skip.
        const ended = tried.outcome.kind === "crashed" || tried.outcome.kind === "missing";
        if (controller.signal.aborted && ended) return { ...tried, outcome: { kind: "skipped" } };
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
 * pressed, it starts a fresh look, after any that runs, and waits for it, so a fix
 * being downloaded, or one vau.place has once the browser is back online, is the one
 * tried. Looks run one after the other. A download is offered as the fix only when
 * this start did not try it, so a build that just failed is never named as what comes
 * next.
 * @param {HTMLElement} element
 * @param {URL} root
 * @param {{ registry: Registry, refused?: string }} state
 * @param {{ failure: Array<string> | undefined, prune: boolean, tried: Array<string>, early: Promise<void> }} how
 *   - `early` is the download this start began as it began, which the first look waits for.
 */
function keepLooking(element, root, state, how) {
    const { failure } = how;
    let looking = Promise.resolve();
    let first = how.early;
    const again = () => {
        if (failure !== undefined) show(element, [...failure, WORDS.looking]);
        look();
        waitForLook(looking).then(() => retryUpdate(state, root)).catch(() => globalThis.location.reload());
    };
    /** @param {Array<string>} [extra] */
    const say = (extra = []) => {
        if (failure === undefined) return;
        const update = firstAttempt({ ...state.registry, retry: true }, nowMillis());
        const fix = update?.candidate === true && !how.tried.includes(update.version) ? update.version : undefined;
        const words = fix === undefined ? failure : [...failure, `Volodyslav ${fix} is downloaded, and is tried when you start again.`];
        show(element, [...words, ...extra], { label: WORDS.tryAgain, onClick: again });
    };
    say();
    // Offline a look fails at once; only a full storage is worth a word: above the app,
    // or on the page that says nothing could start, as no fix can come then.
    const noRoom = (/** @type {unknown} */ error) => {
        if (!isQuotaError(error)) return;
        if (failure === undefined) noteStorage(element, error);
        else if (failure !== WORDS.storageFullStart) say([WORDS.noRoomForFix]);
    };
    const look = () => {
        // Where nothing could start, or the screens did not load, the live build's files
        // are checked again, so a file damaged in its cache is fetched before "Try again";
        // and at most once a day otherwise, so is one that stops nothing at the start, as
        // a style sheet or a chunk loaded later does (`recheckDue`).
        const after = first;
        looking = looking.then(() => after).then(() => {
            const at = nowMillis();
            const recheck = failure !== undefined || recheckDue(state.registry, at);
            return lookForUpdates(caches, fetch, root, state, { prune: how.prune, recheck, nowMillis: at });
        })
            .then(() => say(), noRoom)
            .catch(() => undefined);
        first = Promise.resolve();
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
    // The newest release downloads beside whatever opens, from the very start, so a
    // device used only in short sessions still gets it; the first look for updates waits
    // for it and records it (`keepLooking`). A failure here is that look's to say.
    const early = downloadNewest(caches, fetch, root, state.registry).catch(() => undefined);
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
    /** Whether the data's build could not open for a full storage, this start. */
    let full = false;
    for (;;) {
        const before = beforeAttempt(state.registry, attempt, nowMillis());
        // An update runs only once it is marked interrupted, so one that ends the tab or
        // fails on a full storage is not run again at every start.
        if (!(await keepRegistry(element, root, before)) && attempt.candidate) { attempt = dataBuild(state.registry, attempt); continue; }
        attempts.push(attempt);
        state.registry = before;
        const tried = await tryWithWayOut(element, root, attempt);
        if (!attempt.candidate && (tried.outcome.kind === "crashed" || tried.outcome.kind === "failed") && tried.outcome.storageFull === true) full = true;
        // Where an answer gives up on opening, another whole build here is tried
        // (`choose.js`, `orAnotherBuild`).
        const here = await completeBuilds(caches, root).catch(() => []);
        const { registry, step } = afterOutcome(state.registry, attempts, tried.outcome, nowMillis(), here);
        state.registry = registry;
        await keepRegistry(element, root, state.registry);
        if (step.kind === "mount" && tried.manifest !== undefined && tried.engine !== undefined) {
            const failed = await mountBuild(element, root, tried.manifest, tried.engine.raw, starterHandle(state, root)).then(() => undefined, (error) => error);
            // The data's build is live whether or not its screens load, so a fixed
            // release still comes, and the next start tries it. Every other build goes
            // but those the registry here names, which the next start may try, also when
            // the registry could not be written (`registry.js`, `lookForUpdates`).
            keepLooking(element, root, state, { failure: failed === undefined ? undefined : screensFailedWords(tried.manifest.version, failed), prune: true, tried: attempts.map((other) => other.version), early });
            return;
        }
        tried.engine?.terminate();
        if (step.kind === "try") {
            missing = step.missing ?? missing;
            attempt = step.attempt.candidate && cameraHop() ? dataBuild(state.registry, step.attempt) : step.attempt;
            continue;
        }
        // A restore link's data whose own build can't be had: the page speaks of the
        // link's data, which this browser never held.
        if (step.kind === "missing" && step.link === true) { show(element, linkMissingWords(step.version), TRY_AGAIN); return; }
        if (step.kind === "missing") missing = step.version;
        // The page that says the data's build is missing looks for updates too, as every
        // page that says nothing could start does, so the build, or a newer release, is
        // fetched once vau.place has it, and its "Try again" tries the update.
        // A build whose `build.json` is here, but could not be read and fetched again, has
        // its files here, unchecked.
        const unchecked = missing !== undefined && await isComplete(caches, root, missing).catch(() => false);
        const failure = missing !== undefined ? (unchecked ? uncheckedWords(missing) : missingWords(missing))
            : full ? WORDS.storageFullStart : startFailedWords(step.kind === "fail" ? step.detail : "the app's files did not load.");
        keepLooking(element, root, state, { failure, prune: false, tried: attempts.map((other) => other.version), early });
        return;
    }
}

// The page's own fallback (`index.html`) stands aside once this module runs.
document.documentElement.dataset["starter"] = "running";
start().catch((error) => {
    const element = document.getElementById("root");
    // Firefox refuses even to list the caches of a site over its share, with an
    // exception of its own (`page.js`, `isQuotaError`).
    if (element !== null) show(element, isQuotaError(error) ? WORDS.storageFullRead : ["Volodyslav could not start: " + String(error)], TRY_AGAIN);
});
