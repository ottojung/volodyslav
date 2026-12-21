# IncrementalGraph Journal 3 Locking and Atomic Publication

## Purpose

Journal 3 reuses the existing IncrementalGraph locking/publication model. It does not introduce an independent lock hierarchy.

The additional requirement is atomic consistency between authoritative Journal history and the materialized graph projection.

## Fundamental publication invariant

At every supported observable committed boundary:

```text
persistedGraph == project(retainedJournal)
```

No supported state exposes new Journal + old graph or old Journal + new graph.

## Ordinary graph operations

Ordinary `pull()`/`invalidate()` may compute before final publication, but exact Journal IDs/contexts/authority coordinates are finalized only inside the serialized commit boundary.

Finalization:

1. holds existing publication/darkroom protection;
2. observes the latest committed graph/Journal frontier;
3. reconciles the staged transition against committed state: drops staged effects which did not happen, adds effects discovered during reconciliation, and constructs validation bases from the final current direct-input ValueIds;
4. allocates one contiguous local-writer range;
5. orders records by semantic reference/dependency constraints;
6. assigns contexts according to `incremental-graph-journal-types.md` §Causal context from the complete committed retained frontier observed in step 2 plus earlier same-publication records;
7. allocates AuthorityTimes after causal predecessors;
8. atomically writes Journal records + graph mutations together with the resulting local writer head, allocator watermark, authority high-water, and committed active-pair metadata;
9. updates volatile allocator/index caches only after durable success.

A failed ordinary operation consumes no durable Journal coordinate.

This list is the one normative statement of finalization; `incremental-graph-journal-emission.md` and `incremental-graph-journal-api.md` refer to it.

## Context finalization

Locking supplies the serialized committed frontier used by the context rule in `incremental-graph-journal-types.md` §Causal context. Ordinary finalization does not reduce that frontier to only the history referenced by the staged computation.

The pre-Journal historical ValueEvent conversion exception remains owned by the context/bootstrap specifications.

## Same-publication ordering

Deterministic ordering extends semantic constraints: value before validation, referenced same-publication input before certificate, cause before propagated invalidation/deletion, and no forward reference.

## Ordinary operation boundaries

The unit of ordinary publication is one **operation**: one `pull()` of one concrete node, or one `invalidate()`. Each operation has its own transaction and publishes graph + Journal in one atomic write.

A dependency pull made from inside a computor is its own operation (`incremental-graph-volatile-consistency.md` P11, `incremental-graph-locking-design.md` §pull). It runs under the dependency's telescope, and it commits, with its Journal records, before the telescope is released and before the parent computor receives the value. Therefore:

- a failing parent computor publishes nothing of its own, and does not undo its dependencies' committed operations;
- a concurrent pull of the same node waits on that node's telescope and then reads the committed result, so no operation recomputes a node from committed state another open operation has already superseded;
- the input occurrences a parent's validation basis names (`incremental-graph-journal-emission.md` §Validation basis finalization) are the committed occurrences its computor received.

Telescope/nighttime/darkroom rules determine the legitimate graph transition; Journal finalization records it.

## Journal completeness

Every write to a replica's graph sublevels (`values`, `freshness`, `valid`, `timestamps`) is made by a supported transition whose Journal records describe it, in the same atomic write. A code path which writes graph sublevels without the records that describe the write is a defect, whatever its caller.

The only replica keys a transition may write without a describing record are the **constant record-less keys**: the identifier map and `last_node_index` in `global`, the committed writer state and retained-state metadata derived from the Journal, and the version, graph-scheme and fingerprint metadata owned by migration and lifecycle. Their number does not grow with the graph or with history. Mechanisms which derive a set of changed keys from the Journal (`incremental-graph-journal-sync.md` §Staged publication) must include every constant record-less key.

