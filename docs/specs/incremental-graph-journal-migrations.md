# IncrementalGraph Journal 3 Bootstrap and Migration

## Purpose

This document specifies two distinct lifecycle transitions:

1. **pre-Journal bootstrap** — convert an already-supported persisted legacy graph into replay-complete Journal history without changing that graph's semantics; and
2. **Journal-aware migration** — migrate an existing Journal database to another database/schema version while retaining historical identity.

Both must preserve the core invariant:

```text
persistedGraph == project(retainedJournal)
```

The central occurrence-identity rule is:

> A new `ValueId` is created only when a semantic value occurrence is genuinely created or replaced. Database-version, schema, representation, proof, or freshness changes alone do not create a new occurrence.

Representation-only changes to retained Journal history are performed by one canonical whole-history format codec.

---

# Part I — Pre-Journal bootstrap

## 1. Bootstrap is semantic identity, not graph migration

Bootstrap records the **already-persisted supported legacy graph** as Journal history.

At the bootstrap cut it preserves exactly:

- materialized semantic NodeKeys;
- NodeIdentifiers;
- payload semantics;
- `createdAt` / `modifiedAt`;
- freshness;
- validity edges;
- `last_node_index`; and
- graph interpretation/schema semantics.

The bootstrap target may use a new database representation/version because Journal storage is introduced, but the graph semantics at that cut are unchanged.

Bootstrap therefore does not execute ordinary semantic migration decisions before Journal identity exists. In particular it does not create/delete/invalidate target graph state, synthesize new timestamps or identifiers, consult randomness/wall clock, or perform another schema-semantic transformation to manufacture the bootstrap target.

If reaching the proposed bootstrap target would require such a transformation, that source/target pair is unsupported and startup fails `JournalVersionCompatibilityError` before authoring bootstrap history.

One thing is not carried over: a cached value the graph does not accept (`incremental-graph-journal-types.md` §Value shapes). Every release keeps the values it finds, so a supported source can hold a value which a much older release computed in the shape it had then. Bootstrap reads the source without such a node, as if it had not been materialized, and without every node which transitively takes it as an input, because a materialized node has all its inputs materialized. Nothing is lost: the graph computes these nodes again when they are asked for. This never applies to a node which holds what only the user can give, that is, one which has no inputs in the source's graph scheme and whose computor has no side effects in the running release (`all_events`, `config`, `ontology`, the diary summary). An unaccepted value of such a node makes the source unsupported, and startup fails `JournalVersionCompatibilityError` before anything is staged, published or written. Which nodes are left out depends on the persisted state alone, and startup logs them.

Actual graph/schema/representation migration happens either:

- before entering the supported pre-Journal source state, using software which owns that older transition; or
- after bootstrap, through the Journal-aware migration rules in Part II.

## 2. Why one canonical bootstrap basis exists

Pre-Journal replicas have no `ValueId`s. If every replica independently converted identical shared cache occurrences, those occurrences would receive unrelated Journal identities.

The canonical bootstrap artifact establishes a shared `ValueId` basis for every legacy occurrence equal to the canonical cut.

This guarantee is intentionally limited. If two late joiners both carry the same occurrence which differs from the canonical cut, each may author its own historical bootstrap ValueEvent and receive a distinct ValueId. Later synchronization may therefore stale dependents naming the losing occurrence. This accepted trade-off is `$id-1635227135166767`.

## 3. Canonical bootstrap artifact

The canonical bootstrap artifact is the **original frozen bootstrap cut**, not an arbitrary current Journal snapshot.

Conceptually:

```text
CanonicalBootstrapSnapshot {
    databaseVersion: Version
    graphSchemeString: string
    creatorWriter: JournalAuthor
    bootstrapFrontier: JournalFrontier

    get(author, sequence) -> JournalRecord | undefined
    iterate(author, afterExclusive, throughInclusive)
        -> AsyncIterable<JournalRecord>
}
```

Required properties:

1. `bootstrapFrontier` is the creator frontier immediately after canonical bootstrap and before ordinary post-bootstrap Journal operations;
2. the artifact exposes exactly records through that frontier and no later history;
3. the cut is causally closed and replayable under its stored version/schema;
4. the artifact is immutable while the running release claims support for that bootstrap target; and
5. a current `JournalSnapshot` containing the same records as a prefix is not a substitute.

A release supports joining an artifact only when:

```text
artifact.databaseVersion   == expectedBootstrapTargetVersion
artifact.graphSchemeString == expectedBootstrapTargetGraphSchemeString
```

Otherwise bootstrap fails `JournalVersionCompatibilityError` before authoring history.

The expected bootstrap target of an installation is exactly the version and graph scheme its own pre-Journal database persists: bootstrap changes neither (§1), whatever release runs it. Installations of one cohort which ran the same pre-Journal version therefore join one artifact even when they upgrade at different times and to different releases, and the ordinary Journal-aware migration then brings each from that stored version to its running release.

No permanent decoder/migration ladder for every historical artifact is required.

## 4. Canonical bootstrap source decision and publication arbitration

The configured transport-neutral `CohortBootstrapSource` supports both observation and atomic first-creator publication:

```text
queryCanonicalBootstrap() ->
    Exists(CanonicalBootstrapSnapshot)
  | DefinitelyAbsent
  | IndeterminateOrError

publishCanonicalBootstrapIfAbsent(candidate) ->
    Published(CanonicalBootstrapSnapshot)
  | AlreadyExists(CanonicalBootstrapSnapshot)
  | IndeterminateOrError
```

This conditional publication is the arbitration required by `$id-1847369205416728`. The query is not the arbitration point.

Query semantics:

1. **Exists** — hold the immutable artifact and use creator-resume or ordinary join according to writer identity;
2. **DefinitelyAbsent** — the installation may construct/stage a deterministic candidate, but MUST still call `publishCanonicalBootstrapIfAbsent`;
3. **IndeterminateOrError** — fail and MUST NOT create competing canonical history.

Publication semantics:

1. **Published(B)** — B is now the one durable canonical artifact for the cohort. The caller may perform local creator cutover only after validating that B is the published form of its staged candidate.
2. **AlreadyExists(B)** — another publication already won, or an earlier attempt by this same creator succeeded and its response was lost. Discard the losing staged candidate. If `B.creatorWriter == local DatabaseFingerprint`, enter creator-resume; otherwise perform ordinary join.
3. **IndeterminateOrError** — the publication outcome is unknown or failed. Do not cut over locally and do not publish another distinct artifact. Keep the supported pre-Journal database selected as the persisted active state, but fail this startup before graph APIs are exposed; resolve the outcome by re-querying before retrying. No Journal-3-controlled legacy mutation occurs while the publication outcome is unresolved.

Semantically, for one cohort canonical slot, concurrent distinct candidates cannot both obtain `Published`. Any transport mechanism is acceptable if it implements that conditional-publication property.

Distinct canonical artifacts discovered despite this contract are unsupported bootstrap forks requiring explicit recovery; they are not payload-merged.

No particular peer must reconcile, acknowledge, or return merely for bootstrap to finish, consistent with `$id-4719065396881648`.

## 5. Canonical creator records

The canonical creator starts its Journal at frontier zero under a **new** `DatabaseFingerprint`, generated for this bootstrap and installed together with its records; the same holds for a joining installation (§7).

