# IncrementalGraph Journal 3 Replay and Projection

## Purpose

This document defines deterministic projection from supported Journal 3 history into existing persisted IncrementalGraph representation.

The journal is authoritative. Legacy graph sublevels are a materialized view.

Projection is defined semantically over retained journal history. An implementation may maintain equivalent indexes incrementally and is not required to rescan all retained history after every operation.

## Inputs to replay

Core current-state replay operates under one compatible current database version and graph schema:

```text
project(
    journal: JournalReplica,
    localWriter: JournalAuthor,
    currentGraphSchema
)
```

`localWriter` identifies database whose host-local allocator projection is reconstructed. It does not affect semantic conflict selection.

Before replay, retained journal must satisfy:

- stream identity/prefix contiguity;
- decoding under one canonical journal format selected by current `global/version`;
- timestamp/authority invariants;
- transitively closed causal contexts; and
- cross-record rules in `incremental-graph-journal-well-formedness.md`.

Replay never performs per-record version dispatch, upcasting, or downcasting. If database version changes, migration first rewrites complete retained journal into target current representation.

Current schema defines current structural `inputEdges(K)` and persisted `graph_scheme` lowering. It is not additional mutable synchronization authority.

Historical ValidateEvents are self-describing with explicit input NodeKeys. Their persisted representation has already been rewritten into current database format by any intervening migration.

## Semantic history of one node

For semantic `NodeKey K`:

```text
History(K) = all retained SemanticEvents whose node == K
```

Journal 3 retains this history rather than replacing it with compacted summary.

## Semantic value/absence head

Define:

```text
HeadCandidates(K) =
    ValueEvents(K) union DeleteEvents(K)
```

If empty, K has no semantic head and is absent.

Otherwise:

```text
head(K) = greatest HeadCandidate by authorityCompare
```

If head is DeleteEvent, K is absent.

If head is ValueEvent:

```text
valueId(K)        = head(K).id
payload(K)        = head(K).payload
nodeIdentifier(K) = head(K).nodeIdentifier
createdAt(K)      = head(K).createdAt
modifiedAt(K)     = head(K).modifiedAt
```

A losing ValueEvent remains historical but supplies no current payload merely because its payload is deeply equal to winner.

### Merge nodes

For a node with a merge rule (`incremental-graph-journal-types.md` §MergeEvent) the head still decides presence, `valueId`, `nodeIdentifier` and `createdAt`, but not the payload or the modification time:

```text
MergeEvents(K)     = retained MergeEvents whose node == K
floor(K)           = greatest DeleteEvent(K) by authorityCompare, if any
LiveMerges(K)      = { M in MergeEvents(K) | floor(K) absent or authorityCompare(M, floor(K)) > 0 }

stamp(M)           = [rank(M.reason), M.authorityTime, M.id]   (types §Merge stamps)
restated(K)        = merge(K).toward(undefined, head(K).payload), stamped [restatement, head(K)]

payload(K)         = merge(K).valueOf(merge(K).admit(undefined,
                       { (stamp(M), M.change) | M in LiveMerges(K), M.change != null }
                       ∪ { restated(K) when it is defined }))
modifiedAt(K)      = modifiedAt of the greatest of head(K) and LiveMerges(K)
```

`merge(K)` is the node's merge rule in the running release's schema. Its admission is order-, grouping- and duplicate-independent (`incremental-graph-journal-theorems.md` §Merge rule laws), so `payload(K)` is a function of the record set alone, and replay may admit `MergeEvents(K)` in any order, in batches, or one twice. An implementation keeps per merge node the floor, the coverage below, the greatest live record and the live records themselves, with the rule's state of them: when a later `DeleteEvent` raises the floor over records the state already holds, the state is rebuilt by admitting the records that remain. The rank makes a restatement, the head's payload or a bootstrap merge record, lose to every ordinary change whatever their authorities, so an upgrade, which authors its restatement at upgrade time, does not undo what another device changed after upgrading earlier.

