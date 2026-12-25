# IncrementalGraph Journal 3 Types

## Primitive identities

```text
JournalAuthor   = DatabaseFingerprint
JournalSequence = positive arbitrary-precision integer

JournalRecordId = {
    author: JournalAuthor,
    sequence: JournalSequence
}

JournalFrontier = Map<JournalAuthor, JournalSequence>

AuthorityPhysicalTime = fixed-width non-negative epoch milliseconds
AuthorityLogicalTime  = non-negative arbitrary-precision integer
AuthorityTime = {
    physical: AuthorityPhysicalTime,
    logical: AuthorityLogicalTime
}
```

Missing frontier coordinates mean zero.

A writer A owns one contiguous stream:

```text
A:1, A:2, ..., A:n
```

A supported committed stream contains no holes.

## Retained JournalReplica

Conceptually:

```text
JournalReplica = Map<JournalAuthor, Array<JournalRecord>>
```

where every array is exactly one immutable prefix.

The physical key/value layout is implementation-defined, but it must support ordered per-writer range iteration without requiring the complete journal in RAM.

A supported retained journal satisfies:

1. record `(A,q)` has `id.author == A` and `id.sequence == q`;
2. for every retained A, every sequence `1..frontier[A]` exists;
3. one `JournalRecordId` identifies one journal record across compatible supported states, as required by `$id-2567281946348705`;
4. every retained semantic-event context is a causally closed frontier covered by the retained journal;
5. every retained record is encoded in the one canonical format selected by the replica's current `global/version`.

## Single current record format

Journal records do not carry a per-record format/version discriminator.

The existing database `global/version` value selects the representation of the entire active replica, including journal records and journal-derived metadata. A supported current replica therefore never contains a mixture of old/new journal record formats and ordinary replay never upcasts or downcasts individual records.

A version migration which changes journal representation rewrites every retained record into the target version's canonical format before target cutover. That rewrite may change/add/remove representation fields, but for every pre-existing record it preserves:

- `JournalRecordId`;
- the historical semantic fact represented by that ID;
- causal context/authority meaning;
- ValueId and other cross-record reference identity.

The rewrite contract is total over the **retained source-version record domain**, not merely over nodes which still exist in the target schema. Historical ValueEvents, NodeKeys, validation bases, and other records for a node family removed from the target graph must still have one deterministic target-format representation. Target-schema membership is not a prerequisite for preserving historical bytes/meaning. If a source->target migration cannot define such a total deterministic rewrite, that database-version migration is unsupported and must fail before cutover.

The old active replica and the inactive migration target may temporarily use different whole-database formats while migration is in progress. Each replica itself remains homogeneous.

## Record classes

Core Journal 3 records are:

```text
JournalRecord = SemanticEvent | WriterStateRecord
```

High-level operation/tracing records may be added later as additional immutable non-semantic record classes.

Every record starts with:

```text
JournalRecordBase = {
    id: JournalRecordId
}
```

All local record classes consume writer-local stream positions. Therefore `JournalSequence` is a log coordinate, not a count of semantic value changes.

## Semantic EventRef
Semantic events additionally carry:

```text
EventRef = {
    id: JournalRecordId,
    context: JournalFrontier,
    authorityTime: AuthorityTime
}
```

`context` and `authorityTime` are immutable event meaning.

Two current-format representations claiming one semantic event ID must agree on:

- context;
- authority time;
- node;
- event kind;
- every kind-specific semantic field.

Disagreement is a writer fork/corruption error, not a graph conflict.

## Value identity

```text
ValueId = JournalRecordId
```

A `ValueId` is valid only when its record is a `ValueEvent`.

One ValueId denotes exactly one immutable semantic value occurrence for one semantic `NodeKey`.

Because `ValueId = JournalRecordId`, ValueId inherits `$id-2567281946348705`: across compatible supported states, the same ValueId identifies the same ValueEvent/value occurrence, and distinct ValueEvents cannot share one ValueId.

Payload equality never creates ValueId equality.

## Timestamp representation

```text
CreationTime = fixed-width canonical whole-millisecond epoch instant
ModifiedTime = fixed-width canonical whole-millisecond epoch instant
```

Canonical conversion from legacy timestamp strings is pure/timezone-independent.

