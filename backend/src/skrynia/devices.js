/**
 * Grants, devices and invitations (`docs/specs/skrynia-grants-and-devices.md`).
 *
 * ```
 * root (operator)
 * ├── G_app     R/*        create modify delete list delegate subscribe
 * │   └── per device: own R/d/<dev>/* (create modify delete), reg R/dev/<dev> (create),
 * │                   media R/a/* (create), jobs R/jobs/* (create modify), read R/* (list)
 * └── G_invite  vy-join/*  create delete
 * ```
 *
 * Five narrow grants per device (decision D4) make the server itself enforce that only
 * a device writes its own folder. The owner token (`G_app`'s user token) stays on owner
 * devices (decision D5) and is used only here, never to publish. Each device's issuer
 * tokens are kept in `R/admin/<dev>` so any owner device can manage any device (D20).
 */

const { bytesToHex, fromUtf8, randomBytes, randomLetters, utf8 } = require("./bytes");
const { isRefusal } = require("./errors");
const layout = require("./layout");
const { createInvitation } = require("./invitation");

/** @typedef {import('./client').GrantClient} GrantClient */
/** @typedef {import('./layout').Root} Root */
/** @typedef {import('./layout').DeviceName} DeviceName */
/** @typedef {import('./settings').TransportSettings} TransportSettings */
/** @typedef {import('./settings').DeviceTokens} DeviceTokens */
/** @typedef {{ maxBytes: number, maxObjects: number }} GrantLimits */
/** @typedef {{ grantId: string, issuerToken: string, userId: string }} IssuedRole */
/** @typedef {Record<keyof DeviceTokens, IssuedRole>} DeviceIssuers */

/** @typedef {keyof DeviceTokens} DeviceRole */

/** @type {ReadonlyArray<{ role: DeviceRole, scope: (root: Root, device: DeviceName) => string, operations: Array<string> }>} */
const DEVICE_GRANTS = [
    { role: "own", scope: layout.deviceFolderScope, operations: ["create", "modify", "delete"] },
    { role: "reg", scope: layout.registrationKey, operations: ["create"] },
    { role: "media", scope: (root) => layout.mediaScope(root), operations: ["create"] },
    { role: "jobs", scope: (root) => layout.jobsScope(root), operations: ["create", "modify"] },
    { role: "read", scope: (root) => layout.rootScope(root), operations: ["list"] },
];

class GrantReplyError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = "GrantReplyError";
    }
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string}
 */