Replay refuses a merge record whose change the rule refuses (law 5 makes that a property of the record alone), and a selected `ValueEvent` whose payload the rule cannot restate.

A node whose history has merge records but which has no merge rule in the running release's schema, such as one whose family a later release removed, renamed or stripped of its rule, is not refused: the history is carried for removed families (`incremental-graph-journal-migrations.md` §20), so a release must be able to replay it. Its merge records count for `mergesCovered` (below) and for the modification time, and no change is read:

```text
payload(K)         = head(K).payload                                  (K has no merge rule)
modifiedAt(K)      = modifiedAt of the greatest of head(K) and LiveMerges(K)
```

An implementation keeps for such a node only the coverage and its greatest merge record: every merge record a delete outranks is outranked by the selected head too, so it never decides the modification time. Whether such a node may stay in the schema is the migration's to decide: a migration which keeps the occurrence of a target-present node without a merge rule but with merge records is refused unless its head's payload is the value the migration keeps (`incremental-graph-journal-migrations.md` §15a).

## Raw selected-head view

For maintenance which must repair a compatible raw Journal union **before** that union is structurally projectable, define:

```text
selectedHeads(J)
```

as exactly the deterministic ValueEvent/DeleteEvent head selection above for every semantic NodeKey in J.

For each K it exposes only:

- whether the selected head is ValueEvent, DeleteEvent, or absent;
- the selected head's JournalRecordId/ValueId when applicable; and
- for a selected ValueEvent, its immutable occurrence fields: NodeIdentifier, payload, createdAt, modifiedAt.

`selectedHeads(J)` does **not** require dependency closure and does not evaluate certificates, validity, freshness, or graph materializability. It is therefore not a graph projection, not publishable state, and MUST NOT be substituted for `project(J)` after structural repair.

Its purpose is narrow: synchronization, reset, and other maintenance may inspect deterministic raw head winners in staging storage in order to author the semantic records that make the selected head set structurally projectable.

## Dependency closure is a publishable-state condition

Legacy IncrementalGraph requires materialized nodes to be dependency-closed under current schema.

Every supported committed current projection satisfies:

```text
head(K) is ValueEvent
    => for every D in currentInputEdges(K):
        head(D) is ValueEvent
```

A raw journal union may temporarily violate this while synchronization constructs inactive target. That union is not publishable yet.

`currentInputEdges(K)` is defined by the current schema: it is the list of K's **distinct** direct input keys, in first-position order. A node which names one input at two positions computes from it at both, but has one input edge, one basis entry and one validity row for it, so every count over `currentInputEdges(K)` below counts it once. For a node K whose family is not in the current schema, `currentInputEdges(K)` is empty: a selected ValueEvent of such a K projects as present with no current direct inputs. Its historical certificates whose basis names inputs are retained but not current-shape-compatible (`incremental-graph-journal-well-formedness.md` §Validation basis rules), so under §Freshness it is stale unless it has an eligible certificate with an empty basis. Journal-aware migration is the only transition which changes the schema, and §11a.1 of `incremental-graph-journal-migrations.md` allows such a node only `delete`, so a supported Journal after migration cutover selects no ValueEvent for it; this rule fixes what replay does regardless.

Synchronization/reset/migration normalization authors explicit semantic removal authority as required before cutover.

Journal 3 does not silently hide selected ValueEvent from legacy graph while leaving latent current cache which could reappear automatically. Structural removal is explicit history.

After normalization:

```text
present(K) iff head(K) is ValueEvent
```

## Physical identifier consistency

Every present K uses `NodeIdentifier` carried by selected ValueEvent.

NodeIdentifier uniqueness is established by the allocation contract in `incremental-graph-journal-types.md` §NodeIdentifier uniqueness basis: an accepted-negligible-collision `DatabaseFingerprint` namespace plus a local allocation index which is never reallocated while the earlier allocation can exist in or later enter supported retained history. Replay does not establish global uniqueness by scanning all historical ValueEvents.

