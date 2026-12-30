/**
 * The browser build's check that its constant `globalThis.VOLODYSLAV_BUILD` was
 * substituted in every chunk, the engine worker's included (`build/release_layout.js`).
 */

import { unsubstitutedBuildConstant } from "../build/release_layout.js";

const VERSION = "v0.1.0-7-gabcdef1";

/** @param {string} fileName @param {string} code @param {Array<string>} [imports] */
function chunk(fileName, code, imports = []) {
    return { type: "chunk", fileName, code, imports };
}

/** @param {Array<ReturnType<typeof chunk>>} chunks */
function bundleOf(chunks) {
    return Object.fromEntries(chunks.map((file) => [file.fileName, file]));
}

describe("the browser build's constant", () => {
    test("substituted everywhere: the build goes on", () => {
        const bundle = bundleOf([
            chunk("assets/boot-1.js", `const v={"version":"${VERSION}"}.version;`),
            chunk("assets/main-1.js", "import'./shared-1.js';", ["assets/shared-1.js"]),
            chunk("assets/shared-1.js", `const v="${VERSION}";`),
            chunk("engine-worker.js", `const own="${VERSION}";`),
        ]);
        expect(unsubstitutedBuildConstant(bundle, VERSION, ["assets/boot-1.js", "assets/main-1.js", "engine-worker.js"])).toBeUndefined();
    });

    test("left in a chunk, the engine worker's for one: the build fails, naming it", () => {
        const bundle = bundleOf([
            chunk("assets/boot-1.js", `const v="${VERSION}";`),
            chunk("engine-worker.js", "const own=globalThis.VOLODYSLAV_BUILD?.version??\"\";"),
        ]);
        expect(unsubstitutedBuildConstant(bundle, VERSION, ["assets/boot-1.js", "engine-worker.js"])).toBe("engine-worker.js still reads VOLODYSLAV_BUILD");
    });

    test("an entry that holds no version, or a build with none: the build fails", () => {
        const bundle = bundleOf([chunk("assets/boot-1.js", `const v="${VERSION}";`), chunk("engine-worker.js", "const own=\"\";")]);
        expect(unsubstitutedBuildConstant(bundle, VERSION, ["assets/boot-1.js", "engine-worker.js"])).toBe(`engine-worker.js does not hold the build's version ${VERSION}`);
        expect(unsubstitutedBuildConstant(bundle, "", ["assets/boot-1.js"])).toBe("the browser build has no version");
    });
});
