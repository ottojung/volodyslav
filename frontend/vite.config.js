import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// The browser-only build runs the engine in a worker of the page
// (docs/specs/skrynia-browser-runtime.md); Node modules resolve to browser shims.
const browserOnly = process.env.VOLODYSLAV_BROWSER_ONLY === "1";
const shims = fileURLToPath(new URL("../backend/src/browser/shims/", import.meta.url));
/**
 * The release a browser-only build carries: the same string a Node install reads from
 * its VERSION file or `git describe`, because devices only synchronize within one
 * version.
 * @returns {string}
 */
function releaseVersion() {
    try {
        return readFileSync(new URL("../VERSION", import.meta.url), "utf8").trim();
    } catch {
        return execFileSync("git", ["describe"], { cwd: fileURLToPath(new URL("..", import.meta.url)) }).toString().trim();
    }
}
const browserVersion = browserOnly ? releaseVersion() : "";
const browserAliases = browserOnly ? [
    { find: /^(node:)?fs$/, replacement: shims + "fs.js" },
    { find: /^(node:)?crypto$/, replacement: shims + "crypto.js" },
    { find: /^(node:)?path$/, replacement: fileURLToPath(new URL("../backend/src/browser/posix_path.js", import.meta.url)) },
    { find: /^(node:)?(os|child_process|util)$/, replacement: shims + "unavailable.js" },
    { find: /^express$/, replacement: shims + "express.js" },
    { find: /^multer$/, replacement: shims + "multer.js" },
    { find: /^pino$/, replacement: shims + "pino.js" },
    { find: /^pino-http$/, replacement: shims + "pino_http.js" },
] : [];

// Default to 3000 if the env variable is unset
const port = parseInt(process.env.VOLODYSLAV_SERVER_PORT || "3000", 10);

// Compute base path from VOLODYSLAV_BASEURL if set
const baseUrlEnv = process.env.VOLODYSLAV_BASEURL || "";
let basePath = "/";
if (baseUrlEnv) {
    try {
        const pathname = new URL(baseUrlEnv).pathname;
        basePath = pathname.endsWith("/") ? pathname : pathname + "/";
    } catch {
        // Not a full URL – treat the value as a path directly
        let p = baseUrlEnv;
        if (!p.startsWith("/")) { p = "/" + p; }
        basePath = p.endsWith("/") ? p : p + "/";
    }
}

// Strip trailing slash for use in proxy key and PWA manifest
const basePathNoTrailingSlash = basePath.endsWith("/") && basePath !== "/"
    ? basePath.slice(0, -1)
    : basePath;

export default defineConfig({
    base: basePath,
    define: {
        __BASE_PATH__: JSON.stringify(basePath),
        "globalThis.VOLODYSLAV_BUILD": JSON.stringify({ browserOnly, version: browserVersion }),
        // The engine reads its settings from the environment the worker sets up.
        ...(browserOnly ? { "process.env": "globalThis.process.env" } : {}),
    },
    resolve: {
        alias: browserAliases,
    },
    plugins: [
        react(),
        VitePWA({
            strategies: "injectManifest",
            srcDir: "src",
            filename: "sw.js",
            manifestFilename: "manifest.json",
            registerType: "autoUpdate",
            workbox: {
                globPatterns: ['**/*.{js,css,html,ico,png,svg}']
            },
            includeAssets: ['**/*'],
            manifest: {
                name: "Volodyslav",
                short_name: "Volodyslav",
                start_url: basePath,
                display: "standalone",
                background_color: "#ffffff",
                theme_color: "#000000",
                description: "Volodyslav PWA Application",
                orientation: "portrait-primary",
                scope: basePath,
                icons: [
                    {
                        src: "icon-192.png",
                        sizes: "192x192",
                        type: "image/png",
                        purpose: "any maskable"
                    },
                    {
                        src: "icon-512.png",
                        sizes: "512x512",
                        type: "image/png",
                        purpose: "any maskable"
                    }
                ]
            },
            injectManifest: {
                swSrc: "src/sw.js",
                // Include the output directory so Workbox can find the file
                swDest: "dist/sw.js",
                minify: false,
                rollupFormat: "es",
            },
        }),
    ],
    server: {
        proxy: {
            // Proxy upload API calls to backend.
            [`${basePathNoTrailingSlash}/api`]: {
                target: `http://localhost:${port}`,
                changeOrigin: true,
            },
        },
    },
    build: {
        minify: "oxc",
        // Optimize for Termux environment
        rollupOptions: {
            input: browserOnly ? {
                main: fileURLToPath(new URL("index.html", import.meta.url)),
                engine: fileURLToPath(new URL("src/engine/worker.js", import.meta.url)),
            } : undefined,
            output: {
                manualChunks: undefined,
                entryFileNames: (chunk) => (chunk.name === "engine" ? "engine-worker.js" : "assets/[name]-[hash].js"),
            },
        },
    },
});
