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

### A peer's snapshot is read key by key from its Git commit

A Journal receiver does not check a peer's branch out or scan its tree. It pins the branch to one commit and reads the peer's metadata, its committed writer state and then only the records of the foreign suffixes it is missing, as synchronization pulls them, with `git cat-file --batch`. The peer's committed frontier defines its Journal, so a record beyond it is never read, and nothing of the peer's projection is read. Each key is named by its path in the pinned commit, so this process holds nothing of a rendered directory (`$id-4924739474925738`); Git resolves each path by scanning its directory, which is one of the Git costs listed under Known gaps. Before importing from the commit, the receiver checks, in one read of W + 1 keys, that the peer's commit holds the last record of every writer its committed frontier names and no record of its own writer at the sequence after its committed head, the Journal-metadata part of the reconciliation the ordinary path runs on a scanned source; a commit that fails either is merged through the ordinary path, which reports why.

### A synchronization stages only its change into the inactive replica

A synchronization publishes from inactive staging (`incremental-graph-synchronization.md` REQ-SYNC-02, `incremental-graph-journal-locking.md` §Synchronization, `incremental-graph-journal-sync.md` §Atomic publication): it writes into the inactive replica and then moves the replica pointer, so nothing of it is observed before the pointer moves. The ordinary publication rebuilds the whole inactive replica from the receiver's retained history and projection first. A held synchronization does not, because the inactive replica already holds almost all of it.

The inactive replica is the one the pointer last left, and it still holds what it held while it was active, so it is the projection of an older Journal, and that Journal is a prefix of the active replica's: the active replica's Journal only grew since, by local publications and by the synchronization that moved the pointer. Every move of the pointer records, in the same batch as the pointer, which replica it leaves and a digest of that replica's Journal state, in the `mirror` key of the root `_meta` sublevel. Every later write of that replica deletes the key in the same batch, through a LevelDB prewrite hook, and every range clear which may reach that replica deletes it first. When the database opens, a recorded digest that no longer matches the replica's Journal state, as a write of an older build that does not keep the key leaves it, deletes the key.

Before staging, the receiver brings the inactive replica up to the active one from the Journal alone. It checks that the key names the inactive replica with its current Journal state, that the two replicas have the same version, graph scheme and fingerprint, and that the inactive replica's retained coordinate of every writer is no greater than the active one's and names the same record there: one positioned read per writer on each side. It then reads only the records between the two committed frontiers, from the first coordinate the inactive replica lacks. Both replicas are projections of their Journals (`$id-6180473925618407`), so they differ only where those records reach: the records themselves; the rows, occurrence entries and retained-state shards of the nodes the records name and of every node downstream of one in the schema DAG; the validity rows of those nodes' inputs; and the identifier map, the allocator index, the Journal state and the retained-state metadata. Those keys are copied from the active replica byte for byte. Copying a key the two replicas already agree on writes the same bytes, so the closure may be a superset; the tests check that after the copy the two replicas agree on every key. When any check fails, for example after a migration, a reset that does not extend the inactive replica's Journal, or a staging that stopped partway, the inactive replica is made a whole copy of the active one instead, which costs the replica's size once. An ordinary synchronization moves the pointer like a staged one, so the replica it leaves is vouched for too.

The synchronization then writes, into the inactive replica, the imported foreign records, the receiver-authored records, the graph rows, occurrence entries, validity rows and retained-state shards of exactly the nodes in the union of the affected closures the synchronization's projection cuts resolved, the identifier map and the committed writer state, in batches of 4,096 operations, and moves the pointer. A node outside that union keeps its selected occurrence, freshness and certificate, so its rows are already `project(Jfinal)`'s rows. A synchronization which fails at any point before the pointer moves leaves the active replica, and every checkpoint rendered from it, exactly as it was.

Each change is therefore written twice: once when it is staged, and once when the next synchronization copies it into the replica the pointer left. This is the cost of keeping two whole replicas: the replica the pointer leaves lacks the change, and it must hold it before anything is staged into it, so every change reaches each replica once. Writing a change only once would need replicas that share unchanged data, a different stored format. Every local publication between two synchronizations is copied once too. Both copies are proportional to the change, and staging has no size limit of its own. Reading the import from the peer's commit has one: Git finds each key by scanning its directory in the commit, and synchronization reads an imported record more than once, so the snapshot's value cache must hold the whole import for each record to cost one lookup. An import of more than 4,096 foreign records, which the two committed frontiers decide before any record is read, such as a first synchronization with a peer's whole history, is therefore merged from a worktree checkout through the ordinary path, which reads the peer's tree once.

### The process keeps the retained replay state between publications