Supported records reject malformed or non-exactly-representable timestamps. `createdAt` and `modifiedAt` are persisted physical timestamp data, not an ordering invariant: clock skew, backward wall-clock movement, or recomputation after adopting a future-skewed remote `createdAt` may legitimately produce `createdAt > modifiedAt`.

Conflict authority is carried separately by `AuthorityTime`; replay and bootstrap MUST NOT reject an otherwise valid value occurrence solely because its two persisted timestamps are out of chronological order.

Physical time is fixed-width for asymptotic accounting. History growth appears in journal sequence and HLC logical coordinates.

## SemanticEventBase

```text
SemanticEventBase = JournalRecordBase & {
    context: JournalFrontier,
    authorityTime: AuthorityTime,
    node: NodeKey
}
```

Core semantic events are:

```text
SemanticEvent =
    | ValueEvent
    | DeleteEvent
    | MergeEvent
    | ValidateEvent
    | InvalidateEvent
```

## ValueEvent

```text
ValueEvent = SemanticEventBase & {
    kind: "value",
    nodeIdentifier: NodeIdentifier,
    payload: Json,
    createdAt: CreationTime,
    modifiedAt: ModifiedTime,
    reason: "compute" | "bootstrap" | "reset" | "migration"
}
```

`ValueEvent.id` is the exact ValueId.

The Journal never reads a payload. A payload is the node value as plain JSON: the record holds what `JSON.stringify` writes for the value it is given, and the codec and well-formedness check only that it is plain JSON (`Json`: null, booleans, finite numbers, strings, arrays and plain objects of them). What a node's value looks like is the graph's to decide, and the graph checks it where a value enters the graph (§Value shapes).

The event is replay-complete: replay must not read mutable `values`/`timestamps` to discover this occurrence's payload/timestamps.

For a continuing materialization lineage, local semantic replacement normally preserves the current `createdAt` and `NodeIdentifier` while creating a new payload/`modifiedAt` occurrence.

Deletion ends that materialization lineage. Later materialization from semantic absence follows ordinary graph rules for a new creation time/identifier allocation.

Synchronization copies a foreign ValueEvent unchanged. Receipt does not create another local ValueEvent.

Reset/bootstrap/migration may create a new ValueEvent carrying an already-existing physical NodeIdentifier only when the applicable lifecycle rule genuinely creates or replaces the semantic value occurrence. The new event ID is then a distinct ValueId. Proof/freshness-only changes and whole-Journal representation rewriting preserve the existing ValueId.

### Value shapes

The shape of a node value is not part of the Journal contract. The graph keeps its values as `ComputedValue` (`backend/src/generators/incremental_graph/database/computed_value.js`) and checks a value against that union where it enters the graph:

- a computor's result, before the graph writes it (`recompute.js`); a result which is not a `ComputedValue` fails `InvalidComputorReturnValueError`;
- a migration's values: each value a migration decision produces, and each value a migration transports into the target graph after its codec rewrote it (`migration_occurrences.js`, `migration_source.js`); the codec itself carries values as opaque JSON (`incremental-graph-journal-migrations.md` §9a);
- every payload a Journal projection lowers into a replica's `values` sublevel: on synchronization, reset, bootstrap, rebuild and recovery (`requireComputedValue`); a payload which is not a `ComputedValue` abandons that write before the replica pointer moves, and a staged synchronization checks them before it writes anything into the inactive replica;
- every value of a pre-Journal replica bootstrap reads (`journal_bootstrap_source.js`). A node whose value is not a `ComputedValue` is left out when the graph can compute it again, and makes the replica an unsupported source (`JournalVersionCompatibilityError`) when it holds the user's data (`incremental-graph-journal-migrations.md` §1).

The check of an entry or a transcription inside a value asks only for what the application needs of it: an `id` and a `date`, or a `text`. Every release keeps the values it finds, so older ones lack members which today's have (`docs/entries.md`), and they must be accepted wherever they are held.

A merge node's value is what its rule makes of changes the rule itself checks (`admit` throws on a change it does not accept, and `toward` on a target that is not a value of its node). A foreign record whose payload is plain JSON but not a value of the running graph passes the Journal's checks; the synchronization, reset or bootstrap whose projection would make it a graph value fails before its replica pointer moves. A record whose payload no projection selects is never checked, because it never becomes a graph value.

## NodeIdentifier uniqueness basis