A pre-Journal database can be bootstrapped more than once: an installation upgrades, a copy of its pre-Journal database is put back and used, and it upgrades again. Under the persisted fingerprint the second bootstrap would author different records at coordinates other installations already hold from the first. A new fingerprint per bootstrap keeps the two histories two writers, which the ordinary join reconciles. NodeIdentifiers which the pre-Journal database allocated are preserved and keep the prefix they were allocated under.

### 5.1 Deterministic canonical authority

The canonical candidate uses the deterministic authority rules in `incremental-graph-journal-types.md` §Pre-Journal bootstrap ValueEvent authority exception / §Canonical creator post-value authority. It does not consult upgrade/publication wall clock.

Each C1 bootstrap ValueEvent converts one existing legacy occurrence and uses historical legacy authority:

```text
authorityTime = {
    physical: canonical(modifiedAt),
    logical: 0
}
```

Canonical bootstrap ValueEvents are allocated in nondecreasing:

```text
(modifiedAt, canonical NodeKey)
```

so same-writer sequence order does not contradict authority ordering.

### 5.2 Pass C1 — values

For every materialized legacy node K author:

```text
ValueEvent {
    node: K,
    nodeIdentifier: legacyNodeIdentifier(K),
    payload: legacyPayload(K),
    createdAt: legacyCreatedAt(K),
    modifiedAt: legacyModifiedAt(K),
    reason: "bootstrap"
}
```

Call its ID `bootstrapValueId(K)`.

All canonical ValueEvents precede canonical validation events.

#### Pass C1m — merge nodes

For every materialized legacy node K with a merge rule (`incremental-graph-journal-types.md` §MergeEvent) for which `merge(K).toward(undefined, legacyPayload(K))` is a change (it is not for a value the rule gives with no change, such as an empty list), author after every C1 ValueEvent, in canonical value order:

```text
MergeEvent {
    node: K,
    change: merge(K).toward(undefined, legacyPayload(K)),
    modifiedAt: legacyModifiedAt(K),
    reason: "bootstrap"
}
```

with deterministic authority after every C1 occurrence. A joining device authors the same record for each joining merge occurrence it authors itself (Pass J1), so the node then holds what the rule makes of the canonical records and its own together. Like the restatement a migration authors (§15a), a bootstrap MergeEvent restates legacy data and is stamped as a restatement, below every ordinary merge record.

Replay gives a merge node the value its rule makes of the restatement of its payload, which need not be the payload as stored: the default graph's keyed sets order their elements (entries by date then id, ids ascending, `docs/entries.md` §Merging), while a pre-Journal replica stores them in the order they were added. The pre-Journal read therefore reads every node with a valid edge from a merge node whose stored payload differs from its restated value as legacy-stale. C3 invalidates it, so its next pull recomputes it; a reader whose value does not depend on the difference recomputes to `Unchanged` and its dependents are revalidated rather than recomputed.

### 5.3 Pass C2 — validation baseline

For every materialized K in canonical persisted NodeKey order author one self-describing:

```text
ValidateEvent {
    node: K,
    value: bootstrapValueId(K),
    reason: "bootstrap",
    basis: [
        { input: D, value: bootstrapValueId(D) | "unknown" },
        ...
    ]
}
```

with exactly one entry per direct legacy input in canonical persisted NodeKey order.

Use `bootstrapValueId(D)` exactly when legacy validity contains edge `D -> K`; otherwise use `"unknown"`.

### 5.4 Pass C3 — stale state

For every legacy-stale K in canonical persisted NodeKey order author, after its certificate:

```text
InvalidateEvent {
    node: K,
    scope: { kind: "value", value: bootstrapValueId(K) },
    reason: "bootstrap"
}
```

### 5.5 Pass C4 — writer state and conditional publication

Record the creator's legacy `last_node_index` using `WriterStateRecord`.

Freeze the resulting staged candidate at `bootstrapFrontier`. Staging does not make it canonical and does not authorize local cutover.

Call:

```text
publishCanonicalBootstrapIfAbsent(candidate)
```

and handle the result exactly as §4 requires:

- `Published(B)`: validate B is the published candidate, then and only then install/cut over locally and enable ordinary post-bootstrap authoring;
- `AlreadyExists(B)`: discard the staged candidate and use creator-resume or ordinary join according to B's creator writer;
- `IndeterminateOrError`: leave the supported pre-Journal database active and make no local cutover.

Thus no query result alone can make a candidate canonical, and no local creator becomes Journal-active before conditional publication has selected the durable cohort artifact.

## 6. Creator resume and unknown publication outcome

Conditional publication may succeed without the creator receiving the result, so the publication outcome can be unknown while this bootstrap still runs. A crash may also occur after publication and before local cutover, or after the cutover and before the ordinary migration ended (`database-lifecycle.md` §8.1); the next startup is then a new bootstrap with a new fingerprint, which finds the published artifact and joins it like any other installation. Its occurrences are the artifact's own, so the join authors no second occurrence of them.

On retry/restart, first re-query the canonical source:

- `Exists(B)` with `B.creatorWriter ==` the fingerprint of this bootstrap -> validate B and use creator-resume;
- `Exists(B)` with another creator -> discard any staged local candidate and ordinary-join B;
- `DefinitelyAbsent` -> if a deterministic staged/reconstructed candidate is available, retry **that same** conditional publication; do not invent a second distinct candidate;
- `IndeterminateOrError` -> fail without cutover.

If:

```text
local state is still supported pre-Journal state
artifact.creatorWriter == the DatabaseFingerprint of this bootstrap
artifact target version/schema is supported
```

startup uses:

```text
resumeCanonicalBootstrapCreator(legacyState, artifact)
```

It:

1. reads exactly artifact records through `bootstrapFrontier`;
2. projects them using `artifact.creatorWriter` as local writer;
3. compares that projection directly with still-persisted legacy semantics;
4. reruns no migration callback and regenerates no timestamp/identifier;
5. requires equality of presence, payloads, NodeIdentifiers, timestamps, freshness, validity, and allocator state required by bootstrap;
6. on mismatch fails `JournalBootstrapForkError` without authoring/cutover;
7. on equality installs exactly artifact history, reconstructs writer head/allocator/authority/projection/indexes, and atomically cuts over; and
8. resumes the ordinary migration gate from the installed Journal version.

A different fingerprint cannot use creator-resume.

## 7. Joining the canonical bootstrap

A joining installation authors under its own new fingerprint/writer identity (§5), never the creator's.

Let:

```text
B  = held CanonicalBootstrapSnapshot
Jc = exactly records(B) through B.bootstrapFrontier
Pc = project(Jc, localWriter=joiningFingerprint)
Gl = validated persisted joining legacy graph
```

`Gl` is read directly from supported persisted legacy state. It is not produced by rerunning a legacy migration to B's target.

The join is a historical merge, **not reset**.

### 7.1 Historical ValueEvent context exception

A joining host may physically read the canonical artifact while converting a different pre-existing legacy occurrence. That read does not make the old legacy occurrence causally later than the canonical occurrence.

Therefore a locally different bootstrap ValueEvent:

- has exact own-writer prefix context;
- omits synthetic canonical-writer causality;
- remains concurrent with the conflicting canonical value; and
- uses authority seeded from its own legacy `modifiedAt`.

This exception is only for historical pre-Journal value conversion. Later bootstrap proof/stale records use ordinary closed contexts.

### 7.2 Pass J1 — establish value occurrences