Both an ordinary publication and a synchronization maintain the retained replay state incrementally. The process keeps the state in memory under the database fingerprint, the replica, the stored version and graph scheme, the committed writer state it was published with, and the shard integrity (node count and node digest) the summary persists, and hands it out only to a caller which has just read all of them from disk and finds them the same. The integrity tells a replica rebuilt to the same committed writer state, or a database restored from a copy, apart from the one the copy describes. Taking the copy removes it, and it is put back only after a publication's batch has succeeded, so a copy never runs ahead of the disk. The shards are therefore read once per process rather than once per synchronization.

The copy is kept by the process rather than by one open database, because the production synchronization closes the interface's database and opens its own. It is a cache of persisted state, keyed by everything that state depends on: a dropped entry costs one read of the shards and never changes a result. It follows the replica pointer: a staged synchronization keeps it under the replica it moved the pointer to. `incremental-graph-volatile-consistency.md` §Derived volatile state names it as the one replica-derived state kept outside `_computed`.

### A checkpoint renders only the keys the Journal records since the last checkpoint reach

The rendered tree is the projection of the Journal as it stood when it was rendered, and the active replica is the projection of the Journal now, so the two differ only where the records between them reach, by the same argument as the synchronization's catch-up above. A checkpoint therefore keeps no list of changed keys. Each recorded render draws a random token. The database's `_render_state` sublevel holds the token, the replica rendered and the rendered text of that replica's committed writer state; the checkpoint repository's Git directory holds the token and the commit the render produced. The database therefore stores no commit id (`$id-4373538486707762`). When the two tokens agree, the work tree is at the recorded commit and the replica is the one rendered, the checkpoint reads the earlier side from the tree itself: the rendered version, graph scheme and fingerprint, and the rendered record at each writer's rendered frontier, must be the active replica's. It then reads the records between the rendered committed writer state and the current one, takes the nodes they name and their downstream closure over the nodes the retained state names, and renders exactly the keys the catch-up would copy: those nodes' rows, occurrence entries and shards, their inputs' validity rows, the records, and the identifier map, the allocator index, the Journal state and the retained-state metadata. The last four are rendered at every checkpoint, because a transaction which only allocates identifiers rewrites the identifier map and the allocator index without a record. Otherwise it reconciles the whole replica.

The retained state a checkpoint enumerates is the process's copy (`### The process keeps the retained replay state between publications`), read without being taken. A checkpoint which finds no copy, as the first one after a process start, reads the state from its shards once, and only when some new record names a node, and leaves it for the next publication, which would otherwise read it then.

A write that changed a replica without a Journal record would not be rendered, so each such write is one the render base's lifetime or the tree's own check catches: a range clear does not pass through any hook, so every clear which may reach the rendered replica first drops the base; a move of the replica pointer drops it too, except the move a staged synchronization makes, whose replica is the projection of a Journal that extends the rendered one, and which keeps the base naming the new replica; and the version, graph scheme and fingerprint, which migrations and opening write directly, are compared with the tree's. A Journal that another build extended needs no hook to be rendered from, because it is the Journal the checkpoint reads. A checkpoint which finds the Journal state changed between its render and its commit records no base. The render base is not part of any replica or of the rendered snapshot.

## Known gaps

The following ordinary paths still exceed the design targets. Each is a candidate for #1607 work:

- an import of more than 4,096 foreign records is merged through the ordinary path, at its whole-replica cost, because reading it key by key from the peer's commit would scan the record directory once per key;
- the first held synchronization or local publication after a process start, replica switch, replica rebuild or failed publication, and every synchronization through the ordinary path, loads every node's retained proof-summary shard and checks it against the summary's digest. The shards grow with retained history, so for synchronization this is a gap against the required O(C) bound of `$id-6845129073418625`, not only against the targets above;
- the first held synchronization after a migration (whose replicas differ in version), a bootstrap, a reset that does not extend the inactive replica's Journal, a staging that stopped partway, or a pointer move made by a build that does not record it makes the inactive replica a whole copy of the active one, and the checkpoint after it renders every key that copy wrote;
- bringing the inactive replica up, and a checkpoint, take the downstream closure over a map of every node's dependents built in memory, and read the earlier copy's identifier map whole, the checkpoint from its rendered file; the first checkpoint after a process start also reads every node's retained shard when no publication has read it yet;
- the changed-node set of one synchronization is held in memory until it is staged, like the projection it is drawn from;
- the counts of copied and staged keys are constant, but one of those keys, the identifier map, grows with the graph: a held synchronization parses the inactive replica's copy and writes the whole map twice, once when bringing the inactive replica up and once when staging;
- local projection re-resolves the transitive dependents of touched nodes rather than their direct dependents;
- in the production graph one new event changes and imports about one node and one record per existing event, because every event's context depends on the whole event list, so a synchronization's change grows with the number of events until that fan-out is removed;
- opening a database reads about five keys per node;
- each node's retained proof-summary shard keeps every certificate ever admitted for it and is rewritten whole on each change;
- a synchronization's projection cut sorts every head and derives freshness over every node, in memory, and its publication rebuilds the identifier map from the whole projection;
- the identifier map is one key, rewritten (and re-rendered as one file) whenever a node is created or a synchronization changes the node set;
- each semantic record stores a full W-wide context;
- the rendered snapshot keeps one flat directory per sublevel, so Git's own work per commit, per path lookup (including the incorporated-host decision's lookups) and per pushed tree grows with the number of keys in a directory, at Git's native speed;
- a synchronization through the ordinary path normalizes by visiting every node and publishes by rebuilding the inactive replica from the receiver's whole history and projection, and its replica switch makes the next checkpoint render every key; and
- a reset, a bootstrap, an absent-state restoration, a pre-Journal receiver and a host commit whose committed writer state is missing, malformed or not held still check a peer out and scan its whole tree.

