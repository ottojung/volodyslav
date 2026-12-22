/**
 * Shared helpers for the journal_spec_* tests.
 * Not a test file. Builds a real root database + IncrementalGraph from custom computors
 * and checks the active replica's persisted graph against replay of its retained Journal
 * with the production migration verifier (`verifyTargetReplica`), which compares every
 * occurrence's identifier, timestamps, payload, freshness, proven input edges, and the
 * allocator watermark.
 */
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, makeUnchanged } = require("../src/generators/incremental_graph");
const { makeJournalAuthor } = require("../src/generators/incremental_graph/journal");
const { verifyTargetReplica } = require("../src/generators/incremental_graph/migration_verification");
const { getMockedRootCapabilities } = require("./spies");
const { stubLogger, stubEnvironment } = require("./stubs");

function specCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    return capabilities;
}

/** @param {number} n */
function value(n) {
    return { type: "calories", value: n };
}

function deferred() {
    /** @type {(v?: unknown) => void} */
    let resolve = () => {};
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

/** Poll until predicate holds (the pulls run on the real event loop). */
async function until(predicate, label) {
    for (let i = 0; i < 2000; i++) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error("timed out waiting for " + label);
}

/**
 * @param {Array<object>} nodeDefs
 */
async function makeSpecGraph(nodeDefs) {
    const capabilities = specCapabilities();
    const db = await getRootDatabase(capabilities);
    const graph = await createIncrementalGraph(capabilities, db, nodeDefs);
    return { capabilities, db, graph };
}

/**
 * Throws (JournalProjectionError) when the active graph is not project(retained Journal).
 * Returns undefined when they agree.
 */
async function checkGraphEqualsReplay(db, graph) {
    const author = makeJournalAuthor(db.getFingerprint());
    if (author instanceof Error) throw author;
    await verifyTargetReplica(
        db.getSchemaStorage(),
        db.getActiveIdentifierLookup(),
        graph.graphScheme,
        author,
        "active"
    );
}

/** @returns {Promise<string | undefined>} the disagreement message, or undefined. */
async function replayDisagreement(db, graph) {
    try {
        await checkGraphEqualsReplay(db, graph);
        return undefined;
    } catch (error) {
        return String(error && error.message ? error.message : error);
    }
}

module.exports = {
    specCapabilities,
    checkGraphEqualsReplay,
    deferred,
    makeSpecGraph,
    makeUnchanged,
    replayDisagreement,
    until,
    value,
};
