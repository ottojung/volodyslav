# 12. A storage limit for the browser, with vau.place behind it

Status: proposal, revised 2026-12-25 after a review (section "What the
review changed"). Partly built: the shared `blobs` table, the byte count and
the cleanup ("Where the bytes live locally", "Counting bytes", "Cleaning
up"); nothing is dropped yet. Written for branch
`next-waterfall-skrynia` after master 6fd92509 (streaming migrations, #1750)
was merged into it. Picks are listed in [skrynia-README.md](skrynia-README.md).

This follows Lemko's request of Dec 25: a setting in the interface caps how
much the browser keeps, every graph value can live on the server instead of
on the device, and the browser's storage acts as a cache in front of
vau.place. It keeps his earlier rules: no new concepts where an old one will
do (Dec 22), the Journal knows nothing about the type of node values
(Dec 24), and a Journal never misses a write (Dec 20).

His answers of Dec 25, 21:45 UTC, which this revision builds in:

- **Unsent data past the limit:** go over the limit and warn. Nothing written
  is refused.
- **One limit** covers the Journal and the graph (and media).
- **Access times are a hint.** They are not kept in step with the graph
  state, so that reads cost no extra latency. Close to right is enough.
- **Size counts, not only age.** Bigger items go first, so that one photo
  goes before thousands of small text values. The rule is generic: it looks
  at sizes and times only, never at what kind of content a row holds.

## Plain summary

The limit is one number in Settings, such as "500 MB". Volodyslav keeps its
stored bytes under it by dropping local copies of things vau.place already
holds and fetching them back when they are needed.

- **What can be dropped:** old Journal records (in ranges, never one by
  one), node values of at least 4 KiB, and the contents of photos and audio.
  Each one only once vau.place holds it.
- **What is dropped first:** the item with the largest score, where the score
  is (days since it was last used + 1) times its size in bytes.
- **What is never dropped:** anything not yet sent to vau.place, and the
  bookkeeping the graph needs to decide what to recompute (freshness,
  dependents, timestamps, the identifier map, settings, the entry list).
  This is the floor: a few tens of MB for a history of roughly ten
  thousand entries, growing by about a kilobyte per entry.
- **Where the seam is:** the database layer. A stored row is either its
  bytes or a short stub that says where the same bytes are on vau.place.
  Code above the database never sees a stub, only an error that says
  something must be fetched. A pull that meets one lets go of the graph
  lock, fetches, and starts again.
- **What is new:** the stub (for a value, a Journal range or a file's
  contents), the shared `blobs` table, an access-time table, and one error,
  `MissingDataError`, that a read of a stub throws. The bytes a stub points
  at are already on vau.place today, because they are the records every
  device publishes. Nothing new is uploaded.

A memory setting caps what Volodyslav keeps in memory by choice. It can't
cap what one operation needs, and the interface says so.

## What the code holds today (from master 6fd92509 and the branch)

1. **Values are not on vau.place.** Devices publish Journal records only
   (`skrynia-store-layout.md`, "What is not published"). The `values`
   sublevel is a local projection of those records. A value dropped from
   the browser can only come back from a record.
2. **The Journal is the bigger store.** A `value` record carries the node's
   whole value as JSON (`journal/codec.js:105`), and records are never
   compacted. So the Journal holds every past value of every node, while
   `values` holds only the current one.
3. **Everything is held twice.** The browser keeps two replicas, `x` and
   `y` (live and inactive). Each holds its own full `values` and `journal`
   (`database/root_database.js:266`).
4. **Merge nodes are different.** `all_events` and `deleted_entries` have
   merge rules (`interface/default_graph.js:109`). Their records carry a
   change, never the whole value (`journal/merge_record.js:23`), so their
   current value is not the payload of any one record.
5. **No byte accounting exists.** Nothing counts bytes in the Level
   databases, and nothing calls `navigator.storage.estimate()`.
6. **Values are read one at a time, under the graph lock.** A pull reads the
   node's old value before its inputs (`recompute.js:193`) while holding the
   "nighttime" mode and a per-node mutex (`locking-design.md`).
7. **A cold start reads every current head record whole.** The retained
   replay state is rebuilt from its shards when the process-wide cache is
   empty, which in a browser means every page load. For each node it reads
   the head record's full text and checks its hash
   (`journal_store/retained_shard_reader.js:30`), and keeps it in memory.
   Section "First step" says why this matters.

**Orders of magnitude** for one replica of an upgraded database with a
history of roughly ten thousand entries:

| Part | Bytes | Note |
| --- | --- | --- |
| Journal records | tens of MB | most of it in a handful of old records from the upgrade that each hold the whole entry list; the rest are many thousands of records, nearly all under 1 KiB |
| retained state | around ten MB | most of it in the entry list's shard |
| values | under ten MB | about half is the entry list; transcriptions are tens of KB each; nearly everything else is a few KB or less |
| freshness, timestamps, occurrence, valid, global | a few MB | |

Media comes on top.

## The stub

A row in a replica's `values` sublevel, or a range of rows in its `journal`
sublevel, holds either its bytes, as now, or a stub.

**A value stub:**

```
{ "stub": 1, "sha256": "<64 hex of the row's bytes>", "bytes": 50000,
  "record": "record|<author>|<coordinate>" }
```

`record` names the Journal record whose payload the value is: the occurrence
index already maps each node to it (`journal/occurrence|<sha256(node)>`).

The first build writes stubs without `record`, because the stub is written by
the database layer inside the batch that writes the row, where the occurrence
isn't at hand. A stub without `record` is never dropped. The step that starts
dropping values adds `record` to the stubs it may drop.

**The hash check is settled.** For a node without a merge rule, the row a
device writes for its own value holds exactly the bytes of the record's
payload as `JSON.stringify` writes it. The test
`backend/tests/skrynia_value_row_matches_record.test.js` reads the stored
bytes of each row, undecoded, and compares them with the lowered payload,
with a date carrying a `+02:00` offset and non-ASCII text; `all_events` (a
merge node) is the exception. The review traced the other write paths and
found the same serialization: sync lowers a record by parsing and
re-stringifying its payload (`sync_publish.js:372`, `sync_staged.js:171`),
and a migration's kept values go through the same rewriter as its records
(`migration_source.js:146`, `journal_rewrite.js:171-209`). So the stub keeps
one hash, of the row's bytes, computed by the database layer from the bytes
it writes. When building, each write path (recompute, sync, reset, rebuild,
migration, raw restore at `journal_recovery_source.js:553`, and the
browser's IndexedDB) gets its own test.

**A Journal range stub.** Journal records are dropped in ranges, never one
by one: the rows of author A with coordinates a to b are deleted and one row
is written in their place:

```
dropped|<author>|<a>|<b>  →  { "sha256": "<of the records' texts, in order>", "bytes": 1048301 }
```

The stub names no segment, because segments don't last: tail segments are
merged and collected, and migrations rewrite them (`skrynia-store-layout.md`
lines 172-186). A fetch resolves the range through the author's current
published state, reads whichever segments cover a to b, and checks the
records' texts against the hash. Ranges are cut at about 1 MiB so that one
fetch usually reads one segment. Dropping one by one would cost a 150-byte
stub for a record that is usually well under 1 KiB, and an entry writes
about a dozen records. One stub per range costs nothing worth counting (under 1.1 MB after
three simulated years).

A range may be dropped only under spec 11's rule (`skrynia-remote-journal.md`
§3): this device's own published state covers it, and so does every known
device's, with the 30-day bound (decision D22) so that a device that went
away doesn't keep the Journal forever. Each writer's last range is never
dropped, in either replica.

**Readers of local Journal rows** must know range stubs. The review found
these, and each is listed with what it does with a range:

| Reader | Where | With a dropped range |
| --- | --- | --- |
| writer lengths from the last record key | `journal_store/sublevel_source.js:148-200` | unaffected, because the last range is never dropped |
| writer head and committed frontier checks | `writer_head.js:40-87`, `retained_source.js:50-58` | unaffected, for the same reason |
| prefix and suffix readers, which refuse holes | `sublevel_source.js:218-235` | read a stub as its range: fetch it, or throw `MissingDataError` |
| x/y catch-up, which compares the text at the inactive replica's frontier | `journal_publish/journal_suffix_keys.js:209-216` | compares the stub rows; copies a stub row as a row; never falls back to a whole-replica copy because of a stub |
| `holdsSameRecords` | `journal_publish/incorporated_source.js:202` | compares range hashes where either side holds a stub |
| a cold start's head reads | `retained_shard_reader.js:39-48` | see "First step" |

Each replica keeps its own range stubs; the catch-up copies them like any
other row. The held summary in `skrynia_sync/peer_reader.js` and
`lacksJournalKey` describe a peer's published state, not local rows, so
they don't change.

**Where the bytes live locally (coordinator's pick, marked as such).** Both
replicas point at one shared table, `blobs[sha256] → bytes`, in the same
Level database. A values row of 4 KiB or more is written as a stub whose
bytes go into `blobs` at once, whether or not it is dropped later. The two
replicas then share one copy, which roughly halves storage, and dropping a
value is deleting one `blobs` row. Rows under 4 KiB stay inline, because
their stub would save little. The simulation found 1 KiB and 4 KiB nearly
the same; 4 KiB keeps fewer stubs.

**Only browser databases do this.** The Level capability that opens the
databases says which kind it opens, `node` or `browser`, and only the
browser host's says `browser`. A Node database, on a computer or on a phone
in Termux, stores exactly what it stored before: no stubs, no `blobs`, no
count.

**How a row becomes a stub.** One prewrite hook on the root database sees
every write, whichever sublevel or raw helper makes it, inside the batch it
belongs to. A put to a `values` row of either replica or of the sync staging
namespace whose stored bytes are 4 KiB or more is turned into its stub, and a
put of the row's bytes to `blobs[sha256]` is added to the same batch. So a
stub is never on disk without its blob, and a crash leaves at worst a blob
nothing names. A copy between replicas (the catch-up, a whole-replica copy)
copies the stub as a row and shares the blob. A blob holds the row's stored
JSON text, so every read of `values` answers a stub with exactly the value
the row held, and code above the database never sees a stub. A stub whose
blob is missing reads as `MissingDataError`. A stub has exactly the keys
`stub`, `sha256` and `bytes` (and later `record`), and every computed value
has a `type`, so the two can't be confused.

**Merge-node values** (`all_events`, `deleted_entries`) are written like any
other row: one of 4 KiB or more is a stub, so the two replicas share one copy
of the entry list. The database layer doesn't know which node a row belongs
to, and doesn't need to. Their stubs never carry `record`, because their
current value is not the payload of any one record, so they are never
dropped: they stay local and are part of the floor. The entry list is a few
MB for ten thousand entries, about 300 bytes per entry. Each entry save
writes the entry list under a new hash, so the copy it replaces stays as
garbage until the next cleanup, which runs after every synchronization.

## First step: head records by reference

Fact 7 means the limit can't drop current values until the retained state
changes. Today:

- if a head record could be dropped, every page load would fetch every
  dropped head before the graph opens;
- if it can't, the head record keeps a second copy of every current value,
  and dropping the `values` row frees nothing.

So the first step is to keep a short header for each head in the retained
state, and to read the head's payload only when a step needs it. The header
holds what other code reads from a head without the payload: its id, kind,
node, identifier (read at `local_projection.js:44-50`), authority time (read
when a new head is admitted, `retained.js:297-306`), timestamps and hash.
Projecting the graph reads timestamps and payloads (`oracle/projection.js:320-342`);
the steps that need a payload fetch it before they take the lock.

The commit must never throw `MissingDataError`: it takes the warm retained
copy out of the cache before it writes (`graph_retained_cache.js`, `stage`),
so any error there sends the next commit back to a cold read of every head.
The commit therefore reads only floor rows and headers.

This also cuts the memory a cold start needs by about the size of all
current values (several MB for ten thousand entries). Until it lands, the limit can drop old Journal ranges
and media only.

## What gets dropped, and when

**Candidates.** An item is a `blobs` row, a published Journal segment, or a
photo or recording. It may be dropped only when:

- vau.place holds it: a Journal range under spec 11's rule above; a value
  when its record is held locally or by a range that qualifies; a file's
  contents once its manifest is on vau.place (`media-done`);
- it is at least 4 KiB;
- the operation that is running did not use it;
- it was not fetched in the last 24 hours, even when it is the largest item,
  as long as the protected bytes stay under a quarter of the limit (beyond
  that, the oldest protections lapse first, so browsing many old photos in
  one sitting can't hold the store far over the limit);
- spec 11's rule allows it: a record some known device has not seen yet
  stays, because sync reads it.

**Order.** Drop the candidate with the largest score first:

```
score = (days since last use + 1) × bytes
```

Ages and sizes only; nothing about what the bytes mean. A photo viewed today
scores about 3 million, the same photo untouched for a month about 90
million, and a 5 KB value untouched for a year about 2 million. So large,
old things go first, a just-used photo is safe for a while, and small text
values go only when nothing larger is left.

**When.** A pass runs when the stored total passes the limit and drops down
to 90% of it, in one go, at most once every few minutes. The 10% margin
means it doesn't run on every write. It runs under the exclusive
("holiday") lock that cleanup and sync use, so no pull or entry save runs
at the same time. That matters because blobs are shared by hash: a commit
writing a row whose blob has the same hash as one being dropped would
otherwise lose its bytes. The pass only deletes rows, so it holds the lock
briefly; an entry save that arrives meanwhile waits for it, which is the
only latency the limit adds to saving.

**No sorted index.** The pass reads the access table (one small row per
candidate, below), scores every candidate and sorts them. On the simulated
data that is thousands to tens of thousands of rows. Sampling 16 candidates
at a time instead cost 10 to 50% more fetches in the simulation, so the
full sort is the default; sampling stays available if the table ever grows
too large to read in one pass.

**Too big to keep.** If one item larger than the room left must stay (it
was just fetched, or the operation uses it), it stays, the total goes over
the limit, and Settings shows a warning. The same happens when unsent data
fills the limit offline (Lemko's answer) and when the floor alone passes
the limit.

## Access times

- **Kept in memory.** A read records "used now" in an in-memory map from
  item to time. The read itself does nothing else.
- **Written out cheaply.** The map's changes go to disk in the next write
  batch that happens anyway (an entry save, a sync), or after five idle
  minutes, and on `pagehide` as a best effort. A write batch already in the
  database layer carries them; no extra round trip.
- **After a crash.** Times not yet written are lost. A missing time is read
  as the time the item was written or fetched, which is stored with the item
  when it is created, so it costs nothing. An item used just before a crash
  can look older than it is, and may be dropped and fetched once more. Items
  used since startup are protected by the in-memory map.
- **Why this is enough.** In the simulation, losing every access time (only
  creation times kept) changed the bytes fetched by about 2% under the
  size-aware score, against four times as much under pure least recently
  used. Size carries most of the decision.

## Counting bytes

Volodyslav counts what it stores itself: for every row, the key's bytes plus
the value's bytes as stored. A blob counts once, however many stubs name it.
Two small root sublevels are left out: `_meta` (the replica pointer and the
mirror marker) and `storage`, the count's own bookkeeping. The limit applies
to that number.

- **Where it lives.** In a root sublevel `storage`, not in a replica's
  `global`: the count covers both replicas, the staging namespace and
  `blobs`, and must not move with the replica pointer or vanish when a
  replica is cleared. `storage/total` holds the total, the bytes in `blobs`,
  and a drift bound.
- **Same batch, no extra read.** The write hook adds the new total as the
  last write of every batch, so the total changes together with the rows it
  counts.
- **Overwrites.** The hook can't see what a put replaces without reading it.
  For rows of 1 KiB or more (blobs, large Journal rows, the identifier map)
  the size is recorded in `storage` in the same batch, so replacing or
  deleting one subtracts exactly what it held. Replacing or deleting a
  smaller row subtracts nothing, and the drift bound grows by that key's
  bytes plus 1 KiB. So the total is never below what is stored, and never
  more than the drift bound above it. The real gap is the size of the small
  rows replaced, a few hundred bytes for each node a save touches.
- **Clears.** The hook doesn't see a range clear, so a clear counts its
  range first, with a recount marker set until the total is written again.
- **Recounts.** A full count reads every row. It runs when a database opens
  with no total, with the marker left (a crash in a clear, or a failed
  batch), or with the drift bound past 16 MB or a twentieth of the total;
  and after a cleanup that finds the bound past that. Otherwise an open
  reads the total and the recorded sizes, a few thousand rows.
- **Where it shows.** The engine worker answers a `storage` message with the
  count (stored bytes, bytes in `blobs`, and for now the bytes outside
  `blobs` as the floor) and with `navigator.storage.estimate()`, which
  reports what the browser charges the whole site, including IndexedDB
  overhead and space not yet reclaimed. Settings will show both; the first
  build measures how far apart they get. The floor reported for now leaves
  out merge-node values, which are part of the real floor, and includes old
  Journal ranges, which can later be dropped.

## Fetching without holding the graph lock

A pull never waits for the network while it holds the lock.

1. **Before the lock:** the pull looks at the stubs it can see without
   computing anything: the node's own row, its declared inputs' rows, and
   declared hidden reads (calories reads the ontology through
   `getOntologyDuringPull`, `individual/calories/wrapper.js:23`; that read
   gets declared). It fetches those and pins them in memory.
2. **Under the lock, a stub read throws** `MissingDataError`, naming what to
   fetch. Nothing is half written: the pull's changes live in its in-memory
   overlay until it commits (`graph_state.js:584`), and the locks are
   released in `finally`. Nested pulls that finished have already committed
   (Lemko's Dec 21 rule), so their work is kept.
3. **The top-level pull catches it**, fetches outside every lock, pins what
   it fetched, and starts again. Inputs are pulled one at a time, each as
   its own transaction (`recompute.js:205-218`, `pull.js:215-223`), so a
   pull may meet a new missing row at each level and restart several times
   while online. What ends the loop is a restart that fetched nothing new;
   a total cap (say 50) is only a guard. Offline, it gives up at once with
   "needs vau.place". Merge's own three-attempt loop (`merge.js:58`) retries
   only a missing node, so the error passes through.
4. **Nobody catches it but the pull loop.** `MissingDataError` passes every
   other `catch`. Two computors swallow errors today and need a rethrow for
   it: transcription around `instantiate` (`transcription/compute.js:92`) and
   `event_audios_list`, which returns an empty list when the scan fails
   (`event_audios_list/compute.js:68-86`). Otherwise a dropped file would
   commit a wrong value, and the Journal would publish it to every device.
5. **Dropping a file keeps its metadata.** The virtual file system keeps
   the file's entry (name, size, directory listing) and drops only its
   contents, so a directory scan sees the same files as before. Reading the
   contents of a dropped file throws `MissingDataError`, never "not found".
6. **Side effects run once.** A restart repeats everything after the last
   committed nested pull. A node marked `hasSideEffects` (calories,
   transcription, `event_audios_list`) must read every input before its
   side effect; calories does today (`wrapper.js:23-24`). Transcription
   reads the audio while the AI call is streaming, so it checks that the
   contents are present (fetching them first) before it calls the AI. Hidden
   reads are declared for every node, so step 1 sees them all the way down
   the tree. A test checks this for every side-effect node.
7. **No livelock.** The drop pass never runs while a pull holds the lock and
   never drops pinned rows, so what a restart fetched is there when it runs.
8. **No wasted fetches.** A recompute reads the node's old value first
   (`recompute.js:193`), even when the computor ignores it (calories,
   `wrapper.js:18`). An old value that is a stub is not fetched for that:
   where the old value is only compared with the new one, the stub's hash is
   compared with the new row's hash. To check when building: every use of
   the old value.

**Reads outside a pull** (the interface's queries through `unsafeGetValue`,
`domain_queries.js:164`, for screens) meet the same error. The query layer
catches it, fetches outside the lock, and asks again; a screen offline says
it needs vau.place. A read inside a pull, such as `getOntologyDuringPull`,
lets the error reach the pull loop.

**Batches that know their keys ahead** (sync, the replica catch-up,
migrations, rebuild-database) fetch whole segments before taking the lock,
as before.

## Saving an entry never needs a dropped value

`POST /entries` (`event_log_storage/transaction.js:150`) reads:

| Read | Where | Can it be dropped? |
| --- | --- | --- |
| config, whole, to apply shortcuts | `event/from_input.js:83` | No: the entry save declares the values it reads, and those are pinned (today only config, a few KB) |
| the entry list, whole, and again in the merge | `transaction.js:161`, `pull.js:88/99`, `merge.js:148-149` | No: merge node |
| the deleted list, on delete or restore only | | No: merge node |
| `valid` of the entry list; `freshness` and `valid` of every dependent the change reaches; occurrence rows of newly stale dependents | invalidation | No: floor |
| at commit: valid sets, Journal state, global version and graph scheme, retained-state metadata, the shards of affected nodes | `graph_state.js:584` | No: floor |
| at commit with a cold retained cache: every shard and every head record | `retained_shard_reader.js:30` | Heads: yes today, which is why the first step changes them to references |

Invalidation marks dependents stale and reads none of their values. So once
head records are references, an entry save reads only floor rows, works
offline, and never waits for a fetch.

## The floor

The floor is what stays whatever the limit: merge-node values, the values
the entry save declares it reads (today config), and the graph's
bookkeeping (`freshness`, `valid`, `timestamps`, `global`
including the identifier map, Journal `state`, occurrence and retained-state
rows, transport settings), plus inline rows under 4 KiB and unsent data.

For roughly ten thousand entries it is a few tens of MB, counting the
small rows in both replicas. It grows by about a kilobyte per entry: about
300 bytes for the entry in the entry list, a few hundred bytes in the entry
list's retained proof shard, which keeps every merged change, and the rest
for the rows of new nodes. At about twenty entries a day that is several MB
a year. In the simulation the floor doubled in three years, and a limit
under about 100 MB stops working within a few years for this reason alone.
Settings shows the floor next to the limit and refuses a limit below it.

## Migrations, rebuild and recovery

- **A version migration** streams the retained history since #1750. With
  dropped ranges, each pass fetches the segments it needs; it doesn't pin
  them, so a small limit makes it fetch the history once per pass. In the
  simulation a migration fetched about 30 to 70 MB at limits of 200 and
  500 MB, and about 150 to 175 MB at 50 MB. It waits until the browser is
  online.
- **rebuild-database** rebuilds values from record payloads and streams the
  same way.
- **Restore and reset** read another device's records from vau.place
  already. With the limit they write stubs for what doesn't fit.
- **The first upgrade of a pre-Journal database** never happens in the
  browser, because a browser starts from a join.

## Cleaning up

A `blobs` row that no stub refers to any more is garbage: a value was
replaced, a node was deleted, or a replica was cleared. Cleanup runs under
the exclusive ("holiday") lock, from the browser runtime after every
synchronization: it scans the stubs of both replicas and of the sync staging
namespace (`sublevel_encoding.js:64`) and the rows pinned in memory (none
until fetching exists), then deletes the blobs nobody names. The scan reads
only `values` rows, which are all small once large ones are stubs, and the
keys of `blobs`. Rows and their blobs are written in one batch, so a crash
leaves at worst garbage, never a stub without bytes and without a published
copy.

## Crash points

| Crash during | What is on disk | What happens next |
| --- | --- | --- |
| writing a new row | row and blob together, or neither | nothing to repair |
| a fetch | the stub, no blob or range | the next read fetches again |
| dropping | the blob or range is gone or still there | either way the stub can still be fetched |
| a drop pass meeting a write | can't happen: the pass holds the exclusive lock | |
| writing access times | some times missing | they read as the item's creation time |
| cleanup | some garbage left | the next cleanup removes it |
| a publish | the record is not yet marked as published | it stays local until the next publish confirms it |

## Memory (coordinator's pick, marked as such)

Settings keeps a memory setting, because Lemko asked to "limit the disk and
RAM usage of the local browser". It caps what Volodyslav keeps in memory by
choice: the node cache, the copies the retained-state cache keeps, how many
segments a batch holds open, and how many fetched rows stay pinned. The
interface text says: "This caps what Volodyslav keeps in memory to go
faster. One large operation, such as an update of the app's data format,
can need more for a while."

What it can't cap: the entry list loaded whole (a few MB, held a few times
during a pull and its encoding), the identifier map, the worker's own code,
and today the retained state's copy of every head record (several MB),
which the first step removes. A migration still holds the target graph and
the retained replay state, so its memory grows with history (§22 of the
migrations spec). An upgrade rehearsal before #1750 needed a heap of
several hundred MB; #1750 cut the peak at 40,000 records from 134 to 57 MB. A phone tab is the number
to measure first.

## What the simulation says

A short script replayed three years of plausible use, day by day: about twenty
entries a day, about 3 KB of Journal records per entry, six entry views a day (60%
from the last week, 25% from the last three months, 15% from any time), a
weekly summary that reads every transcription, a migration every six months,
two week-long trips and 3% of other days offline, and a starting state of
the sizes above. Media sizes are assumptions: about ten recordings a month
of 3 MB, and 0, 1 or 3 photos a day of 3 MB; varying them to 8 MB
audio or 5 MB photos changed the bytes fetched but not which policy won.

At 1 photo a day:

| Limit | Policy | MB fetched a day | Fetches a day | Text missing offline, per 1,000 views | Days over the limit |
| --- | --- | --- | --- | --- | --- |
| 50 MB | least recently used | 6.6 | 7.9 | 1.2 | 162 |
| 50 MB | age × size | 4.8 | 5.7 | 0.8 | 110 |
| 200 MB | least recently used | 1.0 | 0.74 | 0.15 | 0 |
| 200 MB | largest first | 0.95 | 0.38 | 0 | 0 |
| 200 MB | age × size | 0.94 | 0.58 | 0 | 0 |
| 200 MB | age × √size | 0.95 | 0.67 | 0 | 0 |
| 500 MB | least recently used | 0.77 | 0.60 | 0 | 0 |
| 500 MB | age × size | 0.74 | 0.29 | 0 | 0 |

At 3 photos a day and 200 MB: least recently used 2.6 MB a day with 2.3
text misses per 1,000 views offline; age × size 2.5 MB a day with none.

What it means:

- **Size-aware beats pure age**, mostly by keeping small text local, so
  fewer views fail offline and fewer fetches happen. Largest-first does as
  well here, but ignores age entirely, so it would drop a photo viewed an
  hour ago before a year-old value. Age × size keeps both.
- **Photos are what gets fetched.** Offline, 2 to 12 views in 1,000 found a
  photo missing at every limit and with every policy: old photos don't fit.
- **50 MB is too small.** The floor reaches it within three years, and the
  device spends 10 to 20% of days over the limit, fetching and dropping the
  same items.
- **Migrations are the biggest single fetch**, 30 to 175 MB each.
- **Rough access times are fine** (see "Access times").

These are a model, not a measurement. The first build should log fetches
and drops so the numbers can be checked.

## Trade-offs

- **Speed:** a dropped value costs one segment fetch, probably 0.1 to 1
  second, outside the lock. Fetching an 800-byte value costs a whole 1 MiB
  segment; ranged reads would need an offset index in the segment format.
- **Offline:** anything dropped is unavailable offline. Saving entries keeps
  working, past the limit if it must.
- **Upload:** none added.
- **Concepts:** the stub in three shapes (a value, a Journal range, a
  file's contents), the `blobs` table, the access-time table and
  `MissingDataError`. The Journal and the graph's rules don't change.
- **Floor:** grows with history, mainly through the entry list and its
  retained proof shard.

## What the review changed

A fresh reviewer read this spec against the code. What changed as a result:

- Journal ranges: the stub names a hash of the records instead of a
  segment, which can be merged or rewritten; ranges follow spec 11's rule
  and its 30-day bound; each writer's last range stays; the local readers
  that see ranges are listed. Before, the spec named the wrong readers.
- Pulls restart until a restart fetches nothing new, instead of at most
  three times, which would have failed deep pulls while online.
- Dropped files keep their metadata, and two computors that swallow errors
  rethrow `MissingDataError`, so a dropped file can't produce a wrong value
  that is then published.
- The drop pass takes the exclusive lock, and cleanup also scans sync
  staging and pinned rows, so a write can't lose a shared blob.
- Head records keep a header, not only id and hash, and the commit never
  needs a payload.
- Screens' reads outside pulls are covered.
- Config stays because the entry save declares it reads it, not by name.
- The 24-hour protection is capped at a quarter of the limit.
- The hash test reads the stored bytes; each write path gets a test.
- Spec 11 §7 said devices publish graph rows; the store layout says they
  don't (decision D2). Spec 11 now says so.

## Lemko's to decide

- Whether to make the entry list's retained proof shard stop growing with
  every merged change. It is more than half of the floor's
  growth. This is a Journal change in the area of #1607, which he left
  for now. Without it, limits under about 100 MB stop working within a few
  years; with it, the floor grows only with the entry list itself.