Journal 3 relies on the existing NodeIdentifier allocation contract rather than establishing uniqueness by rescanning historical ValueEvents. The normative uniqueness requirement is `$id-4173361406347342`.

Conceptually a locally allocated NodeIdentifier combines:

```text
(DatabaseFingerprint, local allocation index)
```

The database-fingerprint intent explicitly accepts the negligible probability of two independently-created hosts receiving the same fingerprint. Within one continuing fingerprint namespace, a local allocation index is never reallocated while the earlier allocation can exist in, or later enter, supported retained history.

During normal operation and every supported transition of an existing database, `last_node_index` is monotone. Continuation-safe restoration of a completely absent installation is the deliberate exception: restoration may return to an older writer prefix and reconstruct the allocator watermark from that prefix. Indices allocated only in the discarded local suffix may be reallocated exactly when `database-lifecycle.md` §4.1 guarantees that the old suffix cannot later enter supported retained history.

Therefore NodeIdentifiers are treated as unique across every set of histories that can coexist in or later join supported retained state, under the project's accepted fingerprint-collision assumption plus this allocation rule.

This is a **supported-history uniqueness** invariant, not a "never physically issued twice" invariant over allocations confined to history that is permanently discarded by a continuation-safe lifecycle transition.

Restoration and migration must reconstruct the allocator watermark required by the retained local-writer history before that writer may allocate again. Observable reuse of one physical identifier for incompatible semantic nodes within supported retained history remains corruption, but historical replay does not need a second independent uniqueness mechanism beyond the allocator/fingerprint invariant.

## DeleteEvent

```text
DeleteEvent = SemanticEventBase & {
    kind: "delete",
    reason: "operation" | "reset" | "migration" | "sync"
}
```

DeleteEvent is semantic absence authority for its NodeKey.

It never erases old ValueEvents/payloads from history.

## MergeEvent

A node that more than one device writes to concurrently can be written as changes instead of whole values. Writing it as one whole `ValueEvent` would make two devices' concurrent writes lose one another, because replay keeps the greatest-authority value. Such a node's definition carries a **merge rule** (`NodeDef.merge`), and its writes are merge records:

```text
MergeEvent = SemanticEventBase & {
    kind: "merge",
    change: Json | null,
    modifiedAt: ModifiedTime,
    reason: "operation" | "bootstrap" | "reset" | "migration"
}
```

The Journal never reads a change. A change is the plain JSON the node's merge rule wrote: the codec and well-formedness check only that it is plain JSON (null, booleans, finite numbers, strings, arrays and plain objects of them), and replay hands it back to the rule. A change of `null` carries only its `modifiedAt` and is never handed to a rule (reset authors one, `incremental-graph-journal-reset.md` §Merge nodes). Replay refuses a merge record whose change the rule does not accept. A merge record of a node which has no merge rule in the running schema (a family a later release removed, say) is not refused: it counts for coverage and the modification time, and the node holds its head's payload (`incremental-graph-journal-replay.md` §Merge nodes).

### The merge rule contract

A merge rule is four pure functions over plain JSON, supplied by the application's node definitions and found by the Journal through the running release's compiled schema (`MergeOf`, by node key):

```text
StampedChange = { stamp: MergeStamp, change: Json }

NodeMerge = {
    admit(state: Json | undefined, changes: ReadonlyArray<StampedChange>): Json | undefined,
    valueOf(state: Json | undefined): Json,
    toward(state: Json | undefined, target: Json): Json | undefined,
    apply(value: Json, change: Json): { value: Json, change: Json } | undefined
}
```

- `admit` returns the state holding `state`'s changes and `changes` (`undefined` is the state holding none), and throws on a change it does not accept;
- `valueOf` is the node value of a state;
- `toward` is a change which, stamped greater than every change behind `state`, makes the value `target`; `undefined` exactly when the value already is `target`, so `toward(state, valueOf(state))` is always `undefined`. A target is JSON the Journal read, possibly from another device, so `toward` throws on one that is not a value of its node; the Journal turns that into a `JournalProjectionError` (`changeToward`, `restatedValue`);
- `apply` is the graph's local write: the value a node holding `value` holds after `change`, with the part of the change that changes it, or `undefined` when it changes nothing, so a no-op writes nothing.

The rule satisfies the laws of `incremental-graph-journal-theorems.md` §Merge rule laws: admission is order-, grouping- and duplicate-independent, `toward` reaches its target and gives no change toward the value the state already has, `apply` is admission of the newest change, stamps are read only through their order, whether a change is refused depends on that change alone, and `valueOf` and `toward` are deterministic as JSON.

