/**
 * Grants, devices and invitations (`docs/specs/skrynia-grants-and-devices.md`).
 *
 * ```
 * root (operator)
 * ├── G_app     R/*        create modify delete list delegate subscribe
 * │   └── per device: own R/d/<dev>/* (create modify delete), reg R/dev/<dev> (create),
 * │                   media R/a/* (create), jobs R/jobs/* (create modify), read R/* (list),
 * │                   and for a browser cache R/c/<dev>/* (create delete list)
 * └── G_invite  vy-join/*  create delete
 * ```
 *
 * Five narrow grants per device (decision D4) make the server itself enforce that only
 * a device writes its own folder. A browser has a sixth, `G_cache`, its cache folder
 * (`cache_grant.js`), with limits of its own and no user token from the owner. The
 * owner token (`G_app`'s user token) stays on owner devices (decision D5) and is used
 * only for device management, never to publish. Each device's issuer tokens are kept
 * in `R/admin/<dev>` so any owner device can manage any device (D20).
 */

const { bytesToHex, randomBytes, randomLetters, utf8 } = require("./bytes");
const { isRefusal } = require("./errors");
const layout = require("./layout");
const { createInvitation } = require("./invitation");
const { DEVICE_ROLES, readDeviceAdmin } = require("./device_admin_object");
const { DEFAULT_CACHE_CAP, checkCacheRoom, delegateCacheGrant, revokeGrantOnce } = require("./cache_grant");
const { emptyRemovedCacheFolder, markDeviceRemoved } = require("./cache_folder_admin");

/** @typedef {import('./client').GrantClient} GrantClient */
/** @typedef {import('./layout').Root} Root */
/** @typedef {import('./layout').DeviceName} DeviceName */
/** @typedef {import('./settings').TransportSettings} TransportSettings */
/** @typedef {import('./settings').DeviceTokens} DeviceTokens */
/** @typedef {{ maxBytes: number, maxObjects: number }} GrantLimits */
/** @typedef {import('./device_admin_object').IssuedRole} IssuedRole */
/** @typedef {import('./device_admin_object').DeviceIssuers} DeviceIssuers */
/** @typedef {import('./device_admin_object').DeviceAdmin} DeviceAdmin */
/** @typedef {import('./device_admin_object').CacheEntry} CacheEntry */
/** @typedef {import('./cache_grant').CacheRoomError} CacheRoomError */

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
 * `G_cache` could not be delegated for a new browser; the browser joins without a cache
 * folder, and an owner device can add one later on the Devices page.
 */
class CacheFolderNotMadeError extends Error {
    /** @param {unknown} cause */
    constructor(cause) {
        super("the cache folder could not be made (" + (cause instanceof Error ? cause.message : String(cause)) + ")");
        this.name = "CacheFolderNotMadeError";
        this.cause = cause;
    }
}

/**
 * Delegate the cache grant of a new browser whose room check passed. Any error makes the
 * browser join without a cache folder rather than fail "Add a device" after its five
 * grants exist. A delegation whose reply was lost leaves a grant that nothing names; it
 * costs 2048 bytes (spec 03, "Browsers that joined before the cache folder").
 * @param {GrantClient} client
 * @param {{ ownerToken: string, ownerGrantId: string, root: Root }} owner
 * @param {DeviceName} device
 * @returns {Promise<CacheEntry | CacheFolderNotMadeError>}
 */
async function newBrowserCacheGrant(client, owner, device) {
    try {
        return await delegateCacheGrant(client, owner, device, DEFAULT_CACHE_CAP);
    } catch (error) {
        return new CacheFolderNotMadeError(error);
    }
}

/**
 * Make the grants of a new device and keep their issuer tokens in `R/admin/<dev>`: the
 * five every device holds and, for a browser whose cache cap fits `G_app`, `G_cache`.
 * The room check only reads, so it runs before any grant is made: an error there makes
 * nothing. Once the five grants exist the admin object is always written.
 * @param {GrantClient} client
 * @param {string} ownerToken
 * @param {string} ownerGrantId
 * @param {Root} root
 * @param {boolean} browser - Whether the new installation is a browser.
 * @returns {Promise<{ device: DeviceName, tokens: DeviceTokens, issuers: DeviceIssuers, cache: CacheEntry | Error | undefined }>}
 */
