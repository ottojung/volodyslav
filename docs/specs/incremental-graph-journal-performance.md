# IncrementalGraph Journal 3 Cost Model

## Purpose

This document states the asymptotic cost of each ordinary Journal 3 operation in one place: which bounds are already required by Intent Records, which are design targets for issue [#1607](https://github.com/ottojung/volodyslav/issues/1607), and which concrete mechanisms establish them. It does not change Journal semantics.

The bounds are stated in counts of storage operations (keys read, keys written, records decoded, files transferred), not wall-clock time, so that tests can pin them deterministically.

## Quantities

```text
H  retained authoritative Journal records
N  materialized graph nodes
G  current materialized graph state plus current-state metadata bounded by it ($id-7429043816351276)
W  writers named by the committed frontier
B  records one ordinary local publication authors, plus its projection delta
C  history/state one synchronization/reset newly admits or semantically affects: imported records,
   receiver-authored normalization/reset records, and affected projection/index work ($id-6845129073418625)
A  nodes whose projected state one synchronization/reset actually changes
P  payload bytes that genuinely have to move
d  direct inputs of one node
```

## Required bounds

These follow from current Intent Records and are normative.

| Operation | Bound | Owner |
| --- | --- | --- |
| Journal-specific routine open of an already-current database | O(1 + G), independent of H | `$id-7429043816351276`, `incremental-graph-journal-storage.md` §Startup validation |
| Historical validation of one ordinary local publication | O(B), O(1) in H | `$id-6845129073418625` |
| Historical validation of one synchronization/reset | O(C), never rescanning unrelated retained history | `$id-6845129073418625` |
| Streaming of transferred and replayed records | bounded buffers, no complete history/suffix/changed-node set in RAM | `$id-4924739474925738` |

## Design targets

These are change-sensitive targets. The synchronization rows are proposed targets for the non-validation synchronization contract that `$id-3572255392439745` defers to issue #1607; #1607 decides what that contract holds. No Intent Record owns or defers the local-publication row; it is recorded as a target only. An implementation may exceed any of them today; they are recorded here so that work toward #1607 has one definition to aim at. They become normative only when an Intent Record says so.

| Operation | Target |
| --- | --- |
| One ordinary local publication, all work | O(B·d) storage operations, O(1) in H and N |
| Deciding that a peer has nothing new | O(W) committed-metadata reads, with no transfer of the peer's records or projection |
| One state-advancing synchronization, all work | O(W + C·W + A·log N + P) |
| One synchronization that is not state-advancing | O(W) and no publication |

A synchronization is **state-advancing** exactly as `incremental-graph-journal-sync.md` §Host-count bounded settling schedule defines it.

## Mechanisms

### Retained causal-closure evidence is one level deep

Validating a newly admitted record's context against the retained prefix resolves each claimed retained coordinate to the nearest retained semantic event at or below it and compares that event's context and authority with the admitted record. It does not descend into the retained event's own past.

This is exact rather than an approximation: a retained event belongs to a supported committed state, and a supported state changes only through controlled transitions that established its invariants (`database-lifecycle.md`, `$id-6158827469032147`). Local emission closes over the committed frontier and every imported record passed this same check when it was admitted, so a retained event's context is already transitively closed and its authority already extends everything it observed. Bootstrap and Journal-aware migration validate their own source against the same contract, so they keep it too. Absent restoration (`database-lifecycle.md` §4.2) retains the history of a held snapshot of a supported state and, like routine open, trusts it rather than re-proving it (`incremental-graph-journal-storage.md` §Startup validation); the synchronization precondition of transitively closed contexts (`incremental-graph-journal-sync.md` §Preconditions) states the invariant this relies on. Descending further would re-prove retained history, which `$id-6845129073418625` forbids. The cost is one positioned read per distinct claimed coordinate, plus one for each writer-state record between it and the nearest semantic event of that writer, independent of how much retained history lies causally below it.

### A synchronization that is not state-advancing publishes nothing

When a synchronization imports no record and authors no normalization record, `Jfinal` is the receiver's own committed Journal and its committed projection is already `project(Jfinal)`. The receiver keeps its active replica; it does not stage its retained history or projection into the other replica. This realizes §Pairwise result law item 6 without whole-replica work.

### Already-incorporated peers are recognized from committed metadata

A peer snapshot is already incorporated when it has the receiver's exact version and graph scheme and the receiver's committed frontier covers the peer's committed frontier coordinate by coordinate. For compatible supported states, shared writer prefixes are identical (`incremental-graph-journal-theorems.md` Laws 8 and 8a), so such a peer holds no foreign suffix to import, and the receiver is already normalized for everything it retains.

The decision reads each side's committed metadata, which is W entries wide, and compares two frontiers: O(W) reads. Neither side's metadata is trusted alone. The source's frontier must name at least one record, the source snapshot must hold the last record of every writer its frontier names and no record of its own writer at the sequence after its committed head, and the receiver's retained-state summary metadata must parse and admit exactly the length the receiver retains of every writer. That is one positioned read per writer plus two. A transport may use it to skip transferring the peer's snapshot. It is conservative: missing, malformed or incompatible metadata answers "not incorporated" and the ordinary synchronization runs and reports the real error. It reads nothing else of either side, so damage elsewhere in a covered peer's tree, including own-writer records further past its head with none at the next sequence, or in the receiver's node shards, is reported only once the peer advances or a publication loads the shards. A peer which has seen more of the receiver's own writer than the receiver retains is never covered, so `JournalWriterBehindError` is still raised by the ordinary path. The receiver's own committed metadata is reconciled with the last retained record of each writer before it is trusted, one positioned read per writer, so a receiver that lost part of its own history still synchronizes and reports it.

The Git transport reads that metadata with `git show` from the peer's branch, without checking the branch out. The transport's file paths remain transport-owned and never enter persisted IncrementalGraph state (`$id-4373538486707762`).

### The canonical bootstrap gate stops at the first Journal key

Routine open asks the canonical bootstrap gate whether pre-Journal bootstrap is still pending. A database which already retains Journal keys is past bootstrap, which one bounded key read decides, so the gate does not read the pre-Journal source state (every materialized value, timestamp, freshness flag and edge).

## Known gaps

The following ordinary paths still exceed the design targets. Each is a candidate for #1607 work:

- every synchronization that is not skipped, and the first local publication after a process start, replica switch or failed publication, loads every node's retained proof-summary shard and checks it against the summary's digest. The shards grow with retained history, so for synchronization this is a gap against the required O(C) bound of `$id-6845129073418625`, not only against the targets above;
- each node's retained proof-summary shard keeps every certificate ever admitted for it and is rewritten whole on each change;
- local projection re-resolves the transitive dependents of touched nodes rather than their direct dependents;
- the identifier map is one key rewritten whenever a node is created;
- each semantic record stores a full W-wide context;
- a state-advancing synchronization normalizes by visiting every node and publishes by rebuilding the inactive replica from the receiver's whole history and projection; and
- the rendered snapshot keeps one flat directory per sublevel, so Git's own work per commit, per path lookup (including the incorporated-host decision's lookups) and per pushed tree grows with the number of keys in a directory, at Git's native speed;
- the Git transport renders every database key to a file on each synchronization and checks out and scans the whole tree of each peer that is not already incorporated.

