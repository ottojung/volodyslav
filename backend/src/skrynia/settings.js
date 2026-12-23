/**
 * A device's transport settings: where vau.place is, the secret root, this device's
 * folder name and its grant tokens (`docs/specs/skrynia-grants-and-devices.md`).
 *
 * They live in the transport's own local store, never in the Volodyslav database, so no
 * transport locator becomes persisted Journal state (`$id-4373538486707762`).
 */

const { parseDeviceName, parseRoot } = require("./layout");

/** @typedef {import('./layout').Root} Root */
/** @typedef {import('./layout').DeviceName} DeviceName */

/**
 * The user tokens of the five grants every device holds (decision D4).
 * @typedef {object} DeviceTokens
 * @property {string} own - create, modify, delete on `R/d/<device>/*`.
 * @property {string} reg - create on `R/dev/<device>`.
 * @property {string} media - create on `R/a/*`.
 * @property {string} jobs - create, modify on `R/jobs/*`.
 * @property {string} read - list on `R/*`.
 */

/**
 * @typedef {object} TransportSettings
 * @property {string} endpoint - The grant endpoint, e.g. `https://vau.place/_skrynia/`.
 * @property {string} programId - The grant service's program id.
 * @property {Root} root
 * @property {DeviceName} device
 * @property {string} label - The human name of this device, e.g. "Phone".
 * @property {string} installation - A random name of this installation, chosen when it
 *   joined. A registration names it, so two installations that opened one link can tell
 *   which of them owns the folder.
 * @property {DeviceTokens} tokens
 * @property {string | undefined} ownerToken - Only on owner devices (decision D5).
 * @property {string | undefined} ownerGrantId - The id of the grant the owner token belongs to.
 * @property {string | undefined} inviteToken - Only on owner devices: create, delete on `vy-join/*`.
 * @property {DeviceName | undefined} restoreFrom - The folder this device continues, when
 *   it was re-issued (decision D6). Read once, at its first start.
 */

class TransportSettingsFormatError extends Error {
    /** @param {string} message */
    constructor(message) {
        super("malformed transport settings: " + message);
        this.name = "TransportSettingsFormatError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is TransportSettingsFormatError}
 */
function isTransportSettingsFormatError(object) {
    return object instanceof TransportSettingsFormatError;
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function asRecord(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new TransportSettingsFormatError("not an object");
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = v;
    return out;
}

/**
 * @param {Record<string, unknown>} r
 * @param {string} name
 * @returns {string}
 */
function requiredText(r, name) {
    const value = r[name];
    if (typeof value !== "string" || value.length === 0) {
        throw new TransportSettingsFormatError(name + " is missing");
    }
    return value;
}

/**
 * @param {Record<string, unknown>} r
 * @param {string} name
 * @returns {string | undefined}
 */
function optionalText(r, name) {
    const value = r[name];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw new TransportSettingsFormatError(name + " is not text");
    return value;
}

/**
 * @param {unknown} value
 * @returns {TransportSettings}
 */
function parseTransportSettings(value) {
    const r = asRecord(value);
    if (r["format"] !== 1) throw new TransportSettingsFormatError("unknown format");
    const tokens = asRecord(r["tokens"]);
    const restoreFrom = optionalText(r, "restoreFrom");
    return {
        endpoint: requiredText(r, "endpoint"),
        programId: requiredText(r, "programId"),
        root: parseRoot(requiredText(r, "root")),
        device: parseDeviceName(requiredText(r, "device")),
        label: requiredText(r, "label"),
        installation: requiredText(r, "installation"),
        tokens: {
            own: requiredText(tokens, "own"),
            reg: requiredText(tokens, "reg"),
            media: requiredText(tokens, "media"),
            jobs: requiredText(tokens, "jobs"),
            read: requiredText(tokens, "read"),
        },
        ownerToken: optionalText(r, "ownerToken"),
        ownerGrantId: optionalText(r, "ownerGrantId"),
        inviteToken: optionalText(r, "inviteToken"),
        restoreFrom: restoreFrom === undefined ? undefined : parseDeviceName(restoreFrom),
    };
}

/**
 * @param {TransportSettings} settings
 * @returns {Record<string, unknown>}
 */
function serializeTransportSettings(settings) {
    return {
        format: 1,
        endpoint: settings.endpoint,
        programId: settings.programId,
        root: settings.root.text,
        device: settings.device.name,
        label: settings.label,
        installation: settings.installation,
        tokens: { ...settings.tokens },
        ownerToken: settings.ownerToken ?? null,
        ownerGrantId: settings.ownerGrantId ?? null,
        inviteToken: settings.inviteToken ?? null,
        restoreFrom: settings.restoreFrom === undefined ? null : settings.restoreFrom.name,
    };
}

module.exports = {
    isTransportSettingsFormatError,
    parseTransportSettings,
    serializeTransportSettings,
};