function textField(value, name) {
    const field = value !== null && typeof value === "object" && name in value ? Reflect.get(value, name) : undefined;
    if (typeof field !== "string") throw new GrantReplyError("grant reply lacks " + name);
    return field;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {number}
 */
function numberField(value, name) {
    const field = value !== null && typeof value === "object" && name in value ? Reflect.get(value, name) : undefined;
    if (typeof field !== "number") throw new GrantReplyError("grant reply lacks " + name);
    return field;
}

/**
 * Delegate one grant and issue its user token.
 * @param {GrantClient} client
 * @param {string} token - The parent's user token.
 * @param {string} locations
 * @param {Array<string>} operations
 * @param {GrantLimits} limits
 * @returns {Promise<{ issued: IssuedRole, userToken: string }>}
 */
async function delegateWithToken(client, token, locations, operations, limits) {
    const grant = await client.operation("delegate", {
        token, locations, operations, maxBytes: limits.maxBytes, maxObjects: limits.maxObjects,
    });
    const grantId = textField(grant, "id");
    const issuerToken = textField(grant, "issuerToken");
    const user = await client.operation("issueToken", { token: issuerToken, id: grantId });
    return { issued: { grantId, issuerToken, userId: textField(user, "userId") }, userToken: textField(user, "userToken") };
}

/**
 * The owner grant's own limits; every device grant gets the same, so a quota error
 * always surfaces at one place.
 * @param {GrantClient} client
 * @param {string} ownerToken
 * @param {string} ownerGrantId
 * @returns {Promise<GrantLimits>}
 */
async function ownerLimits(client, ownerToken, ownerGrantId) {
    const view = await client.operation("inspect", { token: ownerToken, id: ownerGrantId });
    return { maxBytes: numberField(view, "maxBytes"), maxObjects: numberField(view, "maxObjects") };
}

/**
 * Make the five grants of a new device and keep their issuer tokens in `R/admin/<dev>`.
 * @param {GrantClient} client
 * @param {string} ownerToken
 * @param {string} ownerGrantId
 * @param {Root} root
 * @returns {Promise<{ device: DeviceName, tokens: DeviceTokens, issuers: DeviceIssuers }>}
 */
async function issueDevice(client, ownerToken, ownerGrantId, root) {
    const limits = await ownerLimits(client, ownerToken, ownerGrantId);
    for (;;) {
        const device = layout.parseDeviceName(randomLetters(16));
        try {
            await client.head(layout.registrationKey(root, device));
            continue;
        } catch (error) {
            if (!isRefusal(error, "object_not_found")) throw error;
        }
        /** @type {Partial<DeviceTokens>} */
        const tokens = {};
        /** @type {Partial<DeviceIssuers>} */
        const issuers = {};
        for (const spec of DEVICE_GRANTS) {
            const made = await delegateWithToken(client, ownerToken, spec.scope(root, device), spec.operations, limits);
            tokens[spec.role] = made.userToken;
            issuers[spec.role] = made.issued;
        }
        const { own, reg, media, jobs, read } = tokens;
        const i = issuers;
        if (own === undefined || reg === undefined || media === undefined || jobs === undefined || read === undefined ||
            i.own === undefined || i.reg === undefined || i.media === undefined || i.jobs === undefined || i.read === undefined) {
            throw new GrantReplyError("a device grant was not issued");
        }
        /** @type {DeviceIssuers} */
        const complete = { own: i.own, reg: i.reg, media: i.media, jobs: i.jobs, read: i.read };
        await client.create(ownerToken, layout.adminKey(root, device), utf8(JSON.stringify({ format: 1, issuers: complete })));
        return { device, tokens: { own, reg, media, jobs, read }, issuers: complete };
    }
}

/**
 * @param {GrantClient} client
 * @param {Root} root
 * @param {DeviceName} device
 * @returns {Promise<DeviceIssuers>}
 */
async function readDeviceIssuers(client, root, device) {
    const value = JSON.parse(fromUtf8((await client.get(layout.adminKey(root, device))).value));
    const issuers = value !== null && typeof value === "object" ? Reflect.get(value, "issuers") : undefined;
    /** @param {DeviceRole} role @returns {IssuedRole} */
    const role = (role) => {
        const entry = issuers !== null && typeof issuers === "object" ? Reflect.get(issuers, role) : undefined;
        return { grantId: textField(entry, "grantId"), issuerToken: textField(entry, "issuerToken"), userId: textField(entry, "userId") };
    };
    return { own: role("own"), reg: role("reg"), media: role("media"), jobs: role("jobs"), read: role("read") };
}

/**
 * Stop a device writing: revoke the user token of each of its grants. Its folder is
 * then frozen; its records stay readable.
 * @param {GrantClient} client
 * @param {DeviceIssuers} issuers
 */
async function freezeDevice(client, issuers) {
    for (const issued of Object.values(issuers)) {
        try {
            await client.operation("revokeToken", { token: issued.issuerToken, id: issued.grantId, userId: issued.userId });
        } catch (error) {
            if (!isRefusal(error, "user_not_found") && !isRefusal(error, "grant_not_found")) throw error;
        }
    }
}

/**
 * Remove a device: revoke its grants. Its folder stays (`revokeGrant` never deletes).
 * @param {GrantClient} client
 * @param {DeviceIssuers} issuers
 */
async function removeDevice(client, issuers) {
    for (const issued of Object.values(issuers)) {
        try {
            await client.operation("revokeGrant", { token: issued.issuerToken, id: issued.grantId });
        } catch (error) {
            if (!isRefusal(error, "grant_not_found")) throw error;
        }
    }
}

/**
 * "Add a device" (and, with `restoreFrom`, "Restore device") on an owner device.
 * @param {GrantClient} client
 * @param {TransportSettings} settings - An owner device's settings.
 * @param {{ appUrl: string, label: string, expires: string, restoreFrom?: DeviceName, owner?: boolean }} request
 * @returns {Promise<{ link: string, device: DeviceName, invitationKey: string }>}
 */
async function inviteDevice(client, settings, request) {
    const { ownerToken, ownerGrantId, inviteToken } = settings;
    if (ownerToken === undefined || ownerGrantId === undefined || inviteToken === undefined) {
        throw new GrantReplyError("only an owner device can add devices");
    }
    if (request.restoreFrom !== undefined) {
        await freezeDevice(client, await readDeviceIssuers(client, settings.root, request.restoreFrom));
    }
    const made = await issueDevice(client, ownerToken, ownerGrantId, settings.root);
    const { link, key } = await createInvitation(client, inviteToken, request.appUrl, settings.programId, {
        root: settings.root.text,
        device: made.device.name,
        label: request.label,
        tokens: made.tokens,
        owner: request.owner === true ? ownerToken : null,
        ownerGrantId: request.owner === true ? ownerGrantId : null,
        invite: request.owner === true ? inviteToken : null,
        restoreFrom: request.restoreFrom === undefined ? null : request.restoreFrom.name,
        expires: request.expires,
    });
    return { link, device: made.device, invitationKey: key };
}

/**
 * First installation, run once by the operator (spec 03 §First installation): a new
 * secret root, the app grant and the invitation grant under the operator's root token.
 * @param {GrantClient} client
 * @param {string} rootUserToken
 * @param {GrantLimits} limits
 * @returns {Promise<{ root: Root, app: { issued: IssuedRole, ownerToken: string }, invite: { issued: IssuedRole, token: string } }>}
 */
async function setupInstallation(client, rootUserToken, limits) {
    const root = layout.parseRoot("vy/" + bytesToHex(randomBytes(32)));
    const app = await delegateWithToken(client, rootUserToken, layout.rootScope(root),
        ["create", "modify", "delete", "list", "delegate", "subscribe"], limits);
    const invite = await delegateWithToken(client, rootUserToken, layout.INVITATIONS_SCOPE, ["create", "delete"],
        { maxBytes: 64 * 1024 * 1024, maxObjects: 10000 });
    return { root, app: { issued: app.issued, ownerToken: app.userToken }, invite: { issued: invite.issued, token: invite.userToken } };
}

module.exports = {
    freezeDevice,
    inviteDevice,
    issueDevice,
    readDeviceIssuers,
    removeDevice,
    setupInstallation,
};
