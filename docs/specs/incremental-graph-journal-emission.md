# IncrementalGraph Journal 3 Event Emission

## Purpose

This document maps ordinary IncrementalGraph transitions to replay-complete Journal records. Synchronization, reset, bootstrap, recovery, and migration have separate maintenance rules.

## Emission law

For every successful ordinary committed graph transition:

```text
project(Jafter) == Gafter
```

An API call which produces no persisted semantic graph change need not append a semantic record merely because it ran.

## Staging and serialized finalization

Computors may run before final publication and may stage semantic intents. Durable Journal coordinates are allocated only inside the serialized graph finalization boundary. The finalization procedure and its ordering are stated once, in `incremental-graph-journal-locking.md` §Ordinary graph operations; this document adds only what emission must produce inside it (contexts, bases, publication order, writer state).

Failed transactions consume no durable sequence coordinate.

## Contexts are complete semantic observation

Ordinary emission follows the context-construction rule owned by `incremental-graph-journal-types.md` §Causal context. Context is finalized from the complete committed retained frontier, not from the subset of history touched by the computation, validation basis, or event references.

The narrow pre-Journal historical-value conversion exception remains the one exception defined by that owner; ordinary emission cannot use it.

## Fresh pull no-op

If K is already fresh and pull changes no persisted state:

```text
no semantic Journal record
```

Reading a cached value is not historical mutation.

## First materialization or changed recomputation

When K becomes a new semantic value occurrence, emit:

1. `ValueEvent` containing the exact committed NodeKey, NodeIdentifier, payload, `createdAt`, and `modifiedAt`;
2. `ValidateEvent` targeting that new ValueId with one canonical-order basis entry per current direct input:

```text
{ input: D, value: finalCurrentValueId(D) }
```

Normal compute validation never uses `"unknown"`.

The ValueEvent precedes references to it.

## `Unchanged` and cache revalidation

When K's semantic value occurrence is preserved, keep its existing ValueId. If the operation revalidates it, emit a new ValidateEvent for that ValueId with the finalized current input basis.

Proof state is not value-occurrence identity.

## Explicit invalidation

Explicit invalidation of K emits:

```text
InvalidateEvent {
    node: K,
    scope: { kind: "node" },
    reason: "explicit"
}
```

A validation clears its effect only by causally observing it.

## Propagated persistent staleness

When ordinary graph semantics persist a fresh -> stale flag transition on cached dependent D without deleting D, emit:

```text
InvalidateEvent {
    node: D,
    scope: { kind: "value", value: currentValueId(D) },
    reason: "propagated"
}
```

This does not directly remove D's incoming proof. It keeps that exact occurrence stale until D itself validates/recomputes.

## Merge

A node with a merge operator (`all_events`, `deleted_entries`; `incremental-graph-journal-types.md` §MergeEvent) is written as a change, never by its computor. Its computor gives only the initial empty value of its first materialization, and `Unchanged` afterwards, so the materialization emits the usual `ValueEvent` with an empty payload and its `ValidateEvent`.

`IncrementalGraph.merge(K, put, remove)` is the one ordinary operation which changes a merge node. It first pulls K so that it is materialized. Then, in one transaction and as a daytime activity, so that no pull is in flight while it lands, and while holding K's telescope, so that no other merge of K reads K's value before this one has written it (daytime admits many holders, and a merge is a read-modify-write of K's whole value; `incremental-graph-locking-design.md` §Deadlock Discipline), it:

1. drops every part of the change that changes nothing (a put of an element K already holds, a remove of a key it does not hold); a change left with no key emits nothing;
2. writes K's new value and modification time, keeping its `ValueId`, `NodeIdentifier` and `createdAt`;
3. clears K's outgoing validity and persists the staleness it propagates, exactly as a changed recomputation does, so a dependent recomputes on its next pull rather than revalidating as unchanged;
4. emits:

```text
MergeEvent {
    node: K,
    change: canonical(remaining change),
    modifiedAt: now,
    reason: "operation"
}
```

followed by the propagated-staleness `InvalidateEvent`s of §Propagated persistent staleness.

The entry transaction is the only caller: an added or edited entry is a put on `all_events`, a deleted entry a put of its id on `deleted_entries`, a restored or edited entry a remove of its id there. One user operation is one merge per node it changes, so the history of `all_events` grows by the size of the change, not by the size of the list.

## Deletion

When ordinary graph semantics remove K's materialization, emit:

```text
DeleteEvent {
    node: K,
    reason: "operation"
}
```

If structural closure requires deleting dependents, emit the complete actual closure cause-before-dependent. Historical values remain retained.

## Writer state

Whenever ordinary publication durably advances local `last_node_index`, include a WriterStateRecord sufficient for replay to reconstruct the resulting nondecreasing watermark. No redundant writer-state record is required when allocation did not advance.

## Publication order

One publication uses a deterministic order extending semantic dependencies:

- referenced ValueEvent before its references;
- a merge before the propagated staleness it causes;
- cause before propagated stale effect;
- input/structural deletion before dependent deletion;
- deterministic WriterState placement.

Canonical NodeKey and stable record-kind order may break otherwise-unconstrained ties.

## Validation basis finalization

The persisted validation basis describes the **actual committed** computation/proof. If a staged computation can no longer legitimately commit against final direct-input ValueIds, the graph operation must retry/recompute/fail according to existing transaction semantics; Journal emission must not record a false basis.

## Atomicity and allocator safety

Graph mutation, Journal records, local writer head, allocator watermark, authority high-water, and required committed-pair/derived state become durable together. Volatile allocator/index state must not outrun durable success. That state is the committed identifier lookup, the committed `last_node_index` and the retained-state cache: each changes only after the write that makes it durable. The reservation counter which mints new NodeIdentifiers may run ahead of durable success; the gaps it leaves after a failed operation are allowed (`incremental-graph-last-node-index.md`). An operation which reserved identifiers but staged no Journal record commits nothing (`incremental-graph-journal-locking.md` §Journal completeness).

## No payload-equality identity inference

Emission never searches history for equal payload bytes to reuse an unrelated ValueId. ValueId is preserved only when the graph semantics preserve the existing occurrence.

## Maintenance boundary

Maintenance transitions also separate value identity from proof/freshness state:

- reset preserves a ValueId when the requested occurrence already exists;
- bootstrap may establish/reuse historical occurrence identities under its special legacy rules;
- Journal-aware migration preserves ValueId for occurrence-preserving semantic decisions such as `keep` and `invalidate`;
- representation-only Journal format change is performed by the canonical whole-history codec while selected preserved state uses `keep`;
- maintenance-only proof weakening uses `proof(V,D)` negative edge evidence rather than creating a new ValueEvent; and
- persistent stale state uses `value(V)` invalidation.

A maintenance ValueEvent is authored only when that lifecycle rule genuinely creates/replaces the semantic occurrence.

All maintenance still obeys immutable writer identity, sequence contiguity, causal/reference rules, authority extension, and atomic Journal/projection publication, except for the explicitly specified historical bootstrap-value causality rule.