A merge rule is allowed only on a node definition whose output takes no arguments: the rule is found by a node key's head, and `merge` writes the one node of that head. Schema compilation refuses a merge rule on any other definition.

A node value here is opaque JSON as well. In code a rule is `NodeMerge<V>`: `admit` and `toward` take any JSON, and only `valueOf` and `apply` speak of the graph's value type `V` (`apply` is handed only a value the node holds, by the graph's local write).

### Merge stamps

The Journal hands each change to the rule with a **stamp** built from Journal data only, and the rule compares stamps with the Journal's `compareMergeStamps` and nothing else (law 4): it may keep a stamp in its state, but never reads a rank, a time or an author out of one. A stamp is the JSON tuple `[rank, physical, logical, author, sequence]`:

- the rank is 0 for a **restatement** and 1 for an **ordinary** change. A merge record with `reason` `"bootstrap"`, and the payload of the selected `ValueEvent`, restate data a device held before it had merge records, at the moment it upgraded (`incremental-graph-journal-migrations.md` §15a) or bootstrapped. A merge record with `reason` `"operation"`, `"reset"` or `"migration"` states what a user operation, a reset or a migration changed;
- then the record's authority (§Total semantic authority order).

So every ordinary change outranks every restatement, and within a rank the greater authority wins. The order is total, and two changes have equal stamps only when they are one record's.

### The value of a merge node

The value of a merge node is what its rule makes of these stamped changes:

- the change of every merge record whose authority is greater than that of every `DeleteEvent` of the node (the **floor**), whatever its rank. A delete ends the node's value, so a node deleted and created again does not revive the changes of its earlier life;
- the selected `ValueEvent`'s payload, restated: `toward(undefined, payload)` with that `ValueEvent`'s own stamp of the restatement rank. The selected `ValueEvent` outranks every delete, so it is above the floor.

The node's `ValueEvent`s still decide whether it exists, its `ValueId`, `NodeIdentifier` and `createdAt`. A merge record does not create a `ValueId`: the node keeps its occurrence, and what makes a dependent stale is that its certificate did not observe the merge (`incremental-graph-journal-replay.md` §Merge coverage). The node's `modifiedAt` is that of the greatest-authority merge record above the floor when it outranks the selected `ValueEvent`, and the `ValueEvent`'s otherwise; a merge record with a `null` change counts here as any other.

The graph creates a merge node with the rule's value of no change (`valueOf(undefined)`), so in ordinary operation its value lives in merge records only. A whole payload matters where an occurrence carries one: an occurrence written before the node had merge records, and one that pre-Journal bootstrap transports. Restating it is what keeps such a database's value under replay before its migration has run.

The default graph's merge rules, those of `all_events` and `deleted_entries`, are described in `docs/entries.md` §Merging.

## Self-describing validation basis

A replay log must preserve what one historical validation actually claimed without requiring future software to recover the graph schema which happened to be active when that validation was authored.

Therefore validation bases name semantic input nodes explicitly:

```text
ValidationBasisValue = ValueId | "unknown"

ValidationBasisEntry = {
    input: NodeKey,
    value: ValidationBasisValue
}

ValidationBasis = Array<ValidationBasisEntry>
```

A basis has at most one entry for each semantic input NodeKey.

For a normal Journal-3-native validation under current schema with distinct direct edges:

```text
inputEdges(K) = [D0, D1, ...]
```

its basis contains exactly one entry for every current direct input:

```text
[
    { input: D0, value: currentValueId(D0) },
    { input: D1, value: currentValueId(D1) },
    ...
]
```

The displayed `D0,D1,...` order is illustrative only.

### Canonical NodeKey order

For the current database format, persisted `ValidationBasis` entries are ordered by the canonical persisted semantic identity of their NodeKey:

```text
nodeKeyOrder(A,B) =
    lexicographicCompare(
        nodeKeyStringToString(serializeNodeKey(A)),
        nodeKeyStringToString(serializeNodeKey(B))
    )
```

using the same JavaScript string lexicographic ordering as the current `compareNodeKeyStringByNodeKey` storage comparator.

This is deliberately the order of canonical persisted `NodeKeyString` identities, not the separate typed `compareNodeKey()` ordering. The ordering is independent of graph-schema input position.

