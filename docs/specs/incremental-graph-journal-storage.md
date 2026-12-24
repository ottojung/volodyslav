# IncrementalGraph Journal 3 Local Storage Requirements

## Purpose

This document specifies local storage properties required by Journal 3 without choosing a remote/backend product, changing transport behavior, or prescribing exact LevelDB key names.

Existing IncrementalGraph sublevel formats remain unchanged; Journal-specific state lives in new namespaces.

## Required logical state

A conforming implementation can recover:

- every retained Journal record by `JournalRecordId`;
- ordered per-writer ranges/frontiers;
- current local writer identity;
- `global/version` and `global/graph_scheme`;
- the matching materialized graph projection;
- local writer allocator/high-water state; and
- optional rebuildable indexes/checkpoints.

Journal records are authoritative semantic history. Derived indexes/frontier caches are not.

## One current format per active replica

`global/version` selects the complete active representation, including Journal records. Journal records have no independent version tag.

A format migration builds a homogeneous target representation and cuts over only after all retained records have deterministic target encodings and target replay validates.

## Ordered writer ranges

Storage supports efficient logical iteration:

```text
records(author, afterExclusive, throughInclusive)
```

without scanning unrelated writers.

## Canonical record codec

For one current version each record has one canonical representation/meaning.

ValidateEvent bases are self-describing and canonical-order:

```text
{ input: NodeKey, value: ValueId | "unknown" }
```

Invalidate scopes encode distinctly:

```text
{ kind: "node" }
{ kind: "value", value: ValueId }
{ kind: "proof", value: ValueId, input: NodeKey }
```

Storage must not collapse these scopes.

A MergeEvent persists its change as the plain JSON its node's merge rule wrote, or `null` (`incremental-graph-journal-types.md` §MergeEvent). A rule writes each change in one spelling (the default graph's keyed sets order `put` by key and `remove` ascending, each key once, `docs/entries.md` §Merging), so one change has one byte spelling.

Compatibility with the first release that had merge records (the one that wrote `{put, remove}` changes from the Journal itself): an ordinary merge record of `all_events` or `deleted_entries` is written byte for byte as that release wrote it. Two kinds of record differ. A reset that only fixes a merge node's modification time writes a merge record whose change is `null` (`incremental-graph-journal-reset.md` §Merge nodes), which that release refuses to read. And a migration's restatement names every key toward the target, including the keys its ordinary-rank change wins, where that release left those keys out of the restatement (`incremental-graph-journal-migrations.md` §15a); the value is the same, but the record is not. So every device has to be upgraded before it synchronizes with an upgraded one, as for every release that changes what the Journal holds.

## Causal validation support

For semantic `F=(W,q)`:

```text
F.context[W] == q - 1
```

and every included semantic E satisfies:

```text
E.context <= F.context
```

componentwise. Merely checking coordinates are within retained frontier is insufficient.

The narrow historical bootstrap-value exception may omit canonical foreign coordinates, but its stored context remains closed over every coordinate it claims.

## Atomic local publication

Ordinary graph transition and finalized Journal history become durable atomically. Large maintenance operations may build inactive state and atomically switch the active pair.

No supported state exposes new Journal with old graph or old Journal with new graph.

## Lifecycle-owned local persistence

While the local database exists, its authoritative persisted state changes only through supported Volodyslav lifecycle transitions. Local writer head and allocator state do not decrease through such transitions.

Complete disappearance of the local database is supported and yields the lifecycle `Absent` state. Partial Journal truncation, rollback to an older database image, mixed old/new storage, partial restoration, or direct external mutation are unsupported/corrupt storage states rather than inputs to a semantic repair algorithm.

## Immutable same-version record identity

Outside explicit database-format migration, committed `(author,sequence)` meaning is immutable.

Across compatible supported states, `$id-2567281946348705` requires one `JournalRecordId` to identify the same journal record wherever it appears. Same-ID body disagreement is therefore a fork. Representation migration is permitted only when it deterministically preserves JournalRecordId, historical semantic fact, causal/reference meaning, and writer coordinates.

## Total whole-history format rewrite

The normative source->target `JournalFormatCodec` contract and rewrite pipeline are defined in `incremental-graph-journal-migrations.md` §9a.

Storage must support applying that pipeline to **every retained source-format record**, not merely records whose node families remain in target schema. This includes non-selected ValueEvents, historical validation-basis NodeKeys, proof-scope input NodeKeys, and history for target-removed families.