For every K materialized in `Gl`, define `joiningOccurrenceValueId(K)` as the Journal identity of the **joining host's own legacy occurrence**:

- if `Pc` contains the same immutable occurrence fields (`NodeIdentifier`, semantic payload, `createdAt`, `modifiedAt`), set `joiningOccurrenceValueId(K) = Pc.valueId(K)` and author no ValueEvent;
- otherwise author one joining-writer historical `ValueEvent(reason="bootstrap")` carrying the persisted legacy occurrence fields and set `joiningOccurrenceValueId(K)` to that new ValueEvent ID.

All joining historical ValueEvents are allocated in nondecreasing:

```text
(modifiedAt, canonical NodeKey)
```

order. This is the same writer-local authority rule as canonical bootstrap and prevents writer sequence from contradicting bootstrap AuthorityTime.

All joining historical ValueEvents are allocated before any joining Validate/Invalidate/WriterState record whose context includes the canonical-writer bootstrap cut. Thus later proof/stale records can causally reference any joining legacy occurrence even when that occurrence is not selected after conflict resolution.

A node present in `Pc` but absent from `Gl` does **not** cause a DeleteEvent. Legacy cache absence is not timestamped deletion evidence.

A local-only node gets a joining bootstrap ValueEvent.

Different occurrences on both sides are concurrent and selected by ordinary Journal authority, principally legacy `modifiedAt`, then deterministic writer/sequence tie-breaks. Upgrade time contributes no precedence.

### 7.3 Pass J2 — local proof and direct stale evidence

#### Locally authored occurrences

For each locally authored selected occurrence K, author a bootstrap ValidateEvent whose basis records the **historical proof actually present in the joining legacy graph**.

For every direct input D:

- if joining legacy validity contains `D -> K`, use `joiningOccurrenceValueId(D)`;
- otherwise use `"unknown"`.

Do **not** substitute the currently selected bootstrap ValueId of D merely because another D occurrence won conflict selection.

Consequently, if the joining host's D occurrence loses to a different canonical/current D occurrence, K's basis still names the joining D occurrence it was actually validated against. Replay then observes the basis mismatch against selected D and K is hard stale rather than manufacturing a validity edge for a combination no legacy replica ever possessed.

If that local K occurrence was stale, follow its validation with `value(V)` bootstrap invalidation.

#### Exact shared occurrences

For an exact occurrence shared with the canonical basis, keep the canonical ValueId and compute the **maximum admissible proof-edge set** conservatively:

```text
CanonicalValid(K)       = canonical semantic validity edges into K
JoiningValid(K)         = joining legacy validity edges into K
SharedAdmissibleValid(K)= CanonicalValid(K) intersect JoiningValid(K)
```

This intersection is an edge-admissibility ceiling, **not** an assertion that every edge in it is valid in the final replay. Positive proof remains occurrence-sensitive.

The canonical certificate remains the positive basis. For every:

```text
D in CanonicalValid(K) - JoiningValid(K)
```

author:

```text
InvalidateEvent {
    node: K,
    scope: { kind: "proof", value: Pc.valueId(K), input: D },
    reason: "bootstrap"
}
```

No joining ValidateEvent is authored merely to retarget an exact-shared occurrence's proof to a different joining input occurrence. Joining-only proof never strengthens it.

After conflict selection, an admissible edge `D -> K` is actually valid only if replay's selected certificate for K names the **currently selected ValueId of D**. Thus if canonical K's certificate names D0 but a newer joining D1 wins, K's D edge is invalid and K is hard stale even when both legacy graphs contained a D -> K validity edge. Bootstrap does not manufacture proof for the cross-occurrence combination.

Shared direct stale evidence is symmetric/conservative:

```text
joinedSharedStaleEvidence(K) =
    canonicalStale(K) OR joiningStale(K)
```

After proof-edge barriers, ensure an **uncovered**:

```text
Invalidate(K, scope=value(Pc.valueId(K)), reason="bootstrap")
```

exists whenever `joinedSharedStaleEvidence(K)` is true.

This OR describes direct persisted stale evidence only; final freshness is still replay-derived. K may additionally be stale because the selected input occurrence does not match the retained proof basis or because an input is stale. Thus a fresh joiner cannot clear canonical stale evidence, a stale joiner can stale a canonical-fresh shared occurrence, and mixed input winners cannot manufacture freshness without changing K's ValueId.

### 7.4 Pass J2b — persist recursive-only staleness

After direct proof/stale roots, process present nodes in deterministic dependency-topological order.

Use `selfProofReady(K)` as defined in `incremental-graph-journal-replay.md` §Persistent propagated staleness, evaluated at this pass's replay cut.

If `selfProofReady(K)` and some direct input is stale, ensure an uncovered:

```text
InvalidateEvent {
    node: K,
    scope: { kind: "value", value: valueId(K) },
    reason: "bootstrap"
}
```

exists.

Because the schema is acyclic, one input-to-dependent topological pass reaches the required fixed point. A later upstream `Unchanged` cannot silently freshen such a dependent.

### 7.5 Pass J3 — joining writer state and cutover

Record the joining writer's `last_node_index` using `WriterStateRecord` when needed.

Then:

```text
Jjoined = Jc + joining bootstrap records
Pjoined = project(Jjoined, joiningFingerprint)
```

Required result:

- canonical-equal occurrences share canonical ValueIds;
- local-only and canonical-only materializations survive;
- conflicting values are selected by normal authority;
- local proof names the joining legacy occurrences it actually depended on, so mixed conflict winners cannot manufacture fresh cross-replica combinations;
- exact-shared proof is capped by the canonical/joining edge intersection, while final validity remains occurrence-sensitive to the retained certificate basis and selected input ValueIds;
- exact-shared direct stale evidence is conservative across both sides, while final replay may additionally be stale from basis mismatch or stale inputs;
- recursive-only stale transitions are persisted; and
- joining fingerprint/allocator state remains local.

`Pjoined` need not equal `Gl` when value conflicts exist; local differences survive when non-conflicting or when they win ordinary authority.

The Journal/projection pair is atomically installed at the bootstrap target version.

### 7.6 Late join versus unseen post-bootstrap revalidation

Bootstrap intentionally uses only the frozen canonical cut. A joining host's J2 proof barriers and stale markers therefore cannot observe post-bootstrap cohort validations which occurred after that cut but before the late host upgraded.

When those later cohort records are eventually imported, such a validation is concurrent with the joining proof/stale evidence and does not retroactively cover it. The affected occurrence may therefore become stale again or lose an incoming proof edge until a validation **causally after the late join evidence** re-proves it.

This conservative behavior is intentional. Legacy state does not contain enough causal/timestamp information for invalidation/proof changes to soundly assert that an unseen cohort revalidation happened after the joining host's legacy negative evidence. Preferring freshness would risk discarding a real legacy invalidation; the accepted cost is possible redundant revalidation/recomputation after a late join.

## 8. Post-bootstrap history is not bootstrap input

Bootstrap join never uses records beyond `bootstrapFrontier` to construct the canonical basis or historical joining-value causality.

After bootstrap target installation:

1. run any explicitly supported Journal-aware migrations required by the release;
2. reach a version/schema compatible with peers; and only then
3. import post-bootstrap history through ordinary synchronization.

---

# Part II — Journal-aware migration

## 9. Principle

Start from:

```text
Gbefore = project(Jbefore, sourceSchema)
```

