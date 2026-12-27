/**
 * The browser build's `pino` writes each log line to the console as one string, so a
 * console that keeps its messages' arguments (with an inspector attached) keeps no
 * logged object alive: not an error, not the bytes it held, not a large result.
 */

const pino = require("../src/browser/shims/pino");

describe("the browser's pino", () => {
    /** @type {jest.SpyInstance[]} */
    let spies = [];
    beforeEach(() => {
        spies = [
            jest.spyOn(console, "log").mockImplementation(() => undefined),
            jest.spyOn(console, "warn").mockImplementation(() => undefined),
            jest.spyOn(console, "error").mockImplementation(() => undefined),
        ];
    });
    afterEach(() => { for (const spy of spies) spy.mockRestore(); });

    test("writes one string per line, with errors and bytes as text", () => {
        const logger = pino({ level: "info" });
        const error = new Error("upload failed");
        logger.error({ error, body: new Uint8Array(4 * 1024 * 1024), count: BigInt(5) }, "A step failed");
        const [, , errorSpy] = spies;
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const [line, ...rest] = errorSpy.mock.calls[0];
        expect(rest).toEqual([]);
        expect(typeof line).toBe("string");
        expect(line).toMatch(/^A step failed /);
        expect(line).toContain("upload failed");
        expect(line).toContain("<4194304 bytes>");
        expect(line).toContain("\"count\":\"5\"");
    });

    test("cuts a long line and leaves out what is below the level", () => {
        const logger = pino({ level: "info" });
        logger.info({ text: "x".repeat(10000) }, "Big");
        logger.debug({}, "Hidden");
        const [logSpy] = spies;
        expect(logSpy).toHaveBeenCalledTimes(1);
        expect(logSpy.mock.calls[0][0].length).toBeLessThanOrEqual(4001);
    });
});