If a future database version changes NodeKey representation/order, migration rewrites all retained affected journal records into that version's one canonical representation; current replay is not required to retain an eternal per-record v1 ordering rule.

Replay meaning is keyed by the explicit `input` NodeKey. Canonical NodeKey ordering gives one stable serialization/meaning for the current database representation without possessing the historical schema that authored the certificate.

The current schema is used separately to determine whether the certificate's explicit input-key set is complete/applicable to the current node interpretation.

`"unknown"` is restricted to controlled bootstrap/reset/migration baselines which must reproduce an intentionally missing legacy validity proof when the exact historical occurrence against which that proof was absent is unavailable.

`"unknown"` never equals a ValueId and therefore produces no incoming validity edge.

A normal compute/unchanged/cache-revalidate certificate must not use `"unknown"`.

## ValidateEvent

```text
ValidateEvent = SemanticEventBase & {
    kind: "validate",
    value: ValueId,
    basis: ValidationBasis,
    reason: "compute" | "unchanged" | "cache-revalidate" | "bootstrap" | "reset" | "migration"
}
```

A validation applies only to its named value occurrence.

Its `value` must name a retained ValueEvent for the same semantic node and must causally precede the validation as specified by `incremental-graph-journal-well-formedness.md`.

Every non-unknown basis entry must name a causally prior retained ValueEvent whose semantic node equals that entry's explicit `input` NodeKey.

A newly computed changed value normally authors its ValueEvent before this ValidateEvent. `Unchanged`/cache revalidation author a new validation for the existing ValueId without a new ValueEvent.

## Invalidation scopes

```text
InvalidateScope =
    | { kind: "node" }
    | { kind: "value", value: ValueId }
    | { kind: "proof", value: ValueId, input: NodeKey }
```

The three scopes deliberately represent different semantic facts.

### Node scope

Node-scoped invalidation is independent of the selected value occurrence.

It represents direct/explicit invalidation of the node's incoming cache proof. A validation clears its effect only when the validation causally observes/covers that invalidation.

Because the invalidation is node-wide, a concurrent certificate for another value occurrence which did not observe it is also ineligible. This is intentional for true explicit invalidation and is why maintenance-only proof weakening must not use node scope.

### Value scope

Value-scoped invalidation marks one exact cached occurrence stale without removing its incoming validity proof by itself.

It represents persistent freshness transitions such as propagated invalidation, synchronization propagation, or stale baseline state.

It stops applying when another ValueId becomes the selected current occurrence.

### Proof scope

Proof-scoped invalidation is an occurrence-and-input-specific **proof-edge barrier**:

```text
{ kind: "proof", value: V, input: D }
```

It means that the incoming proof edge `D -> K` for exact occurrence V no longer counts unless a validation which causally observes the barrier explicitly re-establishes that edge.

The barrier is evaluated per basis entry rather than making the whole certificate ineligible. Thus concurrent maintenance on the same V composes monotonically: barriers for different inputs remove the union of those proof edges, while an unrelated retained edge remains usable. Two replicas which independently remove the same input proof do not invalidate each other's otherwise identical target certificates merely because the barriers are concurrent.

A proof-edge barrier does **not** by itself mean V carries a persistent stale flag independent of proof. Persistent freshness uses value scope. It also does not affect certificates for another ValueId selected later or concurrently.

Core Journal 3 uses proof scope for maintenance-only proof weakening in bootstrap/reset/migration. Ordinary explicit invalidation remains node-scoped.

## InvalidateEvent

```text
InvalidateEvent = SemanticEventBase & {
    kind: "invalidate",
    scope: InvalidateScope,
    reason: "explicit" | "propagated" | "sync" | "bootstrap" | "reset" | "migration"
}
```

`reason` is historical/debugging classification. Replay behavior comes from scope, causality, selected value, input edge, and certificates.

A value-scoped or proof-scoped invalidation must name a causally prior retained ValueEvent for the same semantic node. A proof scope's `input` is a semantic NodeKey naming the incoming proof edge being retired; it need not name a currently selected input occurrence.

## WriterStateRecord

Host-local allocation metadata must also be replayable.

Core Journal 3 defines:

```text
WriterStateRecord = JournalRecordBase & {
    kind: "writer-state",
    lastNodeIndex: non-negative integer
}
```