First rewrite **all retained history** into the target representation using the directed source->target `JournalFormatCodec` defined in §9a:

```text
Jconverted = rewriteJournalFormat(
    Jbefore,
    sourceVersion,
    targetVersion,
    journalFormatCodec
)
```

For semantic-repair bookkeeping, also define a conceptual target-key view of the pre-migration projection:

```text
GconvertedBefore =
    transportProjectionThroughCodec(
        Gbefore,
        journalFormatCodec
    )
```

For every source-present semantic node `Ks`, let `Kt = rewriteNodeKey(Ks)`. `GconvertedBefore` represents that same selected occurrence under `Kt` and preserves its `ValueId`, `NodeIdentifier`, timestamps, freshness, and occurrence identity; payload representation is rewritten with `rewriteComputedValue(Ks,...)`, and dependency/validity endpoints are rewritten through `rewriteNodeKey`.

This is a conceptual bookkeeping view, not a second persisted migration and not a replay under the target semantic schema. It expresses the **source semantic state in target NodeKey representation** before semantic migration decisions are applied.

Collect the Journal-aware semantic migration decisions, then construct semantic target graph `Gtarget` from `GconvertedBefore` according to §11a **before** M1–M3 author repair history. M1–M3 encode that already-sound target; they do not invent additional proof/freshness merely to make replay equal a desired graph.

Then append only records required so:

```text
Jafter = Jconverted + migration-authored records
project(Jafter, targetSchema) == Gtarget
```

From this point onward, semantic-repair key comparisons and occurrence-preservation lookups operate in the target key space represented by `GconvertedBefore` and `Gtarget`; they do not directly index source-keyed `Gbefore` by a target NodeKey.

Replicas migrate independently; no canonical migration participant is required.

## 9a. Journal format codec contract

Journal-aware representation change has exactly one representation-rewrite mechanism: a pure directed source->target `JournalFormatCodec`. The ordinary pre-Journal `MigrationStorage` API in `migration.md` describes shipped behavior and is not the owner of this Journal 3 codec.

```text
JournalFormatCodec {
    rewriteNodeKey(sourceKey: NodeKey) -> NodeKey
    rewriteComputedValue(
        sourceKey: NodeKey,
        payload: Json
    ) -> ComputedValue
}
```

If a function is omitted, it defaults to the identity transform.

Both functions are synchronous and deterministic. They receive only their explicit arguments plus the fixed source->target migration definition; they receive no database handle, network/filesystem capability, clock, randomness, allocator, migration traversal state, or other mutable replica-local capability.

`rewriteNodeKey` changes representation only: its result denotes the same historical semantic node under the target version. It is injective over the complete supported source NodeKey semantic domain, independent of which keys one replica happens to retain.

Define `SourceNodeKeyDomain(sourceVersion)` as every distinct valid canonical semantic NodeKey which may occur in supported source-version Journal history, including keys for historical node families no longer present in the target schema. For every `K1`, `K2` in that domain:

```text
K1 != K2
    => rewriteNodeKey(K1) != rewriteNodeKey(K2)
```

This is a contract of the codec definition, not a property established solely by scanning one replica's retained history. A concrete migration rejects any collision it observes as defensive validation, but absence of a local collision does not prove the distributed injectivity requirement. A many-to-one node merge is semantic migration, not representation rewrite.

`rewriteComputedValue` likewise changes representation only and preserves the historical semantic value represented by the source ValueEvent. Semantic creation, replacement, or merging belongs to semantic migration decisions rather than the format codec.

The Journal holds a payload as opaque JSON (`incremental-graph-journal-types.md` §ValueEvent), so `rewriteComputedValue` receives the source payload as JSON and returns JSON, and the codec does not check what it returns, nor does the identity default. Retained history may hold a payload no replay selects, such as a superseded record another device wrote, and a check of every rewritten payload would let such a record block every later migration. The graph checks the values that enter it (`incremental-graph-journal-types.md` §Value shapes): each value the migration transports into the target graph is checked after its rewrite, and a value which is not a current-version `ComputedValue` fails the migration before cutover with the reason (`InvalidMigrationDecisionError`). A selected payload is the target graph's value, which §22 step 5 compares with the replay of the rewritten history, so a malformed selected payload cannot pass either.

The whole-history rewrite pipeline:

1. decodes each retained record under the source database version into the Journal semantic model;
2. rewrites every embedded NodeKey using `rewriteNodeKey`, including record node keys, `ValidationBasis.input`, and `proof(V,D)` input keys;
3. rewrites every retained ValueEvent payload using `rewriteComputedValue(sourceKey,payload)`, including non-selected values and values for node families absent from the target schema;
4. preserves `JournalRecordId`, writer sequence, contexts, AuthorityTime meaning, ValueId/reference identity, NodeIdentifier, and timestamps;
5. re-canonicalizes target-format structures after rewriting, including sorting every ValidationBasis by the target version's canonical persisted NodeKeyString order; and
6. encodes the transformed semantic record using the target version's canonical record encoding.

The codec is total over all retained source-version history. If any retained record has no deterministic valid target representation, or a locally observed NodeKey collision witnesses violation of the codec contract, migration fails `JournalVersionCompatibilityError` before cutover.

Two replicas applying the same canonical source->target transition to the same historical record must produce the same target-format record body.

A MergeEvent's change is copied unchanged: the change is its node's merge rule's to read, and the Journal does not read it. When `rewriteComputedValue` rewrites a merge node's values, M1's merge records (§15a) restate the node toward its rewritten value, `Gtarget.payload(K)`, and by the merge rule laws replay then gives that value whatever the converted changes say. This needs no further mechanism, but two conditions follow. The target rule must accept every change the node's converted history carries, as it must whenever a release changes a rule without rewriting history; if it does not, replay of the target refuses the change and the migration fails before cutover. And the rewrite is then a rewriting migration in the sense of §15a, with its limit: its ordinary-rank change carries the authority of the moment each device migrates. A codec which must rewrite merge changes themselves, so that history reads in the new format and no ordinary-rank restatement is needed, needs a change-rewrite hook supplied by the rule, to be added together with the first such codec.

Representation-only selected state uses semantic `keep`; there is no second value-producing migration decision for representation rewriting. A stale kept occurrence does not lose source-replay proof merely because it is stale: Journal provenance distinguishes explicit node invalidation, value-scoped stale state, proof-edge barriers, and recursive staleness. Target-shape changes are handled explicitly by semantic repair.

## 9b. Canonical Journal migration chain

Immutable retained records keep their `JournalRecordId`, so two replicas which share a record and later reach the same version must hold byte-identical bodies for it, whichever path of releases each took. That is a requirement on the **format codec**: every supported transition from a stored version to the running version rewrites retained records through one canonical codec for that pair.

**Current release lineage.** There is no separate database format number: the stored version is the application version, every release so far uses the identity format codec, and the lineage declares one direct edge from every stored version, older or newer, to the running version, executed by the running release's migration callback (`database-lifecycle.md` §8.1). With the identity codec, a retained record's body does not depend on the path, so the byte-identity requirement holds for every direct edge.

The migration **decisions** (keep, invalidate, replace, delete, create) are the running release's callback, so two replicas which reached the same version through different releases may have made different decisions. They author different migration records, which later synchronization reconciles by ordinary conflict authority (§12). This path dependence of decisions is accepted.

