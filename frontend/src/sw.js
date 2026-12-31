// Simple service worker for Termux compatibility
// This avoids the complex workbox-build process that uses terser
//
// Configuration details: See docs/PWA_TERMUX_CONFIGURATION.md
//
// This service worker is specifically designed for the injectManifest strategy
// to work around Terser minification issues in resource-constrained environments
//
// Service worker runs in its own context with specific globals like self and __WB_MANIFEST

import { precacheAndRoute, cleanupOutdatedCaches } from "workbox-precaching";
import { logger } from "./DescriptionEntry/logger.js";

// Precache all static assets
precacheAndRoute(self.__WB_MANIFEST);

// Clean up old caches
cleanupOutdatedCaches();

// Basic service worker events
self.addEventListener("install", () => {
    logger.info("Service worker installing");
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    logger.info("Service worker activating");
    event.waitUntil(self.clients.claim());
});

// The browser build has no server: an image, a recording or a link that the page
// does not fetch itself, such as `<img src=".../api/assets/...">`, is answered by the
// tab that runs the engine (`docs/specs/skrynia-browser-runtime.md`).
const ENGINE_ANSWER_MILLIS = 30000;

/**
 * @param {string} clientId
 * @returns {Promise<Client | undefined>}
 */
async function engineClient(clientId) {
    const own = clientId === "" ? undefined : await self.clients.get(clientId);
    if (own !== undefined) return own;
    const windows = await self.clients.matchAll({ type: "window" });
    return windows[0];
}

/**
 * @param {Request} request
 * @param {string} clientId
 * @returns {Promise<Response>}
 */
async function askEngine(request, clientId) {
    const client = await engineClient(clientId);
    if (client === undefined) return fetch(request);
    const answer = await new Promise((resolve) => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => resolve(undefined), ENGINE_ANSWER_MILLIS);
        channel.port1.onmessage = (event) => {
            clearTimeout(timer);
            resolve(event.data);
        };
        client.postMessage({ type: "volodyslav-engine-request", url: request.url }, [channel.port2]);
    });
    if (answer === undefined || answer.ok !== true) {
        return new Response("The engine did not answer.", { status: 504 });
    }
    return new Response(answer.status === 204 ? null : answer.body, { status: answer.status, headers: answer.headers });
}

self.addEventListener("fetch", (event) => {
    if (globalThis.VOLODYSLAV_BUILD?.browserOnly !== true) return;
    const request = event.request;
    const url = new URL(request.url);
    const api = new URL("api/", self.registration.scope);
    if (request.method !== "GET" || url.origin !== api.origin || !url.pathname.startsWith(api.pathname)) return;
    event.respondWith(askEngine(request, event.clientId || event.resultingClientId));
});