The constant record-less keys are written only alongside a transition which also stages Journal records. An ordinary user operation which reserved node identifiers but staged no Journal intent fails `JournalPublicationError` and commits nothing: its identifier-map and `last_node_index` writes would be durable with no record that explains them. Its reservations are given up as for any failed operation.

## Synchronization

Synchronization may stream imported records into inactive staging. Before active publication it obtains exclusive maintenance ownership.

Receiver normalization is finalized after the imported frontier it normalizes. Imported records retain their original IDs, contexts, and authority.

### Same-writer-behind boundary

Locking adds no special semantics here. The lifecycle condition is owned by `database-lifecycle.md` §5 and synchronization behavior by `incremental-graph-journal-sync.md` §Receiver-local writer ahead in the source is unsupported state. The locking requirement is only that a failed operation publish no staged import/normalization state.

## Reset

Reset runs as exclusive maintenance.

Reset's own-writer-ahead precondition is owned by `incremental-graph-journal-reset.md` §Preconditions and `database-lifecycle.md` §5; locking only guarantees failure publishes no staged state.

Otherwise reset stages only required Value/Delete/Validate/Invalidate records. Preserved ValueIds are not reallocated merely because reset is maintenance.

If target proof is weaker for preserved V, reset stages one edge-specific barrier for every non-target edge `D -> K` that any eligible retained certificate for V could expose:

```text
Invalidate(
    node=K,
    scope={kind:"proof", value:V, input:D},
    reason="reset"
)
```

before any target validation which re-proves retained edges. It does **not** use node scope merely as a certificate-selection barrier, and it does not retire unrelated proof edges for V.

Reset persistent-stale marker authoring is owned by `incremental-graph-journal-reset.md` §Pass 3 using `selfProofReady(K)` from `incremental-graph-journal-replay.md` §Persistent propagated staleness. Locking only requires any resulting marker to participate in the same atomic reset publication.

Reset-authored events causally follow the union they intentionally repair.

## Absent-installation restore

Receiver-less restore applies only when the local database is completely absent. It authors no semantic history merely to copy already-existing history; it atomically establishes local storage/projection and adopts the continuation-safe snapshot's `localWriter` before ordinary writes.

## Pre-Journal canonical bootstrap

The bootstrap gate first obtains the cohort-bootstrap-source decision:

- compatible immutable artifact -> creator-resume or ordinary join by local fingerprint;
- definite absence -> stage a deterministic candidate, but do not cut over;
- indeterminate/error -> fail without bootstrap history.

A staged candidate becomes canonical only through `publishCanonicalBootstrapIfAbsent`. Conditional publication is the cross-installation arbitration boundary required by `$id-1847369205416728`; local maintenance locking does not substitute for it. `Published` permits creator cutover, `AlreadyExists(B)` redirects to creator-resume/join, and an indeterminate publication outcome leaves the active legacy database unchanged until re-query resolves the winner.

A release which does not support the artifact target version/schema fails compatibility before staging.

### Bootstrap semantic-identity boundary

Bootstrap journals the **persisted legacy graph directly**. Before the canonical cut it does not run ordinary semantic migration decisions which create/delete/change graph semantics or synthesize wall-clock/allocator-dependent graph facts.

Thus canonical creation and creator-resume do not regenerate execution-dependent migration results. If actual graph/schema/representation migration is required, it runs only after Journal bootstrap as Journal-aware migration.

### Canonical publication and creator-resume crash window

Ordinary Journal authoring is not enabled until conditional canonical publication has selected a durable artifact and local creator cutover succeeds.

If publication succeeds but its response or creator local active cutover is lost, restart may find pre-Journal local state plus a staged candidate while the canonical source already contains an artifact. Restart re-queries: its own durable artifact enters creator-resume; another creator's artifact causes the staged candidate to be discarded and joined; definite absence permits retry of the same conditional candidate; indeterminate/error makes no active change.

Creator-resume under exclusive maintenance:

1. compares the persisted legacy semantic graph directly with artifact projection; no migration callback reruns;
2. mismatch -> `JournalBootstrapForkError`, no active change;
3. match -> install the exact artifact stream/projection, reconstruct allocator/high-water/indexes, and cut over;
4. allocate no duplicate semantic records.

A different fingerprint cannot use this path.

### Ordinary bootstrap join

Join is not reset:

- an exact equal occurrence reuses canonical ValueId;
- a local-only/different occurrence becomes a historical joining ValueEvent using persisted legacy `modifiedAt`;
- a divergent value does not observe the canonical conflict solely because bootstrap read the artifact;
- canonical presence/local cache absence creates no delete;
- an exact shared occurrence retains the canonical certificate as its positive proof basis rather than receiving a joining-side validation merely to strengthen proof;
- for every canonical incoming edge absent from joining legacy proof, join stages one `proof(sharedV,input)` barrier so shared proof becomes the conservative intersection;
- an exact shared occurrence is persistently stale if either legacy side was stale;
- after direct stale roots, deterministic dependency-topological propagation adds value-scoped bootstrap markers for selected occurrences stale solely through stale inputs;
- WriterState preserves the local allocator watermark.

This ensures a fresh joiner cannot clear canonical stale state and an upstream `Unchanged` cannot later freshen a bootstrap-propagated stale dependent.

Two joiners may assign distinct ValueIds to the same non-canonical occurrence as accepted by `$id-1635227135166767`.

The complete bootstrap-target Journal/projection pair becomes active atomically. Onward semantic migration and post-bootstrap synchronization happen only afterward.

## Journal-aware migration

Migration may perform:

1. deterministic whole-history representation rewrite into an inactive target;
2. semantic target repair.

Representation rewrite preserves old IDs and allocates no new Journal positions.

One pure version codec rewrites every affected retained ValueEvent identically regardless of local selection. Representation-preserving selected state uses `keep`; the canonical codec is the sole source of target representation bytes.

The codec must be total over retained source-version history. If any retained record lacks a deterministic target representation, migration fails `JournalVersionCompatibilityError` before cutover.

Semantic migration may stage:

- ValueEvent for a genuine new/replaced occurrence;
- DeleteEvent for target absence;
- node-scoped InvalidateEvent for a true explicit migration `invalidate()`;
- one `proof(V,D)` barrier for every incoming edge D removed by maintenance-only proof weakening of preserved V;
- ValidateEvent for exact target proof when needed after required invalidation/barriers;
- value-scoped InvalidateEvent for persistent target stale state;
- WriterStateRecord when local allocation watermark changes.

A `proof(V,D)` barrier affects only edge D of occurrence V. Concurrent barriers for the same V compose by removing the union of the named edges; they do not erase unrelated proof or taint another ValueId V2. True explicit invalidation remains node-wide.

Replicas need no shared canonical migration author; independent genuine replacements may later conflict/stale dependents normally.

## Atomic inactive-target cutover

Synchronization/reset/bootstrap/migration may build inactive target state containing Journal, projection, metadata, and derived indexes.

Only after validation/durable flush succeeds may active selection switch atomically. Failure leaves the old supported active database selected; incomplete staging is disposable.

Canonical-artifact publication is one deliberate two-location bootstrap boundary: the artifact may be durable before creator local cutover. Creator-resume makes that crash state recoverable without duplicate history.

## Projection rebuild

Projection rebuild is exclusive maintenance over fixed authoritative Journal state and may reconstruct graph/indexes without semantic authoring. It holds the dome in holiday mode for its whole run, builds into the inactive replica, and publishes by the replica pointer move after verification; `database-lifecycle.md` §11 lists its steps.

## Lock ordering/deadlock requirement

Journal 3 introduces no independent Journal mutex with arbitrary acquisition order. Implementations integrate publication into existing transaction/maintenance ownership with one documented order.

Optimizations may shorten exclusive windows but must not expose split Journal/projection state or finalize records from a stale/unclosed causal frontier.
