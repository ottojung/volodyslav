/**
 * A join whose data is at another version starts the app again
 * (`src/engine/worker.js`); the page that then shows the app still asks whether the
 * browser may keep the diary, once (`src/engine/joined_now.js`).
 */

describe("joined now", () => {
    afterEach(() => globalThis.sessionStorage.clear());

    /** @returns {typeof import("../src/engine/joined_now.js")} */
    function freshModule() {
        /** @type {*} */
        let loaded = undefined;
        jest.isolateModules(() => { loaded = require("../src/engine/joined_now.js"); });
        return loaded;
    }

    test("a page that did not join asks nothing", () => {
        expect(freshModule().joinedNow()).toBe(false);
    });

    test("a page that joined asks", () => {
        const joined = freshModule();
        joined.markJoinedNow();
        expect(joined.joinedNow()).toBe(true);
        expect(freshModule().joinedNow()).toBe(false);
    });

    test("a join before a restart is asked about by the next page, once", () => {
        freshModule().markJoinedBeforeRestart();
        expect(freshModule().joinedNow()).toBe(true);
        expect(freshModule().joinedNow()).toBe(false);
    });
});