## Tests

Bounds are pinned by counting storage operations at two history or graph sizes and requiring the counts to match where the bound is independent of that size. The tests for the mechanisms above are:

- `backend/tests/journal_sync_retained_state.test.js` — retained closure reads do not grow with the claimed writer's retained past, and a record whose authority does not extend the retained event it observes is refused, also when the claimed coordinate is a writer-state record;
- `backend/tests/journal_sync_incorporated_host.test.js` — an incorporated host is not checked out again, a non-advancing synchronization issues no cutover, the incorporation predicate's conservative cases, the receiver's own summary and the source's frontier-head records are required and an empty source frontier is not vouched for, and the transport falls back to the ordinary synchronization for a receiver that lost part of its own history (also when its summary agrees with what remains) or whose summary is malformed, stale, names another local writer, admits another length or admits an extra writer, for a host branch whose committed writer state cannot be read, which lacks a record its committed state names or which holds an own-writer record at the sequence after its head, for a Git failure while looking for that record, for a check that throws, and for a host that advanced after being incorporated; a source ahead on a writer its frontier names after the first is not covered, and every writer's head is looked for; the skip's Git calls do not grow with the host's history; and the shipped `Interface.synchronizeDatabase` skips an incorporated host;
- `backend/tests/journal_routine_open_history_independence.test.js` — the bootstrap gate reads no materialized row of a database which already retains a Journal.