The rewrite decodes the source record, applies the transition's pure NodeKey/value transforms, re-canonicalizes target structures, and encodes the target current format while preserving Journal identity and historical meaning. In particular, ValidationBasis entries are re-sorted by the target canonical persisted NodeKeyString order after NodeKey rewriting.

Codec totality/injectivity and incompatibility semantics are owned by `incremental-graph-journal-migrations.md` §9a. Storage applies that contract and may perform the owner-specified defensive local collision checks; it does not define a second injectivity rule.

A selected occurrence whose semantic meaning survives uses `keep`; the canonical whole-history codec is the only representation-rewrite mechanism.

## Maintenance proof-edge records

When bootstrap/reset/migration preserves occurrence V but intentionally removes incoming validity edge `D -> K`, it may persist:

```text
InvalidateEvent {
    node: K,
    scope: { kind: "proof", value: V, input: D },
    reason: "bootstrap" | "reset" | "migration"
}
```

This is authoritative semantic history, not derived metadata.

Replay treats the barrier as negative evidence only for `(V,D)`. It does not invalidate the whole certificate, unrelated inputs, or another ValueId V2.

Multiple barriers accumulate by removing the union of named edges from effective proof.

True explicit `invalidate(K)` remains node-scoped.

## Persistent stale records

When an owning authoring path requires persistent stale history under `selfProofReady(K)` as defined by `incremental-graph-journal-replay.md` §Persistent propagated staleness, storage retains the resulting uncovered:

```text
Invalidate(K, scope=value(valueId(K)), reason=...)
```

Storage does not independently decide when that marker is required. Retaining it prevents later upstream `Unchanged` from silently erasing a stored stale transition.

## Established local writer monotonicity and absent restoration

Storage obeys the established-writer rollback and complete-absence restoration rules owned by `database-lifecycle.md` §§4–5. In particular, storage does not define a separate same-writer rollback-repair path.

After absent restoration, storage reconstructs at least:

- local Journal head;
- `last_node_index`;
- authority high-water;
- projection; and
- required derived indexes.

## Canonical bootstrap artifact

`CanonicalBootstrapSnapshot` is lifecycle source state, not an active JournalReplica. It contains exactly the original bootstrap cut/version/schema and no later records.

The artifact is immutable while a release claims support for that bootstrap target. A later current `JournalSnapshot` containing the bootstrap prefix is not equivalent.

Creator-resume installs exactly artifact history only after direct persisted-legacy equality validation.

Ordinary bootstrap-join semantics, including exact-shared identity/proof/freshness handling, legacy absence, and historical joining-value causality, are owned by `incremental-graph-journal-migrations.md` §§7.1–7.4. Storage persists the records produced by those rules and does not redefine the merge.

## Existing graph sublevels remain projection

Journal provenance, causal metadata, proof barriers, and synchronization state are not embedded into existing `values`, `freshness`, `valid`, `timestamps`, or identifier formats. Replay lowers semantic state into those existing representations.

The Journal holds a payload as opaque JSON; the `values` sublevel holds the graph's `ComputedValue`s. Lowering a payload into `values` is where it becomes a graph value, so the lowering has the graph check it (`requireComputedValue`, `incremental-graph-journal-types.md` §Value shapes) and abandons the write if it is not one.

## Committed-pair metadata

The following state is part of the atomically published active Journal/projection pair and is **not** an optional rebuildable cache:

- `global/version`;
- `global/graph_scheme`;
- local writer identity;
- local writer head;
- allocator watermark (`last_node_index`);
- authority high-water; and
- active-pair identifier/generation metadata sufficient to identify the selected atomic Journal/projection state.

Every ordinary local publication and every maintenance cutover which selects a new active pair updates/persists the applicable values atomically with that pair. Routine open reads this metadata directly; it does not reconstruct local writer head, allocator watermark, or authority high-water by scanning retained Journal history.

## Change-bounded proof summary

To satisfy `$id-6845129073418625` without rescanning retained certificate history, active/staged Journal state provides an incrementally maintained derived summary equivalent to:

```text
eligibleProofEdgeCount(K,V,D) =
    number of current-shape-compatible ValidateEvents C
    for node K and occurrence V
    which are eligible under current node-invalidations
    and for which basis entry D is effective against
    the current input occurrence and proof barriers
```

For the currently selected occurrence V of K:

```text
D in eligibleEffectiveProofUnion(K)
    iff eligibleProofEdgeCount(K,V,D) > 0
```

`eligibleProofEdgeCount` is only the incrementally maintained index representation of replay's `eligibleEffectiveProofUnion`; it is not a third semantic proof relation. Counts are required rather than a boolean because one certificate may cease to be eligible/effective while another still proves the same edge. The summary is derived state, never semantic authority.