A release that introduces a non-identity format codec must, before any replica takes it, declare the canonical codec for every source version it still supports, as a chain of frozen edges `v0 -> v1 -> ... -> vn` each with its own codec, so that a replica skipping releases rewrites records exactly as one which took each step. Removing an old source version from support is allowed; redefining the codec of an edge already used for supported history is not. A stored version with no declared path to the running version is unsupported and startup fails `JournalVersionCompatibilityError`.

## 10. One-format / total-codec invariant

An active source replica is entirely source-format. The inactive target replica is entirely target-format. Journal records carry no per-record format selector.

For every retained source record R with ID `(A,q)`, the source->target migration defines exactly one deterministic target-format record with the **same ID and historical meaning**.

The normative codec contract and rewrite pipeline are in §9a. In summary, the rewrite:

1. decodes under the source version;
2. applies deterministic `rewriteNodeKey` to every embedded NodeKey;
3. requires `rewriteNodeKey` to be injective over the complete supported source-version NodeKey semantic domain, independent of which keys this replica retains, so two historical semantic nodes cannot collapse onto one target key after independent migrations;
4. applies deterministic `rewriteComputedValue` to every retained ValueEvent payload;
5. preserves Journal IDs, sequence, causal/reference identity, AuthorityTime meaning, NodeIdentifiers, and timestamps;
6. re-canonicalizes target structures, including re-sorting ValidationBasis entries by target canonical NodeKey order; and
7. encodes under the target version.

The codec domain is **all retained source-version history**, including non-selected occurrences and historical records for node families absent from the target schema.

If any retained source record lacks a deterministic valid target representation, migration fails:

```text
JournalVersionCompatibilityError
```

**before cutover**. It must not drop, guess, or classify that history as an ordinary migration-decision failure.

Whole-history work proportional to retained Journal size is accepted. It is streamed: a migration reads the retained history as often as it needs to, one record at a time, instead of collecting it. §22 says what a migration still holds in memory (`$id-9304516876420351`).

## 11. Migration decision semantics

The semantic migration vocabulary is:

```text
keep
invalidate
replace
delete
create
```

### Callback key space

The Journal-aware migration callback is evaluated over a fixed source->target codec. Its addressing/checking rules are:

- `get(nodeIdentifier)` and traversal methods address previous-version materialized nodes by their source `NodeIdentifier` and expose source-representation data;
- every existing-node decision first resolves the source NodeKey `Ks` for that identifier and defines its semantic target key as `Kt = rewriteNodeKey(Ks)`;
- `keep(nodeIdentifier)`, `invalidate(nodeIdentifier)`, and `replace(nodeIdentifier,value)` perform target-schema functor/arity compatibility against **Kt**, not Ks; `delete(nodeIdentifier)` likewise deletes the transported target node Kt rather than a source-spelling node Ks;
- `create(nodeKeyString,...)` accepts a **target-representation** NodeKeyString. Before accepting creation, compare it against `rewriteNodeKey(Ks)` for every materialized source node `Ks` in the previous-version materialized set S. Equality means the target semantic node already exists through transported source state and MUST throw `CreateExistingNodeError`; it is not a new target node. The implementation-facing error guidance points existing-node value changes to `replace(nodeIdentifier,value)`, not to the removed legacy `override` path.

Therefore a representation-only rename `Ks -> Kt` can use `keep(id(Ks))` even when Ks itself is absent from the target schema, provided Kt is target-compatible. Conversely, `create(Kt)` cannot manufacture a second occurrence merely because the source lookup table spells the existing node as Ks.

These rules are Journal 3 target behavior. They do not redefine the currently shipped pre-Journal `MigrationStorage` implementation documented in `migration.md`.

### `keep`

Preserves the selected semantic occurrence and therefore its ValueId and timestamps.

It does **not** assert that the preserved occurrence was validated against newly created/replaced target input occurrences. Source proof/freshness is carried into `Gtarget` only under the occurrence-provenance rule in §11a. A stale kept occurrence does not lose otherwise-valid proof merely because it is stale, but a fresh kept occurrence may become stale when a required target input occurrence changes.

If target schema removes/changes an input edge, §11a determines which source proof edges remain semantically supportable and M2 encodes exactly that target proof; M2 is not allowed to repair a preserved occurrence by substituting a different input ValueId.

Representation-only changes for that occurrence come from the canonical whole-history codec.

### `invalidate`

Preserves cached occurrence/ValueId, marks the node stale, and removes its incoming proof according to the migration framework.

Because this is genuine explicit node invalidation, for source identifier `id(Ks)` let `Kt = rewriteNodeKey(Ks)` and author:

```text
Invalidate(Kt, scope=node, reason="migration")
```

### `replace`

```text
replace(nodeIdentifier, value)
```

is the explicit decision for a genuine semantic value replacement of an already-materialized source node.

Resolve the source node `Ks` from `nodeIdentifier`, then `Kt = rewriteNodeKey(Ks)`, and validate Kt against the target schema. The replacement:

- preserves the existing materialization `NodeIdentifier`;
- preserves the existing `createdAt`;
- uses the supplied target-version `ComputedValue` as the new payload; unlike `rewriteComputedValue`, this value is semantic migration-callback output and need not be a pure per-record function of `(sourceKey,payload)`;
- sets `modifiedAt` to the migration publication/finalization physical time;
- authors a new `ValueEvent(reason="migration")` at Kt and therefore a new ValueId.

The new occurrence then participates in M2/M3 exactly like any other target-present occurrence. Historical certificates for the old ValueId do not certify the replacement. Because the replacement payload is explicit semantic migration-callback output, the new occurrence itself may receive target proof/freshness according to §11a.

A preserved dependent is **not** repaired against this replacement ValueId merely because its target schema still contains the edge. If K is occurrence-preserved and one of its required inputs is replaced/created, §11a removes that edge from K's carried proof and K becomes stale unless K itself is explicitly created/replaced (or a future explicitly specified revalidation operation establishes new proof). M2 MUST NOT certify the old K occurrence against the replacement input occurrence.

`replace` is semantic occurrence replacement, not representation rewrite. Pure representation changes remain codec + `keep`.

### `delete`

For source identifier `id(Ks)`, deletion applies to transported semantic target key `Kt = rewriteNodeKey(Ks)`. If converted history still selects a value at Kt, establish absence using:

```text
DeleteEvent(reason="migration")
```

### `create`

```text
create(nodeKeyString, value, freshness)
freshness = "up-to-date" | "potentially-outdated"
```

creates a genuinely new materialization which did not exist in the transported previous-version materialized set.

Both `create` and `replace` author a new:

```text
ValueEvent(reason="migration")
```

and therefore a new ValueId. `create` allocates a new materialization `NodeIdentifier` and initializes both `createdAt` and `modifiedAt` to the migration publication/finalization physical time. `replace` preserves the existing materialization identity and `createdAt` while assigning the new occurrence's `modifiedAt` as specified above.

Schema/proof/freshness/database-format changes alone do not create a new ValueEvent.

## 11a. Constructing Gtarget from migration decisions

This section is the normative bridge from the Journal-aware callback decisions to the semantic target graph `Gtarget`. M1–M3 encode this graph; they do not decide what the graph means.

Let S be the materialized source-node set represented by `GconvertedBefore`, with every source key already transported into target NodeKey representation for semantic comparisons.

### 11a.1 Decision collection, conflicts, and completeness