If two distinct present NodeKeys nevertheless select same incompatible physical NodeIdentifier, projection fails as unsupported/corrupt current state.

Final `identifiers_keys_map` must be bijective over current present keys.

## Invalidation coverage

For semantic events I and C:

```text
coveredBy(I,C) iff happenedBefore(I,C)
```

A concurrent validation does not clear invalidation merely because total AuthorityTime compares later.

For K and validation C:

```text
uncoveredNodeInvalidation(K,C) iff
    exists InvalidateEvent I in History(K) such that
        I.scope.kind == "node"
        and not happenedBefore(I,C)
```

For validation C targeting one exact ValueId and one direct input D:

```text
uncoveredProofBarrier(K,D,C) iff
    exists InvalidateEvent I in History(K) such that
        I.scope.kind == "proof"
        and I.scope.value == C.value
        and I.scope.input == D
        and not happenedBefore(I,C)
```

For current value V(K) and validation C:

```text
uncoveredValueInvalidation(K,C) iff
    exists InvalidateEvent I in History(K) such that
        I.scope.kind == "value"
        and I.scope.value == valueId(K)
        and not happenedBefore(I,C)
```

Define:

```text
coversValueInvalidations(K,C) iff
    not uncoveredValueInvalidation(K,C)
```

The scopes are intentionally different:

- node-scoped invalidation remains relevant across value changes until a validation causally covers it;
- proof-scoped invalidation removes one incoming proof edge for one exact ValueId until a validation causally covers that edge barrier and re-proves the edge;
- value-scoped invalidation affects persistent freshness only for its named ValueId and does not remove incoming validity proof by itself.

Proof barriers are **negative edge evidence**, not whole-certificate invalidations. This is essential for independent maintenance: concurrent barriers for the same V can remove different edges without making every independently authored target certificate unusable.

## Current validation candidates

For present K:

```text
Validations(K) = {
    C | C is ValidateEvent
        and C.node == K
        and C.value == valueId(K)
}
```

Every retained C is already assumed well formed historical evidence.

For current projection define:

```text
currentInputs(K) = set(currentInputEdges(K))
certificateInputs(C) = set(entry.input for entry in C.basis)
```

A validation is **current-shape-compatible** iff:

```text
certificateInputs(C) == currentInputs(K)
```

Because basis input NodeKeys are explicit, order changes alone do not invalidate certificate; input-set changes do.

A supported Journal-aware schema migration establishes proof state compatible with target schema. It may preserve current ValueId when migration preserves semantic occurrence; schema change alone does not require new occurrence.

A validation for current ValueId with different historical input set remains inspectable history but is not current structural proof.

## Basis lookup

Because basis input keys are unique:

```text
basisValue(C,D) =
    C.basis entry with input == D .value
```

for D in `certificateInputs(C)`.

For current-shape-compatible certificate this is defined for every direct input.

`"unknown"` is defined basis value but never equals current ValueId.

## Eligible certificate

A certificate can be selected for current proof only when:

```text
eligibleCertificate(K,C) iff
    C in Validations(K)
    and current-shape-compatible(C,K)
    and not uncoveredNodeInvalidation(K,C)
```

Thus true node invalidation rejects every certificate which did not causally observe it, regardless of occurrence.

Proof barriers do **not** make the whole certificate ineligible. They are applied to individual basis edges below. This lets one certificate continue to prove unaffected inputs while maintenance retires only the exact incoming edges it intended to weaken.

## Effective basis match

For eligible C and direct input D:

```text
basisEntryEffective(K,C,D) iff
    basisValue(C,D) == valueId(D)
    and not uncoveredProofBarrier(K,D,C)
    and mergesCovered(C,D)
```

### Merge coverage

A merge changes a merge node's value without changing its `valueId`, so naming the current `ValueId` is not enough for a certificate on a merge input:

```text
mergesCovered(C,D) iff
    every M in MergeEvents(D) happened before C
```

`MergeEvents(D)` here counts every merge record of D, below the floor too, whether or not D has a merge rule in the running schema (a node without merge records is covered trivially). That only makes the clause stricter, and keeps it a per-writer maximum coordinate which does not depend on admission order. A dependent validated before another device's merge is therefore stale once synchronization brings that merge, and becomes fresh again only through a validation which observed it.

Then:

```text
effectiveBasisMatchCount(K,C) =
    number of D in currentInputEdges(K) such that
        basisEntryEffective(K,C,D)
```

For maintenance reasoning also define the effective proof edges of one eligible certificate and their union across all eligible retained certificates for the selected occurrence:

```text
effectiveProofEdges(K,C) = {
    D in currentInputEdges(K)
    | basisEntryEffective(K,C,D)
}

eligibleEffectiveProofUnion(K) =
    union effectiveProofEdges(K,C)
    over every eligibleCertificate(K,C)
```

`eligibleEffectiveProofUnion(K)` is **not** replay's positive validity relation. Replay still selects exactly one certificate and never combines positive proof. The union is only a maintenance analysis set: it identifies every incoming edge that some already-retained eligible certificate could expose if certificate selection changes after proof weakening.

`"unknown"` contributes no match.

A proof barrier for `(V,D)` is cleared for one certificate only when that certificate causally observes the barrier. A concurrent certificate may still prove other inputs, but it cannot re-establish D merely by having greater clock authority.

Consequently, a concurrent validation for the same V which did not observe a reset- or migration-authored `proof(V,D)` barrier cannot re-establish D when the histories later meet. This is intentional causal semantics: that validation contains no evidence that D was revalidated after the maintenance weakening. D can be restored only by a validation causally after the barrier which explicitly proves it again. The effect remains scoped to exact V and D; a replacement ValueId V2 is unaffected.

## Certificate selection

Journal 3 retains all certificates, so replay chooses strongest sound current proof rather than letting concurrent clock tie-break hide causally later revalidation.

Choose exactly one certificate:

```text
certificate(K) = eligible C maximizing lexicographically:
    1. effectiveBasisMatchCount(K,C)
    2. coversValueInvalidations(K,C)
       where true > false
    3. authorityCompare(C, ...)
```

If no eligible certificate, K has no current certificate.

Second key is essential. Suppose C2 causally follows/covers value-scoped invalidation of current ValueId, while concurrent C1 has the same effective basis strength but greater clock-derived authority. C2 must win because it contains stronger causal proof about current occurrence.

Authority remains deterministic tie-break only among certificates with equal effective basis applicability and equal current-value-invalidation coverage.

Replay never synthesizes positive proof by combining entries from different validations. Multiple proof barriers may, however, independently remove edges from the selected certificate; that is accumulation of negative evidence, not certificate mixing.

For ordinary single-writer evolution, latest successful validation normally has complete current input basis, covers prior invalidations/barriers, and wins naturally.

## Incoming validity edge

For current structural edge `D -> K`:

```text
edgeValid(D,K) iff
    present(D)
    and present(K)
    and certificate(K) exists
    and basisEntryEffective(K, certificate(K), D)
```

A value-scoped invalidation does not by itself remove incoming validity proof. This preserves distinction between proof validity and persistent stale freshness.

Legacy inverse relation is:

```text
nodeIdentifier(K) in valid[nodeIdentifier(D)]
    iff edgeValid(D,K)
```

All positive validity edges for K come from one selected certificate. Proof barriers may only remove edges from that certificate.

## Freshness

Freshness is derived recursively over current schema DAG.

For present K:

```text
fresh(K) iff
    certificate(K) exists
    and effectiveBasisMatchCount(K, certificate(K))
        == currentInputEdges(K).length
    and coversValueInvalidations(K, certificate(K))
    and for every D in currentInputEdges(K):
        present(D)
        and fresh(D)
```

