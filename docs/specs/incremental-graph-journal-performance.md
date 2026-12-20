# IncrementalGraph Journal 3 Cost Model

## Purpose

This document states the asymptotic cost of each ordinary Journal 3 operation in one place: which bounds are already required by Intent Records, which are design targets for issue [#1607](https://github.com/ottojung/volodyslav/issues/1607), and which concrete mechanisms establish them. It does not change Journal semantics.

The bounds are stated in counts of storage operations (keys read, keys written, records decoded, files transferred), not wall-clock time, so that tests can pin them deterministically.

## Quantities

```text
H  retained authoritative Journal records
N  materialized graph nodes (current-state size G in $id-7429043816351276)
W  writers named by the committed frontier
B  records one ordinary local publication authors, plus its projection delta
C  records one synchronization/reset newly admits or authors
A  nodes whose projected state one synchronization/reset actually changes
P  payload bytes that genuinely have to move
d  direct inputs of one node
```

## Required bounds

These follow from current Intent Records and are normative.

| Operation | Bound | Owner |
| --- | --- | --- |
| Routine open of an already-current database | O(1 + N), independent of H | `$id-7429043816351276`, `incremental-graph-journal-storage.md` §Startup validation |
| Historical validation of one ordinary local publication | O(B), O(1) in H | `$id-6845129073418625` |
| Historical validation of one synchronization/reset | O(C), never rescanning unrelated retained history | `$id-6845129073418625` |
| Streaming of transferred and replayed records | bounded buffers, no complete history/suffix/changed-node set in RAM | `$id-4924739474925738` |

## Design targets

These are the change-sensitive targets issue #1607 owns. `$id-3572255392439745` still defers them as requirements, so an implementation may exceed them today; they are recorded here so that work toward #1607 has one definition to aim at. They become normative only when an Intent Record says so.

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

This is exact rather than an approximation: a retained event belongs to a supported committed state, and a supported state changes only through controlled transitions that established its invariants (`database-lifecycle.md`, `$id-6158827469032147`). Local emission closes over the committed frontier and every imported record passed this same check when it was admitted, so a retained event's context is already transitively closed and its authority already extends everything it observed. A state restored from a checkpoint relies on the checkpoint having been such a supported state. Descending further would re-prove retained history, which `$id-6845129073418625` forbids. The cost is one positioned read per distinct claimed coordinate, independent of how much retained history lies causally below it.

### A synchronization that is not state-advancing publishes nothing

When a synchronization imports no record and authors no normalization record, `Jfinal` is the receiver's own committed Journal and its committed projection is already `project(Jfinal)`. The receiver keeps its active replica; it does not stage its retained history or projection into the other replica. This realizes §Pairwise result law item 6 without whole-replica work.

### Already-incorporated peers are recognized from committed metadata

A peer snapshot is already incorporated when it has the receiver's exact version and graph scheme and the receiver's committed frontier covers the peer's committed frontier coordinate by coordinate. For compatible supported states, shared writer prefixes are identical (`incremental-graph-journal-theorems.md` Laws 8 and 8a), so such a peer holds no foreign suffix to import, and the receiver is already normalized for everything it retains.

The decision reads constant-size committed metadata from both sides and compares two frontiers, O(W). A transport may use it to skip transferring the peer's snapshot. It is conservative: missing, malformed or incompatible metadata answers "not incorporated" and the ordinary synchronization runs and reports any real error. A peer which has seen more of the receiver's own writer than the receiver retains is never covered, so `JournalWriterBehindError` is still raised by the ordinary path. The receiver's own committed metadata is reconciled with the last retained record of each writer before it is trusted, one positioned read per writer, so a receiver that lost part of its own history still synchronizes and reports it.

The Git transport reads that metadata with `git show` from the peer's branch, without checking the branch out. The transport's file paths remain transport-owned and never enter persisted IncrementalGraph state (`$id-4373538486707762`).

### The canonical bootstrap gate stops at the first Journal key

Routine open asks the canonical bootstrap gate whether pre-Journal bootstrap is still pending. A database which already retains Journal keys is past bootstrap, which one bounded key read decides, so the gate does not read the pre-Journal source state (every materialized value, timestamp, freshness flag and edge).

### A peer's snapshot is read key by key from its Git commit

A Journal receiver does not check a peer's branch out or scan its tree. It pins the branch to one commit and reads the peer's metadata, its committed writer state and then only the records of the foreign suffixes it is missing, as synchronization pulls them, with `git cat-file --batch`. The peer's committed frontier defines its Journal, so a record beyond it is never read, and nothing of the peer's projection is read. A read of many keys of one rendered directory lists that directory once and reads each value by object id, so a first synchronization which imports a whole history does not pay a directory scan per record.

### A synchronization publishes into the receiver's own replica

The receiver keeps its active replica, and nothing of the synchronization reaches it before one cutover batch. That batch writes the imported foreign records, the receiver-authored records, the graph rows, occurrence entries, validity rows and retained-state shards of exactly the nodes in the union of the affected closures the synchronization's projection cuts resolved, the identifier map and the committed writer state. A node outside that union keeps its selected occurrence, freshness and certificate, so its rows are already `project(Jfinal)`'s rows. A synchronization which fails at any point leaves the active replica, and every checkpoint rendered from it, exactly as it was (`incremental-graph-journal-sync.md` §Atomic publication).

Because the batch carries the import, this publication takes an import of at most 4,096 foreign records, which the receiver computes from the two committed frontiers before synchronizing. A larger import, such as a first synchronization with a peer's whole history, is merged through the ordinary path, which streams into the inactive replica and moves the replica pointer.

### The process keeps the retained replay state between publications

Both an ordinary publication and a synchronization maintain the retained replay state incrementally. The process keeps the state in memory under the database fingerprint, the replica and the committed writer state it was published with, and hands it out only to a caller whose freshly read committed writer state is the same. Taking the copy removes it, and it is put back only after a publication's batch has succeeded, so a copy never runs ahead of the disk. The shards are therefore read once per process rather than once per synchronization.

### A checkpoint renders only the keys written since the last checkpoint

Every write of a replica key also records the key in the `_render_dirty` root sublevel, in the same batch, through a LevelDB prewrite hook, so no write path can miss it. When the checkpoint work tree is at the commit the last checkpoint produced, the checkpoint renders only the recorded keys; otherwise it reconciles the whole replica as before. A range clear does not pass through the hook, so every clear which may reach a replica key, and every move of the replica pointer, first drops the render base, and the next checkpoint reconciles in full. Neither the change log nor the render base is part of any replica or of the rendered snapshot.

## Known gaps

The following ordinary paths still exceed the design targets. Each is a candidate for #1607 work:

- the first publication or synchronization after a process start, replica switch or failed publication loads every node's retained proof-summary shard;
- each node's retained proof-summary shard keeps every certificate ever admitted for it and is rewritten whole on each change;
- a synchronization's projection cut sorts every head and derives freshness over every node, in memory, and its publication rebuilds the identifier map from the whole projection;
- the identifier map is one key, rewritten (and re-rendered as one file) whenever a node is created or a synchronization changes the node set;
- each semantic record stores a full W-wide context;
- the rendered snapshot keeps one flat directory per sublevel, so Git's own work per commit, per changed path lookup and per pushed tree grows with the number of keys in a directory, at Git's native speed; and
- a reset, a bootstrap, an absent-state restoration, a pre-Journal receiver and an import of more than 4,096 records still check a peer out and scan its whole tree.

## Tests

Bounds are pinned by counting storage operations at two history or graph sizes and requiring the counts to match where the bound is independent of that size. The tests for the mechanisms above are:

- `backend/tests/journal_sync_retained_state.test.js` — retained closure reads do not grow with the claimed writer's retained past;
- `backend/tests/journal_sync_incorporated_host.test.js` — an incorporated host is not checked out again, a non-advancing synchronization issues no cutover, the incorporation predicate's conservative cases, and the transport falls back to the ordinary synchronization for a receiver that lost part of its own history, for a host branch whose committed writer state cannot be read, and for a host that advanced after being incorporated;
- `backend/tests/journal_routine_open_history_independence.test.js` — the bootstrap gate reads no materialized row of a database which already retains a Journal;
- `backend/tests/journal_sync_in_place_held.test.js` — a synchronization reads the same number of peer keys, rewrites the same number of nodes and issues a cutover of the same size at 8 and at 64 source nodes; its result equals the full lowering of the receiver's Journal row for row, also when shared nodes change on both sides; a fault at the cutover leaves the previous cut with nothing beyond it, and the next checkpoint is one installation recovery accepts; and an import over the bound is merged through the ordinary path;
- `backend/tests/database_render_incremental.test.js` — a checkpoint examines exactly the changed keys at 10 and at 200 keys, leaves the tree a full render would, falls back to a full render when it cannot vouch for the work tree, and is exact after range clears and replica switches;
- `backend/tests/database_held_git_snapshot.test.js` — key-by-key and listed reads of a peer's commit answer exactly what its files hold.

`scripts/bench-journal-sync` times two hosts synchronizing a six-node change through a real Git remote at several graph sizes (`backend/tests/journal_sync_benchmark.test.js`, skipped in the ordinary suite).