A writer-state record is authored only in its own writer stream.

Within one supported retained writer stream, `lastNodeIndex` records are monotone nondecreasing. Continuation-safe absent restoration may discard an unrecoverable suffix and later reuse its writer coordinates; only the retained/restored stream participates in this monotonicity check.

Foreign writer-state records are retained/relayed but never replace the receiver's own `last_node_index`.

When a local publication durably advances the local allocation watermark, that publication records a writer-state value sufficient for replay to reconstruct the resulting watermark.

## Causal context

For distinct semantic events E and F:

```text
happenedBefore(E,F) iff
    E.id.author == F.id.author
        ? E.id.sequence < F.id.sequence
        : E.id.sequence <= F.context[E.id.author]
```

Same-writer semantic order follows immutable writer-stream order even when non-semantic records lie between two events.

For ordinary local Journal authoring, serialized finalization observes one complete committed retained frontier before allocating the publication's records. Every semantic event in that publication starts from that **entire committed retained frontier**, not merely the records, ValueIds, inputs, or nodes which the operation happened to read or reference.

For an event authored by local writer W, every cross-writer coordinate therefore equals the corresponding coordinate of that committed frontier at finalization. The own-writer coordinate is then extended by writer-stream order so it includes the complete already-committed local prefix plus every earlier record allocated in the same atomic publication. Because every committed retained frontier is already causally closed, this produces a causally closed event context.

For semantic event F with:

```text
F.id = (W,q)
```

its own-writer coordinate is exact:

```text
F.context[W] == q - 1
```

because a writer necessarily observes its complete already-committed local prefix and every earlier record allocated in the same serialized publication.

Cross-writer coordinates must themselves be closed under the causal observations of the included semantic events. Formally, for every retained semantic event E such that:

```text
E.id.sequence <= F.context[E.id.author]
```

F must include everything E had observed:

```text
for every writer A:
    E.context[A] <= F.context[A]
```

Therefore if:

```text
happenedBefore(E,F)
happenedBefore(F,G)
```

then:

```text
happenedBefore(E,G)
```

for every supported journal. `happenedBefore` is a genuine transitive partial order, not merely a direct-observation relation.

Every context coordinate must be retained in a supported journal. A context which points at retained records but omits a causal predecessor of an included semantic event is malformed even though all of its numerical coordinates are individually in range.

### Historical bootstrap conversion exception

The initial conversion of a pre-Journal legacy value occurrence is the only case where **migration execution read order is not itself semantic observation**.

A `ValueEvent(reason="bootstrap")` produced from legacy state represents the historical value occurrence, not a new value write performed at upgrade time. Therefore the bootstrap rules in `incremental-graph-journal-migrations.md` may intentionally omit canonical bootstrap records from a joining legacy ValueEvent's cross-writer context so a pre-existing divergent legacy occurrence remains concurrent with the canonical occurrence.

The resulting context must still satisfy all structural Journal rules:

- exact own-writer prefix `q-1`;
- transitive closure over every coordinate it does include;
- no impossible references;
- authority extending every actual happened-before predecessor.

No ordinary pull, synchronization, reset, or Journal-aware migration may use this exception. Bootstrap Validate/Invalidate records authored after legacy value conversion use normal complete causal observation of the value records they reference.

## Ordinary authority allocation

Each writable database maintains an observed semantic-authority high-water H equal to at least the greatest `AuthorityTime` among semantic events it has observed. H is persisted as committed-pair metadata and is not derived from retained history during routine open.

For an ordinary new semantic event choose `seedPhysical`:

- exact `modifiedAt` for ValueEvent;
- operation/publication wall-clock instant for other events.

Allocate:

```text
p = max(seedPhysical, H.physical)

if p > H.physical:
    nextAuthorityTime = { physical: p, logical: 0 }
else:
    nextAuthorityTime = {
        physical: p,
        logical: H.logical + 1
    }
```

Then advance H to at least that authority.

The high-water is allocator state, not independent semantic authority. Every local publication and maintenance cutover updates/persists it atomically with the selected Journal/projection pair so routine open reads it without scanning retained history, as required by `$id-7429043816351276`.

Reconstruction from retained semantic events is reserved for explicit rebuild, absent restoration, bootstrap, and migration/maintenance transitions whose contracts permit history-sized work; it is not the ordinary-open path.