For a source materialization, the callback may choose exactly one semantic decision family:

```text
keep | invalidate | replace | delete
```

Repeated `keep`, `invalidate`, or `delete` of the same source node is idempotent. A different decision for the same source node, or a second `replace`, fails `DecisionConflictError`.

`create(K,...)` is target-keyed and does not decide a source node. Two creates for the same target key conflict. A create whose target key equals `rewriteNodeKey(Ks)` for any materialized source Ks fails `CreateExistingNodeError`, even if Ks is explicitly deleted; changing an existing semantic node uses `replace`, not delete-plus-create.

`keep`, `invalidate`, and `replace` require the transported target key to exist with compatible functor/arity in the target schema. A changed direct-input list is not an incompatibility: §11a.2 and §11a.4 decide what such a decision means. A source node incompatible with the target schema may only be deleted. `create` likewise requires a compatible target-schema node. Violations fail `SchemaCompatibilityError`.

After structural delete propagation below, every source materialization must have either an explicit decision or a propagated delete. Any remaining undecided source node fails `UndecidedNodesError`.

These are the existing migration decision/conflict categories reused by Journal 3. The removed `override` decision has no Journal-aware role.

### 11a.2 Target structural presence and delete closure

Before the completeness check, an undecided source materialization is treated as **provisionally present only for structural propagation**; this does not satisfy its decision requirement.

Initial planned target presence is therefore:

- `keep`, `invalidate`, and `replace`: present;
- undecided source materialization: provisionally present;
- explicit `delete`: absent;
- each successful `create`: present.

Then compute the least dependency-closure deletion fixed point using the **target schema** and these planned materializations.

If a planned-present source node K requires a concrete direct target input D which is target-absent:

- if K has no explicit decision, assign propagated `delete(K)`;
- if K is already explicitly deleted, it remains absent;
- if K has explicit `keep`, `invalidate`, or `replace`, fail `DecisionConflictError`.

If an explicitly created K requires a concrete direct target input D which is target-absent, fail `DecisionConflictError`; an explicit create is never silently discarded by propagation.

Repeat until no newly absent materialization forces another dependent absent. This is the structural rule which makes:

```text
A -> B
delete(A)
keep(B)
```

invalid when the target schema still contains `A -> B`. If the target schema removed that edge, deleting A does not structurally force B absent.

Unlike the shipped pre-Journal migration framework, explicit `invalidate(A)` does **not** assign an invalidate decision to B and does not conflict merely because B is explicitly kept. A remains present but stale; B may remain present and becomes recursively stale through replay if A is a stale input. Journal 3 represents propagated freshness separately from semantic migration decisions.

After this fixed point and completeness check, target presence/absence is fully determined and dependency-closed.

### 11a.3 Occurrence identity and timestamps

For every target-present node:

- `keep` and `invalidate` preserve the transported selected occurrence, ValueId, NodeIdentifier, `createdAt`, and `modifiedAt`;
- `replace` establishes a new ValueId, preserves the existing NodeIdentifier and `createdAt`, and sets `modifiedAt` to migration publication/finalization physical time;
- `create` establishes a new ValueId and NodeIdentifier and sets `createdAt == modifiedAt ==` migration publication/finalization physical time.

These are the Journal-aware migration timestamp semantics; format-codec rewriting itself preserves historical timestamp values.

### 11a.4 Target validity and freshness

For an occurrence-preserved K selected by `keep`, target positive proof is derived from the **actual source proof provenance**, not from the desired target input list alone.

For each direct target input edge `D -> K`:

```text
D in TargetValid(K)
```

may hold for preserved K only when:

1. the transported source projection had an effective valid edge `D -> K` for K's preserved source occurrence; and
2. D's target selected occurrence is the **same occurrence** as the transported source selected occurrence which that proof edge named.

Thus an occurrence-preserving input decision may carry the old proof edge forward; `create(D,...)` or `replace(D,...)` changes the input occurrence and cannot be substituted into the proof of a kept K. Target-schema edge removal may project away old proof. Target-schema edge addition does not manufacture proof for the new edge. Unaffected provenance-valid edges may remain partially valid.

For `keep(K)`, K is target-fresh only when its preserved source occurrence has no direct stale state which survives migration, every required target input edge is in `TargetValid(K)`, and every target input is target-fresh. Otherwise K is target-stale.

For `invalidate(K)`:

```text
TargetValid(K) = {}
TargetFresh(K) = false
```

under node-invalidation semantics. Its dependents are not assigned migration decisions by propagation; their freshness is derived from their own decisions/proof plus K's target staleness.

For `replace(K,value)`, the migration decision is a semantic production of the new occurrence at the migration cut. It establishes full positive proof against every selected direct target input occurrence:

```text
TargetValid(K) = all direct target input edges of K
```

and K is target-fresh iff all of those target inputs are target-fresh. If an input is stale, K retains full own proof but is target-stale through that input.

For `create(K,value,"up-to-date")`, the decision is a clean-cache assertion. It establishes full positive proof against every selected direct target input occurrence and is valid only when every direct target input is target-fresh. Otherwise fail `InvalidMigrationDecisionError`.

For `create(K,value,"potentially-outdated")`, the new occurrence is target-stale and asserts no positive incoming validity edge:

```text
TargetValid(K) = {}
TargetFresh(K) = false
```

For zero-input nodes the empty edge set is vacuously complete, but the explicit `"potentially-outdated"` freshness request still makes the occurrence stale; M3 persists that stale state when required by replay semantics.

Compute target freshness in deterministic target dependency-topological order after structural presence and `TargetValid` are fixed.

If a callback/target construction requests validity or freshness beyond these rules, fail `InvalidMigrationDecisionError` before cutover.

M2 and M3 are representation/repair passes for this fully constructed `Gtarget`. They MUST NOT add an edge, occurrence, presence fact, or freshness fact which §11a does not permit.

## 12. Independent genuine replacements

Two replicas may independently perform the same semantic migration and create different ValueIds for a genuinely replaced occurrence.

After later synchronization, ordinary conflict authority selects one. Dependents naming a losing replacement may stale/revalidate/recompute. `$id-1270770443138081` accepts this trade-off rather than requiring a remote canonical migration author.

Occurrence-preserving changes retain already-shared ValueIds.

## 13. Migration observation cut

Semantic repair observes one complete converted source frontier:

```text
Fmigrate = frontier(Jbefore) = frontier(Jconverted)
```

Migration-authored semantic events are causally after that closed frontier plus earlier same-migration records they reference.

## 14. Migration domain

Let:

```text
ConvertedBeforePresent = present keys in GconvertedBefore
TargetPresent          = present keys in Gtarget
MigrationDomain        = ConvertedBeforePresent union TargetPresent
```

Both sets are therefore in the target NodeKey representation.

A key absent from both `GconvertedBefore` and `Gtarget` needs no semantic event solely because historical records exist. Its old history is still retained/re-encoded by the total codec.

## 15. Pass M1 — target values / absence

For each target-present K:

- occurrence-preserving decision -> require K in `ConvertedBeforePresent`, set `targetValueId(K) = valueId_GconvertedBefore(K)`, and author no ValueEvent;
- genuine create/replace -> author `ValueEvent(reason="migration")`, use its ID.

For each K in `ConvertedBeforePresent - TargetPresent`, author one required `DeleteEvent(reason="migration")` unless converted history already selects absence.