Next to the proof counts the summary keeps, per node with a merge rule, its **fold** (`incremental-graph-journal-replay.md` §Merge nodes): the floor (the authority of the greatest delete), the greatest coordinate per writer among the node's merge records (its merge coverage), the live merge records themselves (their coordinate, authority, reason, change and `modifiedAt`) with the greatest of them, and in memory the rule's state of those records. Records admitted since the state was last read wait and are admitted into it in one batch when it is next read, in any order and any number of times; a delete which raises the floor drops the records it outranks and, when the state already held one, rebuilds the state from the records that remain. A node which received a merge seeds the affected closure of the next projection cut like a node whose occurrence changed, because its dependents' certificates are decided by whether they observed every merge. The persisted retained state stores each fold's floor, coverage and live records but not the rule's state, which reading it back rebuilds; its codec version names that format.

The active summary, or an observationally equivalent indexed representation, is updated incrementally/durably whenever publication or maintenance changes a relevant certificate, invalidation/barrier, selected occurrence, current input ValueId, or schema/input shape. Imported/reset-authored records update a staged summary before cutover. Journal-aware migration may rebuild it while traversing H. A missing/stale summary requires explicit rebuild/maintenance; reset/synchronization/routine open MUST NOT fall back to scanning unrelated retained history.

## Derived indexes

Optional rebuildable indexes may include:

- foreign-writer heads/frontiers;
- node history;
- candidate head/certificate/invalidation indexes other than the required change-bounded proof summary above;
- reverse structural edges;
- context-closure summaries; and
- replay checkpoint references.

They never become independent authority.

When an optional history-proportional index is used to obtain the change-bounded validation/replay costs required by the Journal intents, it is maintained incrementally with each publication/cutover that changes the indexed Journal state, or updated in durable staging before that state becomes active. A missing/stale optional index may be rebuilt only through an explicit rebuild/maintenance transition; ordinary publication, sync/reset, and routine open do not silently fall back to scanning unrelated retained history.

## Stable local snapshots

A local `JournalSyncSource` supplies one immutable committed state containing exact version/schema, localWriter, frontier, corresponding records, and the matching committed materialized projection exposed through `JournalSnapshot.projection`.

That ordinary snapshot is distinct from both:

- `CanonicalBootstrapSnapshot`; and
- a continuation-safe snapshot supplied for complete-absence restoration.

Transport implementation of these abstractions is outside Journal semantics.

## Startup validation

Routine opening of an already-current supported database trusts the lifecycle-owned atomically committed Journal/projection pair rather than re-proving its complete retained history. This follows `$id-6158827469032147` and the routine-open performance requirement `$id-7429043816351276`.

Journal-specific routine open work is bounded by current state, not retained history: it reads current version/schema, local writer identity/head, allocator watermark, authority high-water, and constant-size/current-state committed-pair metadata sufficient to identify one atomically published Journal/projection state. It may validate or reconstruct only current graph metadata/index state whose size is bounded by the current graph; history-proportional Journal indexes are not part of that routine-open bound.

Routine open MUST NOT scan/replay all retained Journal records merely to revalidate stream contiguity, transitive contexts, authority extension, reference causality, validation bases/scopes, or Journal/projection equality. Those invariants are established when history enters or changes supported state.

Ordinary local publication validates only its newly allocated records and projection delta: exact own-prefix/context rules, closure of the contexts those new records claim, authority against the persisted high-water, basis/scope/reference legality, and the resulting graph/Journal delta. It MUST NOT scan or re-validate unrelated retained history.

Synchronization/reset validation is change-bounded under `$id-6845129073418625`: validate newly admitted source records plus receiver-authored normalization/reset records and affected projection work, using retained indexes/committed metadata as needed; unrelated retained history is not rescanned.

Whole-retained-history validation is part of Journal-aware migration, whose canonical format rewrite already traverses retained history. Bootstrap and absent restoration validate their own source/artifact/cutover contracts without adding an unrelated full-history revalidation pass. Explicit projection rebuild/maintenance may scan retained history because reconstruction is the requested operation, not an ordinary validation path.

If routine-open metadata is missing/inconsistent with a supported committed active pair, startup fails or enters an explicit supported maintenance/rebuild transition. It does not silently treat a full-history scan as routine validation. Malformed authoritative history encountered by such validation is rejected rather than repaired from mutable graph bytes.

## No destructive replay-history GC

Journal 3 does not destructively delete authoritative old records merely because their current effect can be summarized. Format replacement of the same historical records during version migration is not semantic compaction.