For zero-input node, full-basis/input condition is vacuous; it still requires eligible certificate covering all current-value invalidations.

Legacy freshness projection is:

```text
freshness[nodeIdentifier(K)] = "up-to-date"
    iff fresh(K)

freshness[nodeIdentifier(K)] = "potentially-outdated"
    iff present(K) and not fresh(K)
```

## Persistent propagated staleness

Existing flag-based algorithm requires propagated stale state to persist even if upstream node later revalidates unchanged.

Journal records that transition using value-scoped InvalidateEvent for affected cached occurrence.

Therefore replay does not make stale dependent fresh merely because all inputs later become fresh again. Dependent itself needs causally later validation covering its stale marker.

```text
selfProofReady(K) iff
    present(K)
    and certificate(K) exists
    and effectiveBasisMatchCount(K, certificate(K)) == currentInputEdges(K).length
    and coversValueInvalidations(K, certificate(K))
```

Every supported committed projection satisfies:

```text
selfProofReady(K) => fresh(K)
```

The value-scoped marker rule is procedural, not a second committed-state implication. At each authoring path's **pre-marker replay cut**, if K's own proof is ready, the operation's target/settled semantics require K to remain persistently stale, and that staleness is attributable only to direct-input freshness, the path must ensure a current-value `InvalidateEvent` exists before publication:

- ordinary emission for runtime propagated invalidation;
- synchronization normalization for merged-input staleness;
- pre-Journal bootstrap join when combined canonical/joining evidence makes a selected occurrence stale solely through a stale input;
- reset when source target stores persistent stale state;
- migration when migration target stores persistent propagated stale state.

Once that marker is present and not causally covered by a later validation, `coversValueInvalidations` is false and therefore `selfProofReady(K)` is false in the committed state. This is what makes the committed invariant satisfiable while preventing a later upstream `Unchanged` from silently freshening K.

Bootstrap additionally treats an **exact shared occurrence** conservatively: if either canonical or joining legacy copy was stale, the joined shared ValueId retains an uncovered value-scoped bootstrap invalidation. A fresh joining copy cannot causally validate away canonical stale evidence merely by upgrading later.

A node currently stale for a different persistent own-state reason—basis mismatch, uncovered node invalidation, an effective-basis deficit caused by proof barriers, or already-uncovered current-value invalidation—does not require duplicate value marker merely because replay says stale.

## Lowering to existing graph storage

Let:

```text
PresentKeys = { K | present(K) }
```

### identifiers_keys_map

For every K in PresentKeys:

```text
identifiers_keys_map[nodeIdentifier(K)] = K
```

and no other entries.

### values

For every K in PresentKeys:

```text
values[nodeIdentifier(K)] = payload(K)
```

### timestamps

For every K in PresentKeys:

```text
timestamps[nodeIdentifier(K)] = {
    createdAt: serializeCanonical(createdAt(K)),
    modifiedAt: serializeCanonical(modifiedAt(K))
}
```

Semantic timestamp is exact instant carried by selected ValueEvent, or for a merge node by the record §Merge nodes selects; replay does not substitute current time.

### freshness

Write freshness state derived above for every present K.

### valid

For every current structural edge D -> K, include K's selected identifier in `valid[D]` exactly when `edgeValid(D,K)`.

No validity entry may mention absent/losing identifier.

### graph_scheme / structural dependency relation

Structural dependencies are derived from current application/schema interpretation exactly as existing graph design.

Persisted current `graph_scheme` is lowering of current schema/version contract. Journal history does not treat mutable `graph_scheme` bytes as conflict authority.

Schema migration establishes current proof/freshness state compatible with target schema before target becomes active.

## Host-local allocation watermark

For local writer A:

```text
WriterState(A) = all WriterStateRecords authored by A
```

If none, replay uses defined initial local `last_node_index` (currently zero).

Otherwise:

