/**
 * What the screens of a browser build learn from the starter that mounted them
 * (`../starter/starter.js`): whether an update waits, why its last try did not open
 * it, and a way to try it again.
 */

/**
 * @typedef {object} WaitingUpdate
 * @property {string} version
 * @property {{ reason: string, detail: string, atMillis: number } | undefined} failure
 */

/** @type {unknown} */
let linked = undefined;

/**
 * Keep the starter's handle, as `mount` receives it.
 * @param {unknown} starter
 */
export function linkStarter(starter) {
    linked = starter;
}

/**
 * @param {string} name
 * @returns {unknown}
 */
function callLinked(name) {
    if (linked === null || typeof linked !== "object" || !(name in linked)) return undefined;
    const method = Reflect.get(linked, name);
    return typeof method === "function" ? Reflect.apply(method, linked, []) : undefined;
}

/**
 * The update that waits, or `undefined` when none does, or this tab was not started
 * by the starter (the Node build).
 * @returns {WaitingUpdate | undefined}
 */
export function waitingUpdate() {
    const update = callLinked("update");
    if (update === null || typeof update !== "object" || !("version" in update) || typeof update.version !== "string") return undefined;
    const failure = "failure" in update ? update.failure : undefined;
    if (failure === null || typeof failure !== "object") return { version: update.version, failure: undefined };
    const reason = "reason" in failure && typeof failure.reason === "string" ? failure.reason : "error";
    const detail = "detail" in failure && typeof failure.detail === "string" ? failure.detail : "";
    const atMillis = "atMillis" in failure && typeof failure.atMillis === "number" ? failure.atMillis : 0;
    return { version: update.version, failure: { reason, detail, atMillis } };
}

/**
 * The newest release when this browser can't take it as an update by itself, as its
 * name is not ordered after the version the data is at, `live`; `undefined` otherwise.
 * @returns {{ version: string, live: string } | undefined}
 */
export function refusedUpdate() {
    const refused = callLinked("refused");
    if (refused === null || typeof refused !== "object" || !("version" in refused) || !("live" in refused)) return undefined;
    const { version, live } = refused;
    return typeof version === "string" && typeof live === "string" ? { version, live } : undefined;
}

/** Start the app again, trying the waiting update whatever the last try said. */
export async function retryUpdate() {
    await callLinked("retryUpdate");
}
