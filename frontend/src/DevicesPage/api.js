import { API_BASE_URL } from "../api_base_url.js";

/**
 * What an owner device knows of a device on vau.place: its cache folder, whether it is
 * disconnected, and whether its access was revoked; `unknown` on other devices.
 * @typedef {'none' | 'active' | 'disconnected' | 'disconnected for good' | 'grants revoked' | 'unknown'} CacheStatus
 * @typedef {{ device: string, label: string, self: boolean, cache: CacheStatus }} DeviceListing
 */

/**
 * On an owner device, when the browsers' cache caps no longer fit on vau.place at once:
 * what they could need and what the folder holds, and the browsers with a cache folder.
 * @typedef {{ neededBytes: number, limitBytes: number, neededObjects: number, limitObjects: number, browsers: string[] }} CacheRoomWarning
 */

/**
 * @typedef {{ owner: boolean, devices: DeviceListing[], cacheRoom?: CacheRoomWarning | null }} DevicesResponse
 * @typedef {{ link: string, device: string, expires: string, cacheRefused: string | null }} AddedDevice
 */

/**
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function errorOf(response) {
    try {
        const body = await response.json();
        if (typeof body.error === "string") return body.error;
    } catch {
        // Not JSON: fall back to the status.
    }
    return `request failed (${response.status})`;
}

/** @returns {Promise<DevicesResponse>} */
export async function fetchDevices() {
    const response = await fetch(`${API_BASE_URL}/devices`);
    if (!response.ok) throw new Error(await errorOf(response));
    return await response.json();
}

/**
 * @param {{ label: string, owner: boolean, browser: boolean, restoreFrom?: string }} request
 * @returns {Promise<AddedDevice>}
 */
export async function addDevice(request) {
    const appUrl = new URL(__BASE_PATH__, globalThis.location.href).href;
    const response = await fetch(`${API_BASE_URL}/devices`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...request, appUrl }),
    });
    if (!response.ok) throw new Error(await errorOf(response));
    return await response.json();
}

/**
 * Disconnect a device: no device synchronizes with it until it is reconnected.
 * @param {string} device
 * @returns {Promise<void>}
 */
export async function disconnectDevice(device) {
    const response = await fetch(`${API_BASE_URL}/devices/${encodeURIComponent(device)}/disconnect`, { method: "POST" });
    if (!response.ok) throw new Error(await errorOf(response));
}

/**
 * Reconnect a disconnected device.
 * @param {string} device
 * @returns {Promise<void>}
 */
export async function reconnectDevice(device) {
    const response = await fetch(`${API_BASE_URL}/devices/${encodeURIComponent(device)}/reconnect`, { method: "POST" });
    if (!response.ok) throw new Error(await errorOf(response));
}

/**
 * Give a browser that joined without one its cache folder on vau.place.
 * @param {string} device
 * @returns {Promise<void>}
 */
export async function addCacheFolder(device) {
    const response = await fetch(`${API_BASE_URL}/devices/${encodeURIComponent(device)}/cache`, { method: "POST" });
    if (!response.ok) throw new Error(await errorOf(response));
}