```text
last_node_index =
    lastNodeIndex of the last A-local WriterStateRecord in sequence order
```

Because a supported writer stream is nondecreasing (`incremental-graph-journal-well-formedness.md` §WriterStateRecord rules), this is also the greatest A-local value; the two readings agree on every supported Journal.

WriterState values must be monotone nondecreasing within the retained writer stream being replayed.

Foreign writer-state records do not change this database's local watermark.

Before continuing local allocation, the reconstructed watermark must cover every local index retired by the retained local-writer history. Migration preserves retained history and therefore preserves that watermark. Continuation-safe absent restoration may reconstruct an older watermark together with an older writer prefix; indices allocated only in the discarded suffix may be reallocated exactly when `database-lifecycle.md` §4.1 guarantees that suffix cannot later enter supported retained history.

## Replay equality

Two current projections are semantically equivalent when they agree on:

- current present semantic NodeKeys;
- selected ValueId for every present node;
- exact payload;
- createdAt/modifiedAt;
- selected NodeIdentifier;
- freshness;
- semantic validity edges;
- local writer last_node_index when comparing same local-writer projection; and
- current schema-derived structural representation required by graph storage contract.

Temporary paths, inactive replica-slot names, transport metadata, LevelDB internal sequence numbers, and derived Journal index layouts are excluded.

## Replay algorithms and streamability

Definitions above are declarative.

Replay processing MUST satisfy `$id-4924739474925738`. Complete-history replay remains a valid algorithm for Journal-aware migration, explicit rebuild/maintenance, and the reference oracle, but ordinary publication, synchronization/reset, and routine open additionally obey the change-bounded validation contract in `$id-6845129073418625`; those transitions MUST NOT use complete-history replay/validation as a fallback for unrelated retained history.

Head selection, eligible-certificate evaluation, invalidation/barrier evaluation, writer-state reconstruction, and projection lowering must be implementable through ordered/indexed iteration, bounded iterator/runtime buffers, per-node streaming/folding, durable derived indexes/checkpoints, or observationally equivalent incremental mechanisms.

Declarative notation such as `History(K)`, `HeadCandidates(K)`, or the set of eligible certificates does not require constructing those complete sets in memory. An implementation may use graph-sized derived state independently required by IncrementalGraph correctness. Whole-replica **non-validation** graph work may occur where the owning transition permits it, but historical validation/replay of unrelated retained records remains forbidden on the change-bounded paths above.

Record arrival/chunking order must not change the final result for one final supported Journal.

For the incrementally maintained retained replay state, records may be staged in any order, writer by writer included, but every **projection cut** must be causally closed: when the state is projected, every record it has staged has every record it references staged too, in particular a ValidateEvent the ValueEvents it names, local or foreign. Within that domain chunking and cut points do not change the result. Synchronization and reset stage a whole admitted import before they project it, and ordinary publication stages its own records in publication order, so every cut they take is closed. A cut which is not causally closed is outside the supported domain; the incremental state may prune a certificate whose target has not yet arrived.

A clear whole-history **streaming scan** should remain available as the migration/rebuild/reference-test path; "whole-history" here describes how much history is read, not how much must coexist in RAM.

## Replay checkpoint correctness

A checkpoint names exact JournalFrontier F and contains derived state equivalent to replaying history through F under compatible schema/current database interpretation.

Usable only when:

```text
checkpointProjection == project(journal through F)
```

Checkpoint loss is harmless to authority. Authoritative journal-record loss is not.

Database format migration may discard/rebuild checkpoints rather than versioning independently.

## Corruption/inconsistency handling

Replay/import rejects rather than guesses on writer holes, same-ID disagreement, wrong current format, non-closed contexts, impossible references, malformed bases/timestamps, invalid NodeIdentifier reuse, decreasing writer state, non-dependency-closed selected heads, or persisted graph disagreement.

Payload equality is never repair mechanism for journal identity, reference, or provenance conflicts.