async function issueDevice(client, ownerToken, ownerGrantId, root, browser) {
    const limits = await ownerLimits(client, ownerToken, ownerGrantId);
    const owner = { ownerToken, ownerGrantId, root };
    for (;;) {
        const device = layout.parseDeviceName(randomLetters(16));
        try {
            await client.head(layout.registrationKey(root, device));
            continue;
        } catch (error) {
            if (!isRefusal(error, "object_not_found")) throw error;
        }
        const roomRefused = browser ? await checkCacheRoom(client, owner, device, DEFAULT_CACHE_CAP, DEVICE_GRANTS.length) : undefined;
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
        const cache = !browser ? undefined : roomRefused ?? await newBrowserCacheGrant(client, owner, device);
        const admin = cache === undefined || cache instanceof Error ? { format: 1, issuers: complete } : { format: 1, issuers: complete, cache };
        await client.create(ownerToken, layout.adminKey(root, device), utf8(JSON.stringify(admin)));
        return { device, tokens: { own, reg, media, jobs, read }, issuers: complete, cache };
    }
}

/**
 * Stop a device writing before its writer continues elsewhere: revoke the user token
 * of each of its five grants, and revoke its `G_cache` whole, because the device could
 * issue itself a new cache token from the issuer token it can read. Its folder is then
 * frozen; its records stay readable.
 * @param {GrantClient} client
 * @param {DeviceAdmin} admin
 */
async function freezeDevice(client, admin) {
    for (const role of DEVICE_ROLES) {
        const issued = admin.issuers[role];
        try {
            await client.operation("revokeToken", { token: issued.issuerToken, id: issued.grantId, userId: issued.userId });
        } catch (error) {
            if (!isRefusal(error, "user_not_found") && !isRefusal(error, "grant_not_found")) throw error;
        }
    }
    if (admin.cache !== undefined) await revokeGrantOnce(client, admin.cache);
    if (admin.replaces !== undefined) await revokeGrantOnce(client, admin.replaces);
}

/**
 * "Add a device" (and, with `restoreFrom`, "Restore device") on an owner device.
 *
 * A restore marks the old device removed and freezes it before the new device is made,
 * and empties the old device's cache folder after the link exists; a restored browser
 * starts with an empty cache folder of its own. When that emptying is interrupted, the
 * old device stays marked removed and any owner device finishes it later.
 * @param {GrantClient} client
 * @param {TransportSettings} settings - An owner device's settings.
 * @param {{ appUrl: string, label: string, expires: string, browser: boolean, restoreFrom?: DeviceName, owner?: boolean }} request
 * @returns {Promise<{ link: string, device: DeviceName, invitationKey: string, cacheRefused: Error | undefined }>}
 */
async function inviteDevice(client, settings, request) {
    const { ownerToken, ownerGrantId, inviteToken } = settings;
    if (ownerToken === undefined || ownerGrantId === undefined || inviteToken === undefined) {
        throw new GrantReplyError("only an owner device can add devices");
    }
    const owner = { ownerToken, ownerGrantId, root: settings.root };
    if (request.restoreFrom !== undefined && request.restoreFrom.name === settings.device.name) {
        // Restoring would freeze and remove the very device making the link.
        throw new GrantReplyError("a device cannot restore itself");
    }
    if (request.restoreFrom !== undefined) {
        await freezeDevice(client, await markDeviceRemoved(client, owner, request.restoreFrom));
    }
    const made = await issueDevice(client, ownerToken, ownerGrantId, settings.root, request.browser);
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
    if (request.restoreFrom !== undefined) {
        await emptyRemovedCacheFolder(client, owner, request.restoreFrom).catch(() => false);
    }
    return { link, device: made.device, invitationKey: key, cacheRefused: made.cache instanceof Error ? made.cache : undefined };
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
    readDeviceAdmin,
    setupInstallation,
};