A non-identity representation rewrite `Ks -> Kt` therefore does not make `Ks` look deleted and `Kt` look newly created: only `Kt` participates in semantic-repair bookkeeping, and its preserved occurrence keeps the original ValueId.

Call replay after M1 `P1`.

### 15a. Merge nodes

A node with a merge rule has as its value what its rule makes of its merge records and of its head's payload, restated (`incremental-graph-journal-replay.md` §Merge nodes). A database written before the node had merge records holds its value only in whole ValueEvent payloads. Two devices which each wrote a whole value while offline from each other would, once they meet, keep only the one with the greater authority.

So for each target-present K with a merge rule, M1 also brings the node's merge records to its target value. Let `S(K)` be the rule's state of the live merges of converted history, without the head's payload, let `H(K)` be the head K has once M1 is published (the M1 ValueEvent of a create or replace, else converted history's selected ValueEvent) and `R(K)` its payload restated with its stamp, and author, each only when it is a change:

```text
L = merge(K).toward(S(K), Gtarget.payload(K))                   (stamped as a restatement above every record of S(K) and H(K))
O = merge(K).toward(S(K) + R(K) + L, Gtarget.payload(K))        (what replay holds before O: S(K), R(K) and L)

MergeEvent {                                 MergeEvent {
    node: K,                                     node: K,
    change: L,                                   change: O,
    modifiedAt: Gtarget.modifiedAt(K),           modifiedAt: Gtarget.modifiedAt(K),
    reason: "bootstrap"                          reason: "migration"
}                                            }
```

after the node's own M1 ValueEvent, if it has one, with authority seeded from the migration publication instant like every other M1 record. Both are authored above every converted record. `O` is taken against exactly the state replay holds before it, so by `incremental-graph-journal-theorems.md` §Merge rule laws law 2 the node then holds its target value. L and an M1 head do not have their authorities yet when M1 asks the rule, so they are stamped with `mergeStampAbove`, a stamp of their rank above every stamp of the state, which orders against those stamps as the authored records will; by law 4 that gives the rule's answers for the records as authored. Taking `O` against `S(K) + L` alone would let a rule which counts every change, unlike a keyed set's per-key winner, count the head's payload twice, once restated and once in L. The changes are taken against the merge records alone, not the head's payload, so every device that upgrades restates the whole value it holds, and their first synchronization after all have upgraded keeps what every device held. When the live merges already make the target value, M1 authors no MergeEvent.

**The restatement** (`"bootstrap"`) is stamped below every ordinary merge record (`reason` `"operation"`, `"reset"` or `"migration"`) whatever their authorities. On a database written before merge records there is no ordinary record, so the restatement alone reaches the target and `O` is no change. The upgrade authors it at upgrade time, so its authority is greater than that of every change other devices made before this device upgraded. Ranked by authority alone, a device which upgrades after another device has upgraded and then changed the node would restate its old data over those changes and undo them. Ranked below them, it restates only what no ordinary change has decided: its own pre-upgrade data still reaches every device, and every later user change still wins. It names the same reason as a bootstrap's restatement because it is the same thing: data the device held before it had merge records, put into them once.

**The migration's own change** (`"migration"`) is an ordinary change. It is what the restatement could not change because an ordinary record decides it, so the migration to merge records never authors it: its target value is the node's current value, which agrees with every ordinary record. A later migration which rewrites what the node holds, such as an entry-format migration rewriting every entry, does author it, and with the greatest authority it wins there, so the migrated graph equals its Journal; a restatement alone would lose to the very records it rewrites, and the migration would refuse its own target. Once synchronized, it wins over the old data on every device, as an edit would. A device which has not run that migration yet and changes that data before it syncs is outside the supported order: upgrade every device before it syncs with an upgraded one.

For the default graph's keyed sets (`docs/entries.md` §Merging) the restatement names every key the target changes, and the migration's own change only the keys an ordinary record decides, which the restatement names too but cannot win.

What the restatement rank cannot recover is a conflict between two devices' pre-upgrade edits: when both changed one entry before either upgraded, the restatement with the greater authority (the later upgrade) decides that key, as the whole-list rule of the previous release would have. A pre-upgrade delete is not such a conflict: the restatement is taken against no merge record, so for the keyed sets it only puts, and a deleted id one device holds reaches every device whatever the upgrade order; an entry the other device still lists is kept too, so the delete wins over a device that did not delete.

A rewriting migration has its own limit. Its ordinary-rank change carries the authority of the moment each device runs it, not of the changes it replaces. So when device A runs it, then the user edits an entry it rewrote, and device B runs the same migration later without having synchronized, B's rewrite has the greater authority and undoes A's edit once they sync. The whole-list rule of the previous release loses the same edit. A rewriting migration must therefore be run on every device before any device makes further changes to the keys it rewrites, or it must be designed so that its rewrite of a key ranks by the change it replaces; no such migration exists yet.