## Tests

Bounds are pinned by counting storage operations at two history or graph sizes and requiring the counts to match where the bound is independent of that size. The tests for the mechanisms above are:

- `backend/tests/journal_sync_retained_state.test.js` — retained closure reads do not grow with the claimed writer's retained past, and a record whose authority does not extend the retained event it observes is refused, also when the claimed coordinate is a writer-state record;
- `backend/tests/journal_sync_incorporated_host.test.js` — an incorporated host is not checked out again, a non-advancing synchronization issues no cutover, the incorporation predicate's conservative cases, the receiver's own summary and the source's frontier-head records are required and an empty source frontier is not vouched for, and the transport falls back to the ordinary synchronization for a receiver that lost part of its own history (also when its summary agrees with what remains) or whose summary is malformed, stale, names another local writer, admits another length or admits an extra writer, for a host branch whose committed writer state cannot be read, which lacks a record its committed state names or which holds an own-writer record at the sequence after its head, for a Git failure while looking for that record, for a check that throws, and for a host that advanced after being incorporated; a source ahead on a writer its frontier names after the first is not covered, and every writer's head is looked for; the skip's Git calls do not grow with the host's history; and the shipped `Interface.synchronizeDatabase` skips an incorporated host;
- `backend/tests/journal_routine_open_history_independence.test.js` — the bootstrap gate reads no materialized row of a database which already retains a Journal;
- `backend/tests/journal_sync_staged_held.test.js` — a synchronization reads the same number of peer keys, copies the same number of keys to bring the inactive replica up, rewrites the same number of nodes and stages the same number of operations at 8 and at 64 source nodes, from the Journal records between the replicas once the pointer has moved; its result equals the full lowering of the receiver's Journal row for row, also when shared nodes change on both sides; a fault while staging leaves the previous cut with nothing beyond it, the next checkpoint is one installation recovery accepts, and the retry makes the inactive replica a whole copy; an import over the held bound is merged through the ordinary path; a peer commit that holds an own-writer record past its head, lacks a record its committed frontier names, or has a missing or malformed committed writer state is refused with the ordinary path's own error; and no raw key, render bookkeeping included, names a host, a branch or a commit;
- `backend/tests/database_render_incremental.test.js` — on Journal graphs of 8 and 64 nodes, a checkpoint after the same new records examines the same number of keys, and one after no new record examines only the four single keys; each leaves the tree a full render would; the identifier map and allocator index written without a record are rendered; a reopened database and a publication through another database handle continue incrementally; it renders in full when it cannot vouch for the work tree, when the database has no Journal state, when the version changed, when the record at the rendered frontier was rewritten, when the database was restored from an older copy or switched to another replica by an older build, and after range clears and replica switches; it records no base when a write lands during the render, and stores no commit id in the database;
- `backend/tests/database_held_git_snapshot.test.js` — key-by-key reads of a peer's commit answer exactly what its files hold, also for thousands of keys of one directory, without listing the directory, and a full value cache forgets no key of the call that evicts it;
- `backend/tests/journal_retained_registry.test.js` — the process's retained copy is handed out only for the replica, version and graph scheme, committed writer state and persisted shard integrity it was kept under, and only once;
- `backend/tests/journal_sync_staged_scenarios.test.js` — staged synchronizations checked against the full lowering, the occurrence index, the persisted retained state, a full render, and, on a copy of the database, the inactive replica brought up from the Journal records between the replicas agreeing with the active one on every key: a receiver-only dependent of an invalidated node, a peer's new dependent of unchanged nodes, a peer's migration that removes nodes, a dependency left validated by nothing, and a replica rebuilt to the same committed state, after which the process's retained copy is not reused; and a damaged receiver is answered by both paths the same way;
- `backend/tests/database_replica_mirror.test.js` — a pointer move records the replica it leaves; a write of that replica through any storage interface, a write after a failed batch, a clear reaching it, and a Journal state written without the hook all drop the record, while writes of the active replica and clears of other sublevels keep it; and a pointer move carries the render base, naming the new replica under the same token, only when asked to.

`scripts/bench-journal-sync` times two hosts synchronizing a six-node change through a real Git remote at several graph sizes (`backend/tests/journal_sync_benchmark.test.js`, skipped in the ordinary suite).
