/**
 * A browser takes up the cache folder an owner device gave it
 * (`docs/specs/skrynia-grants-and-devices.md`, "Joining a device" step 5, "Limits",
 * "Browsers that joined before the cache folder").
 *
 * An owner device delegates `G_cache` with no user token and names its issuer token in
 * `R/admin/<device>`, which every holder of `R` can read. At each synchronization a
 * browser reads that object and, when it names a cache grant this browser holds no
 * token for, issues itself one token on it and keeps it in its transport settings.
 * Holding the token of the named grant, or finding the device marked removed, it
 * issues nothing: a grant revoked on purpose stays revoked. A Node install never
 * calls this, because a Node database keeps everything locally.
 */

const skrynia = require('../../../skrynia');

/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').LocalStore} LocalStore */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */

/**
 * What a browser holds of its cache folder after this synchronization's check.
 * - `held`: it holds a token on the grant `R/admin/<device>` names;
 * - `issued`: it issued itself that token just now;
 * - `none`: no owner device gave it a cache folder yet;
 * - `removed`: the device is marked removed, so it must not drop anything.
 * @typedef {'held' | 'issued' | 'none' | 'removed'} CacheTokenStatus
 */

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string | undefined}
 */
function textField(value, name) {
    const found = value !== null && typeof value === 'object' && name in value ? Reflect.get(value, name) : undefined;
    return typeof found === 'string' ? found : undefined;
}

class CacheTokenReplyError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'CacheTokenReplyError';
    }
}

/**
 * Issue this browser's own cache token when `R/admin/<device>` names a cache grant it
 * holds no token for. The settings are written only when a token was issued.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {LocalStore} store
 * @returns {Promise<{ status: CacheTokenStatus, settings: TransportSettings }>}
 */
async function takeUpCacheFolder(client, settings, store) {
    const admin = await skrynia.readDeviceAdmin(client, settings.root, settings.device);
    if (admin.removed) return { status: 'removed', settings };
    const entry = admin.cache;
    if (entry === undefined) return { status: 'none', settings };
    if (settings.cache !== undefined && settings.cache.grantId === entry.grantId) return { status: 'held', settings };
    const user = await client.operation('issueToken', { token: entry.issuerToken, id: entry.grantId });
    const token = textField(user, 'userToken');
    if (token === undefined) throw new CacheTokenReplyError('issueToken answered no user token');
    const next = { ...settings, cache: { grantId: entry.grantId, token } };
    await store.writeSettings(next);
    return { status: 'issued', settings: next };
}

module.exports = {
    takeUpCacheFolder,
};
