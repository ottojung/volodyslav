/**
 * The release tree of the browser build (`docs/specs/skrynia-browser-runtime.md`,
 * "Installing and updating the app").
 *
 * Vite writes the build itself into `b/<version>/` with that folder as its base, so
 * every file and chunk it loads comes from its own folder. This plugin adds the build's
 * `build.json` there (contract, version, every file with the SHA-256 of its bytes as
 * written, its two entries and the style
 * sheets the screens need), and writes the starter beside it, at the app's root: the
 * starter page and its modules, its service worker, the app manifest, the icons, and a
 * copy of `build.json`, which names the newest build. The service worker lists every
 * other starter file with the SHA-256 of its bytes as written, and checks each as it
 * installs, so a starter published halfway is never installed; its cache is named by a
 * hash of that list, so a new starter is a new service worker. Earlier releases' `b/<version>/`
 * folders are not touched: the release step keeps them published.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const STARTER_MODULES = ["starter.js", "choose.js", "registry.js", "mount.js", "contract.js", "lock.js", "page.js"];

/**
 * The style sheets an entry needs, its own and those of the chunks it imports.
 * @param {Record<string, import('rollup').OutputAsset | import('rollup').OutputChunk>} bundle
 * @param {string} fileName
 * @param {Set<string>} seen
 * @returns {Array<string>}
 */
function styleSheetsOf(bundle, fileName, seen) {
    const chunk = bundle[fileName];
    if (seen.has(fileName) || chunk === undefined || chunk.type !== "chunk") return [];
    seen.add(fileName);
    const own = [...(chunk.viteMetadata?.importedCss ?? [])];
    return [...own, ...chunk.imports.flatMap((imported) => styleSheetsOf(bundle, imported, seen))];
}

/**
 * The code an entry runs, its own and that of the chunks it imports.
 * @param {Record<string, import('rollup').OutputAsset | import('rollup').OutputChunk>} bundle
 * @param {string} fileName
 * @param {Set<string>} seen
 * @returns {string}
 */
function codeOf(bundle, fileName, seen) {
    const chunk = bundle[fileName];
    if (seen.has(fileName) || chunk === undefined || chunk.type !== "chunk") return "";
    seen.add(fileName);
    return [chunk.code, ...chunk.imports.map((imported) => codeOf(bundle, imported, seen))].join("\n");
}

/**
 * Why the build's constant `globalThis.VOLODYSLAV_BUILD` was not substituted where it
 * is needed, or `undefined` when it was: every chunk, the engine worker's included, must
 * have it replaced by its value, and each entry's code must hold the build's version,
 * as an engine that read no version would answer the wrong one
 * (`docs/specs/skrynia-browser-runtime.md`, "Builds side by side").
 * @param {Record<string, import('rollup').OutputAsset | import('rollup').OutputChunk>} bundle
 * @param {string} version
 * @param {Array<string>} entries - The file names of the entries.
 * @returns {string | undefined}
 */
export function unsubstitutedBuildConstant(bundle, version, entries) {
    if (version === "") return "the browser build has no version";
    for (const file of Object.values(bundle)) {
        if (file.type === "chunk" && file.code.includes("VOLODYSLAV_BUILD")) return `${file.fileName} still reads VOLODYSLAV_BUILD`;
    }
    for (const fileName of entries) {
        if (!codeOf(bundle, fileName, new Set()).includes(version)) return `${fileName} does not hold the build's version ${version}`;
    }
    return undefined;
}

/**
 * @param {{ version: string, appRoot: string, outRoot: string, starterDir: string, publicDir: string, manifest: object }} options
 * @returns {import('vite').Plugin}
 */
export function releaseLayout(options) {
    /** @type {{ contract: number, version: string, files: Array<string>, boot: string, main: string, css: Array<string> } | undefined} */
    let described = undefined;
    let outDir = "";
    return {
        name: "volodyslav-release-layout",
        apply: "build",
        enforce: "post",
        configResolved(config) {
            outDir = path.resolve(config.root, config.build.outDir);
        },
        generateBundle(_output, bundle) {
            const entry = (name) => Object.values(bundle).find((file) => file.type === "chunk" && file.isEntry && file.name === name);
            const boot = entry("boot");
            const main = entry("main");
            const engine = entry("engine");
            if (boot === undefined || main === undefined || engine === undefined) this.error("the browser build needs its boot, main and engine entries");
            const unsubstituted = unsubstitutedBuildConstant(bundle, options.version, [boot.fileName, main.fileName, engine.fileName]);
            if (unsubstituted !== undefined) this.error(unsubstituted);
            described = {
                contract: 1,
                version: options.version,
                files: Object.keys(bundle).sort(),
                boot: boot.fileName,
                main: main.fileName,
                css: [...new Set(styleSheetsOf(bundle, main.fileName, new Set()))],
            };
        },
        closeBundle() {
            const { appRoot, outRoot, starterDir, publicDir } = options;
            if (described === undefined) return;
            // Hashed as written, after every other plugin has had its say on the code.
            const hashes = Object.fromEntries(described.files.map((file) => [file, createHash("sha256").update(readFileSync(path.join(outDir, file))).digest("hex")]));
            const buildJson = JSON.stringify({ ...described, hashes });
            writeFileSync(path.join(outDir, "build.json"), buildJson);
            mkdirSync(outRoot, { recursive: true });
            const files = [
                ["index.html", readFileSync(path.join(starterDir, "index.html"), "utf8").replaceAll("__APP_ROOT__", appRoot)],
                ...STARTER_MODULES.map((name) => [name, readFileSync(path.join(starterDir, name))]),
                ["manifest.json", JSON.stringify(options.manifest, null, 2)],
                ...readdirSync(publicDir).map((name) => [name, readFileSync(path.join(publicDir, name))]),
            ];
            /** @type {Record<string, string>} */
            const listed = {};
            for (const [name, content] of files) {
                writeFileSync(path.join(outRoot, name), content);
                listed[name] = createHash("sha256").update(content).digest("hex");
            }
            const list = JSON.stringify(listed);
            const worker = readFileSync(path.join(starterDir, "sw.js"), "utf8");
            const filled = worker.replace('{ "__STARTER_FILES__": "" }', list).replace("__STARTER_HASH__", createHash("sha256").update(list).digest("hex").slice(0, 16));
            if (filled.includes("__STARTER_")) this.error("the starter's service worker has no place for its files");
            writeFileSync(path.join(outRoot, "sw.js"), filled);
            writeFileSync(path.join(outRoot, "build.json"), buildJson);
        },
    };
}
