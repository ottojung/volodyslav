/**
 * A reset that needs a dropped item of the cache folder while vau.place cannot be reached
 * says that it needs vau.place, as every other maintenance pass does
 * (`docs/specs/skrynia-local-storage-limit.md`, "When things go wrong"). Before Dec 28 it
 * failed with the transport's own words ("grant get ... has an unknown outcome").
 */

const { isNeedsVauPlaceError, skryniaSync } = require("../src/generators/incremental_graph");
const { currentJournalItemFetcher } = require("../src/generators/incremental_graph/journal_store");
const { withCacheFetching, withResetCacheFetching } = require("../src/generators/incremental_graph/skrynia_sync/cache_items");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld } = require("./skrynia_helpers");

jest.setTimeout(120000);

describe("a reset's fetch of a dropped range", () => {
    test("fails with NeedsVauPlaceError when the cache folder gives no answer", async () => {
        let down = false;
        const world = await makeSkryniaWorld({
            faults: ({ key }) => (down && key !== undefined && key.includes("/c/") ? "lose-reply-before-commit" : undefined),
        });
        const capabilities = getMockedRootCapabilities();
        stubLogger(capabilities);
        stubEnvironment(capabilities);
        stubDatetime(capabilities);
        capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
        await joinHost(capabilities, world, "host");
        const range = { author: "a".repeat(64), from: BigInt(1), to: BigInt(3) };
        const fetchIn = async (withFetching) => {
            const transport = await skryniaSync.openJoinedTransport(capabilities);
            try {
                return await withFetching(capabilities, transport, async () => {
                    const fetcher = currentJournalItemFetcher();
                    if (fetcher === undefined) throw new Error("no fetcher is installed");
                    return await fetcher("ab".repeat(32), 100, range);
                }).catch((error) => error);
            } finally {
                await transport.store.close();
            }
        };
        down = true;
        const error = await fetchIn(withResetCacheFetching);
        expect(isNeedsVauPlaceError(error)).toBe(true);
        expect(error.message).toMatch(/^This needs vau\.place/);
        // A synchronization keeps the transport's own error, which its steps tell apart.
        expect(isNeedsVauPlaceError(await fetchIn(withCacheFetching))).toBe(false);
    });
});