`Gtarget.payload(K)` is the source value as the rule restates it (`restatedValue`; for the keyed sets, its elements in the rule's order), because that is the value replay gives; the target graph state persists it, with the source's timestamps for a kept node. M1 publishes before M2, so every M2 certificate of a kept reader observes the merge record and the reader stays valid. When the merge node's stored value differs from its restated value, a reader may hold a value computed from the stored one, so the release's migration callback invalidates the direct readers instead of keeping them (`migration.md` §Merge nodes); a reader which then recomputes to the value it had returns `Unchanged`, and its dependents, including AI-computed ones, are revalidated rather than recomputed.

**A target node without a merge rule.** A release may drop a merge node's rule, or its whole family. A removed family is not target-present; its merge records are carried like the rest of its history and replay reads only their coverage and time (`incremental-graph-journal-replay.md` §Merge nodes). A target-present node without a merge rule replays as its head's payload. So when the migration keeps the occurrence (`keep` or `invalidate`) of a node which has merge records in converted history and no merge rule in the target schema, it is refused before cutover (`JournalPublicationError`) unless the node's selected head is a ValueEvent whose payload is, as JSON text, the value `Gtarget.payload(K)` the cutover keeps. Authority does not decide this: under the source rule every merge record above the node's last delete counts, whatever the head's authority, and a reset that only fixes a node's occurrence identity authors a head above every merge record which holds the rule's value of no change while the merges still make the value. Such a migration replaces the node's value, whose M1 ValueEvent then is the head and holds the target payload, or deletes it.

A replica restored from a pre-merge snapshot replays its merge nodes from the head's payload, so their values survive the restore, as the rule restates them, and the migration that follows authors the same MergeEvent.

## 16. Pass M2 — exact target proof

For each target-present K define:

```text
eligibleEffectiveProofUnion_P1(K) =
    eligibleEffectiveProofUnion(K) evaluated at replay cut P1

TargetValid(K) =
    semantic incoming validity edges in Gtarget
```

### 16.1 Explicit node invalidation

If migration explicitly chose `invalidate(K)`, author:

```text
InvalidateEvent {
    node: K,
    scope: { kind: "node" },
    reason: "migration"
}
```

This is semantic node invalidation, not a certificate-selection trick.

### 16.2 Maintenance-only proof weakening

Otherwise, for every incoming edge that any eligible retained certificate for the preserved occurrence can currently prove but the migration target must not expose:

```text
D in eligibleEffectiveProofUnion_P1(K) - TargetValid(K)
```

author:

```text
InvalidateEvent {
    node: K,
    scope: { kind: "proof", value: targetValueId(K), input: D },
    reason: "migration"
}
```

A `proof(V,D)` barrier retires only `D -> K` for exact occurrence V until causally re-proved. It does not invalidate unrelated certificate entries or another ValueId.

Concurrent barriers compose by removing the union of their named edges. Therefore independent migrations weakening the same preserved occurrence do not destroy unrelated proof.

Compute the barrier set from the fixed P1 cut before authoring M2 barriers. Since `eligibleEffectiveProofUnion_P1(K)` is the union of effective proof edges over **all** P1-eligible certificates for the preserved ValueId, every already-retained certificate is prevented from exposing a non-target edge after certificate selection changes. Proof barriers do not make an ineligible certificate eligible. A later migration-authored target certificate is causally after the barriers and may re-prove only target edges. Thus one barrier pass over `eligibleEffectiveProofUnion_P1(K) - TargetValid(K)` is complete.

This union is negative-maintenance analysis only; migration still never combines positive proof from different certificates.

A stale `keep` does not enter this path merely because it is stale. M2 authors barriers only for edges absent from `Gtarget` that some eligible retained certificate could otherwise expose.

If migration only adds validity, no barrier is required solely for the addition.

### 16.3 Target validation

`TargetValid(K)` here is the provenance-constrained target set constructed under §11a. M2 may encode that set but MUST NOT enlarge it. In particular, for a kept K, M2 cannot substitute a created/replaced input's new ValueId for the source input occurrence K was actually proven against.

After required invalidation/barriers, if replay does not already provide exact target validity/freshness coverage, author one:

```text
ValidateEvent {
    node: K,
    value: targetValueId(K),
    reason: "migration",
    basis: [
        { input: D, value: targetValueId(D) | "unknown" },
        ...
    ]
}
```

Use `targetValueId(D)` exactly for `D in TargetValid(K)`, otherwise `"unknown"`.

One entry exists for every current direct input in canonical NodeKey order.

Call replay after M2 `P2`.

## 17. Pass M3 — persistent target freshness

Use `selfProofReady(K)` as defined in `incremental-graph-journal-replay.md` §Persistent propagated staleness, evaluated at this pass's replay cut.

For target-fresh K, final replay must be fresh; causally later validation covers observed invalidations as needed.

For target-stale K:

- if an uncovered `value(targetValueId(K))` invalidation already applies, do not duplicate it;
- otherwise, if `selfProofReady(K)` is true, author:

```text
InvalidateEvent {
    node: K,
    scope: { kind: "value", value: targetValueId(K) },
    reason: "migration"
}
```

This applies even when replay is already stale solely through an input. Recursive staleness alone is not a persistent stored stale flag; without the marker a later upstream `Unchanged` could incorrectly freshen K.

If `selfProofReady(K)` is false, K already has a persistent own proof/invalidation reason for staleness and an additional value marker is unnecessary solely to duplicate that reason.

## 18. Writer state

Migration preserves writer identity, writer sequences, authority coordinates, and foreign histories.

It never renumbers old Journal records.

If migration changes the local NodeIdentifier allocation watermark, record the resulting watermark with `WriterStateRecord`.

## 19. Migration postcondition

Before cutover require:

```text
target global/version == targetVersion
all retained Journal records use targetVersion canonical format
all old JournalRecordIds retain their historical identity
project(Jafter, targetSchema) == Gtarget
```

Equivalence includes persistent stale behavior: an upstream later `Unchanged` cannot erase a migration-propagated stored stale flag.

The inactive target becomes active atomically. Failure before cutover leaves the old source-version pair selected.

## 20. Synchronization across migration

Ordinary synchronization only occurs between exactly compatible current version/schema interpretations.

Replicas at different versions independently migrate first.

Shared pre-migration records rewritten through the same total codec compare identically after migration, including records for target-removed node families. A removed merge node's merge records are among them: they are carried and synchronized as they are, and replay of a release without the node's rule reads only their coverage and time. A merge node is renamed through the codec (`rewriteNodeKey`, keeping it under the rewritten key), so its merge records, rewritten alike on every device, keep their order; renaming it by `delete` and `create` gives the new node only each device's M1 restatements of its whole value, which lose the order of its changes per entry, so the device that migrates later decides every conflicting entry.

Migration-authored semantic records then synchronize normally. No peer must participate in the migration or later return for migration correctness. In particular the restatements two devices author when they upgrade to merge records (§15a) are two merges of one node, both stamped as restatements, and the rule makes the value of both; an ordinary merge either device made after upgrading outranks both.

## 21. Historical certificates after schema change

Old ValidateEvents remain intelligible because their input NodeKeys are self-describing.

Current replay uses such a certificate only when:

- it targets the selected current ValueId;
- its explicit input-key set equals the current input set; and
- ordinary invalidation/effective-proof selection accepts it.

Proof weakening uses `proof(V,D)` barriers for every non-target edge in the eligible-certificate effective-proof union. True explicit invalidation keeps node scope.

## 22. Atomic publication

Migration is exclusive maintenance:

1. source remains active;
2. inactive target is built;
3. all retained history is rewritten into target format;
4. semantic repair records are appended;
5. target replay/projection/invariants are verified; and
6. one atomic cutover selects target.

Failure leaves the previous active pair selected.

**Building the target is not atomic, and only the cutover is.** Step 3 clears the inactive target's Journal and then writes the rewritten history in bounded batches, so a migration which stops in between leaves the target with part of the history. A Journal release never opens that state: the replica pointer still names the source, which a migration only reads, and the first write into the target already ends its standing as a faithful mirror of an earlier cut (`incremental-graph-journal-sync.md` §Staged publication). Running the migration again clears the target's Journal first, so nothing of the stopped attempt survives into the replica the cutover selects: neither a record, nor an occurrence-index entry, nor a longer stream of a writer.

A pre-Journal release can open it. After an upgrade which stopped in its migration, that release still runs on the database, and its synchronization selects the other replica without touching the Journal there. The next upgrade recognizes the leftover by its records (`database-lifecycle.md` §8.1). Therefore the copy writes the records before every other Journal key, and a clear removes them after every other key and last record first: whenever a migration stops, the target's Journal is empty or holds the first records of the history it was given, and never keys without records. One such leftover is not recognized: a single writer-state record, which remains only when a clear of an earlier attempt's copy stops at exactly that record. The next upgrade then refuses to start and changes nothing.

**Memory.** Steps 3 to 5 hold no more of the retained history than one write batch of the copy (at most `RAW_BATCH_CHUNK_SIZE` entries, written earlier when their texts reach `RAW_BATCH_TEXT_LENGTH`), the record at hand, and what step 5's well-formedness check keeps: the running causal maxima of each writer and a bounded number of recently named occurrences without their payloads. An occurrence a certificate names which is no longer among them is read again by its coordinate. What a migration does hold in memory is the target graph (its values, identifier map, validity edges and freshness), the node keys the codec has met, and the retained replay state it rebuilds for the target (`incremental-graph-journal-storage.md` §Change-bounded proof summary), which keeps every certificate and the live merge records of each merge node and so still grows with history.

## 23. Required tests

Required regressions for bootstrap and Journal-aware migration are owned by `incremental-graph-journal-testing.md`.

## Non-goals

This specification does not define Git branch mechanics, hosted synchronization backend, SQL/HTTP APIs, deployment orchestration, or another transport protocol.
