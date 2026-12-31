/**
 * The retained replay state both reset and synchronization fold their delta into.
 *
 * This module is the only import point of `journal_retained`. A caller outside this
 * subfolder reaches the retained state through the counted proof summary it holds,
 * the staging fold which extends it, the delta projection each named cut is read
 * at, and the maintenance traversal which reconstructs it. Nothing else in this
 * subfolder is reachable, so a caller cannot read a cut without staging the records
 * that reached it.
 *
 * `incremental-graph-journal-storage.md` §Change-bounded proof summary requires
 * imported and reset-authored records to update a staged summary before cutover,
 * and names `reset`/`synchronization`/routine open as the operations which must not
 * fall back to scanning retained history to obtain it. The state this subfolder
 * holds is that summary together with the head selection and the previous cut's
 * resolution, and it belongs to both of those operations because both of them
 * extend it by exactly the records they admit or author.
 */

/** @typedef {import('./proof_summary').CurrentInputKeysOfNode} CurrentInputKeysOfNode */
/** @typedef {import('./proof_summary').ProofSummary} ProofSummary */
/** @typedef {import('./retained').RetainedReplayState} RetainedReplayState */
/** @typedef {import('./head_header').HeadHeader} HeadHeader */
/** @typedef {import('./head_header').RetainedHead} RetainedHead */

const {
    ProofSummaryClass,
    buildProofSummary,
    countEligibleProofEdges,
    eligibleProofEdgeUnion,
    invalidationViewOf,
    isProofSummary,
    selectOccurrences,
    stageAdmittedRecords,
} = require("./proof_summary");
const {
    RetainedReplayStateClass,
    admitRetainedHead,
    authorLookupOf,
    invalidationSummaryOf,
    isRetainedReplayState,
    selectedHeadsOf,
    selectedOccurrencesOf,
    selectedPresenceOf,
    stageRetainedRecords,
} = require("./retained");
const { isHeadPayloadNotLoadedError, projectRetainedReplay } = require("./retained_projection");
const { buildRetainedReplayState, buildRetainedReplayStateFromRecords } = require("./retained_maintenance");
const { refuseStaleRetainedState } = require("./correspondence");
const { commitRetainedReplayState, forkRetainedReplayState } = require("./transaction");
const { ensureIndex, projectLocalRetainedReplay } = require("./local_projection");
const {
    deserializeRetainedReplayState,
    makeEmptyRetainedReplayState,
    serializeRetainedReplayState,
} = require("./state_codec");
const { RETAINED_STATE_FORMAT, RETAINED_STATE_VERSION } = require("./state_codec_records");
const {
    decodeHeadHeader,
    encodeHeadHeader,
    headHeaderOf,
    headHeaderWithHash,
    isDeleteHeadHeader,
    isValueHeadHeader,
    makeRetainedHead,
} = require("./head_header");
const { loadRetainedHeadRecords, mergeHeadNodesOf } = require("./head_records");
const { encodeCertificates, encodeSelected } = require("./state_codec_records");
const { encodeProofs } = require("./state_codec_scopes");

module.exports = {
    RETAINED_STATE_FORMAT,
    RETAINED_STATE_VERSION,
    encodeCertificates,
    encodeSelected,
    encodeProofs,
    ProofSummaryClass,
    RetainedReplayStateClass,
    admitRetainedHead,
    authorLookupOf,
    buildProofSummary,
    buildRetainedReplayState,
    buildRetainedReplayStateFromRecords,
    refuseStaleRetainedState,
    commitRetainedReplayState,
    deserializeRetainedReplayState,
    forkRetainedReplayState,
    makeEmptyRetainedReplayState,
    serializeRetainedReplayState,
    countEligibleProofEdges,
    eligibleProofEdgeUnion,
    decodeHeadHeader,
    encodeHeadHeader,
    ensureIndex,
    headHeaderOf,
    headHeaderWithHash,
    isDeleteHeadHeader,
    isHeadPayloadNotLoadedError,
    isValueHeadHeader,
    loadRetainedHeadRecords,
    makeRetainedHead,
    mergeHeadNodesOf,
    projectLocalRetainedReplay,
    invalidationSummaryOf,
    invalidationViewOf,
    isProofSummary,
    isRetainedReplayState,
    projectRetainedReplay,
    selectedHeadsOf,
    selectedOccurrencesOf,
    selectedPresenceOf,
    selectOccurrences,
    stageAdmittedRecords,
    stageRetainedRecords,
};