Journal 3 imposes no maximum-clock-skew rejection rule.

## Pre-Journal bootstrap ValueEvent authority exception

Only ValueEvents converting pre-Journal legacy occurrences as defined by `incremental-graph-journal-migrations.md` may allocate:

```text
authorityTime = {
    physical: canonical(modifiedAt),
    logical: 0
}
```

without first joining migration execution time or an already-read canonical foreign high-water.

This applies both to the canonical creator's baseline ValueEvents and to a late joiner's genuinely different legacy ValueEvents.

The exception is valid because:

1. these events represent pre-existing legacy value versions whose `modifiedAt` is the conflict-version coordinate;
2. each writer enumerates its bootstrap ValueEvents in nondecreasing `(modifiedAt, canonical NodeKey)` order;
3. equal-time same-writer events remain strictly ordered by writer-local sequence in the total EventRef authority order;
4. a joining legacy ValueEvent does not claim happened-before over the canonical conflicting occurrence merely because migration read it;
5. canonical-creator bootstrap Validate/Invalidate events use the deterministic creator rule below; joining-bootstrap Validate/Invalidate events return to ordinary HLC allocation after high-water is raised to include the canonical cut and all joining bootstrap ValueEvents they causally observe.

### Canonical creator post-value authority

The canonical bootstrap candidate must be reproducible byte-for-byte from persisted legacy state. Therefore canonical-creator C2/C3 semantic records do **not** use publication wall clock.

After all canonical C1 ValueEvents have been allocated, initialize `H` to the greatest C1 `AuthorityTime`. Then allocate every canonical C2 ValidateEvent followed by every canonical C3 InvalidateEvent in deterministic record order using:

```text
nextAuthorityTime = {
    physical: H.physical,
    logical: H.logical + 1
}
H = nextAuthorityTime
```

C2 records are ordered by canonical persisted NodeKey. C3 records are ordered by canonical persisted NodeKey. C1 already uses nondecreasing `(modifiedAt, canonical NodeKey)`.

Thus, including writer sequence/context allocation under the deterministic bootstrap record order, the canonical candidate is a pure function of the persisted legacy bootstrap state (including its allocator state) and of the writer fingerprint generated for this bootstrap (`incremental-graph-journal-migrations.md` §5), and contains no upgrade-time clock input.

This deterministic rule applies only to the **canonical creator candidate**. Joining-bootstrap proof/stale records are authored after observing the canonical cut and use the ordinary authority-allocation rule; they are not reconstruction of the canonical candidate.

No ordinary pull, sync, reset, or later Journal-aware migration may use this exception.

## Total semantic authority order

Conflict precedence compares EventRefs by:

```text
authorityCompare(E,F):
    1. authorityTime.physical numerically
    2. authorityTime.logical numerically
    3. id.author lexicographically
    4. id.sequence numerically
```

Sequence is compared only after author equality (because distinct writers have distinct author strings at step 3).

For every supported pair:

```text
happenedBefore(E,F)
    => authorityCompare(E,F) < 0
```

Ordinary HLC allocation guarantees this across observed writers and unequal/successive authority coordinates; bootstrap's equal-time same-writer case is completed by step 4.

Concurrent events are deterministically ordered by this rule. The order is conflict authority, not guaranteed real-world chronology.

## Publication ordering

One atomic local publication allocates a contiguous writer sequence range in deterministic order extending semantic dependency/happened-before constraints.

At minimum:

- a ValueEvent precedes each same-publication ValidateEvent naming its new ValueId;
- every same-publication input ValueEvent referenced by a validation basis precedes that validation;
- a root/direct change precedes propagated invalidations caused by it;
- a dependency structural deletion precedes dependent deletions authored solely because of that absence;
- a record never references a same-publication record allocated after it.

When semantics do not constrain two records, use a stable operation-specific ordering, normally canonical NodeKey then record kind.

Final sequence allocation occurs during serialized publication finalization as defined by the Journal API/locking specs, so failed transactions leave no durable holes.

## Frontier join

For compatible frontiers F and G:

```text
join(F,G)[A] = max(F[A], G[A])
```

A numerical frontier is meaningful only together with actual immutable records through every coordinate.

If two causally closed prefix journals have agreeing overlap, the union represented by the componentwise max is causally closed.

At retained-information level, compatible prefix union is:

- idempotent;
- commutative;
- associative.
