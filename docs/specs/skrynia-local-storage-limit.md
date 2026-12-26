# 12. A storage limit for the browser, with vau.place behind it

Status: proposal, revised 2026-12-26 (section "What changed on Dec 26").
Partly built, on branch `next-waterfall-skrynia`: head records by reference
and the narrowed sync reads (stages 1 and 1b), the shared `blobs` table, the
byte count and the local blob cleanup (stage 2). Nothing is dropped yet, and
the cache folder does not exist yet. Section "Stages" lists what is built and
what is not. Picks are listed in [skrynia-README.md](skrynia-README.md).

## Plain summary

The limit is one number in Settings, 200 MB unless changed. Volodyslav keeps
its stored bytes under it by moving things it doesn't need right now to
vau.place and fetching them back when they are needed.

- **Where dropped things go:** each browser has a folder of its own on
  vau.place, its cache folder. Before it deletes a local copy, it uploads
  the exact bytes there under their SHA-256, and waits for vau.place to
  confirm. Then it replaces the local copy with a short stub that names the
  hash and the size. Fetching is a plain read of that name, checked against
  the hash.
- **What can be dropped:** old Journal records (in ranges of small records,
  or one by one when a record is 4 KiB or more), node values of at least
  4 KiB, and the contents of photos and audio. Each one only once it is
  synced: its meaning is also in the Journal on vau.place, or, for media, the
  file itself is already stored there. So losing the whole cache folder
  never loses data; at worst this browser has to be reset from vau.place.
- **Media is never uploaded twice.** A dropped photo or recording is fetched
  from the asset objects it was already uploaded to (spec 05). Only Journal
  rows and values go to the cache folder.
- **What is dropped first:** the item with the largest score, where the score
  is (days since it was last used + 1) times its size in bytes.
- **What is never dropped:** anything not yet synced, and the bookkeeping the
  graph needs to decide what to recompute (freshness, dependents, timestamps,
  the identifier map, settings, the entry list). This is the floor: a few
  tens of MB for a history of roughly ten thousand entries, growing by about
  a kilobyte per entry.
- **Dropping needs a connection.** Offline, nothing is dropped: the browser
  goes over the limit and Settings says so.
- **Where the seam is:** the database layer. A stored row is either its bytes
  or a stub. Code above the database never sees a stub, only an error,
  `MissingDataError`, that says something must be fetched. A pull that meets
  one lets go of the graph lock, fetches, and starts again.
- **What is new:** the stub (for a value, a Journal range, a large Journal
  row, a file's contents), the shared `blobs` table, an access-time table,
  `MissingDataError`, the cache folder with one more grant per device
  (`G_cache`, spec 03), and a cleanup that deletes cache objects no stub
  names any more.

A memory setting caps what Volodyslav keeps in memory by choice. It can't
cap what one operation needs, and the interface says so.

## What changed on Dec 26

Until Dec 26 this spec brought dropped data back from the Journal records
every device already publishes: a dropped value from the payload of its
record, a dropped range of Journal rows from whichever published segments
covered it. Now each browser has its **own cache folder on vau.place**. Before
it drops anything, it uploads the exact bytes there, named by their hash, and
it fetches them back by that name. The published Journal stays what it was,
and is used only when a cache object is lost or damaged. Section "Why not the
synced Journal" says what the old design needed. The rest (one limit, the
score, the lock, access times, the floor, the `blobs` table, fetching outside
the graph lock) is unchanged.

## What Lemko decided

This follows Lemko's request of Dec 25: a setting in the interface caps how
much the browser keeps, every graph value can live on the server instead of
on the device, and the browser's storage acts as a cache in front of
vau.place. It keeps his earlier rules: no new concepts where an old one will
do (Dec 22), the Journal knows nothing about the type of node values
(Dec 24), a Journal never misses a write (Dec 20), and the whole app uses
the grants interface with no custom modules (Dec 22).

His answers of Dec 25, 21:45 UTC:

- **Unsent data past the limit:** go over the limit and warn. Nothing written
  is refused.
- **One limit** covers the Journal and the graph (and media).
- **Access times are a hint.** They are not kept in step with the graph
  state, so that reads cost no extra latency. Close to right is enough.
- **Size counts, not only age.** Bigger items go first, so that one photo
  goes before thousands of small text values. The rule is generic: it looks
  at sizes and times only, never at what kind of content a row holds.

On Dec 26 he asked whether caching should be kept separate from syncing,
and settled it with "Yes, separate folder": dropped data comes back from a
cache folder of its own, written through the same grants interface as
everything else, not from the synced Journal.

## What the code holds today

1. **Values are not on vau.place.** Devices publish Journal records only
   (`skrynia-store-layout.md`, "What is not published"). The `values`
   sublevel is a local projection of those records.
2. **The Journal is the bigger store.** A `value` record carries the node's
   whole value as JSON (`journal/codec.js:105`), and records are never
   compacted. So the Journal holds every past value of every node, while
   `values` holds only the current one.
3. **Everything is held twice.** The browser keeps two replicas, `x` and
   `y` (live and inactive). Each holds its own full `values` and `journal`
   (`database/root_database.js:266`). Since stage 2, large value rows of both
   share one copy in `blobs` (fact 8).
4. **Merge nodes are different.** `all_events` and `deleted_entries` have
   merge rules (`interface/default_graph.js:109`). Their records carry a
   change, never the whole value (`journal/merge_record.js:23`), so their
   current value is not the payload of any one record.
5. **Values are read one at a time, under the graph lock.** A pull reads the
   node's old value before its inputs (`recompute.js:193`) while holding the
   "nighttime" mode and a per-node mutex (`locking-design.md`).
6. **A cold start reads every head row, and keeps only its header** (stage
   1). The retained replay state keeps, for each node, the head record
   without its payload plus the record's hash
   (`journal_retained/head_header.js`). A cold start still reads each head
   row whole once, checks its hash and decodes it, in one function,
   `readHeadHeader` (`journal_store/retained_shard_reader.js:45-79`). A
   staged sync reads only the head rows it publishes (stage 1b).
7. **The grant client has the operations this needs** (`skrynia/client.js`):
   `get` and `head` by key with no token (`:136`, `:145`), `create`
   (`:157`), `delete` with an optional `ifSha256` (`:179`) and paged `list`
   (`:189`, `listAll` at `:226`). Every acknowledgement of `create` and
   `get` is checked against the bytes sent or received (`:123-129`), which
   proves the transfer, not that the object's name is its hash. A transport
   failure is an unknown outcome (`GrantUnknownOutcomeError`, `:80-90`) and
   is never replayed by the client. Each object costs its size plus 512
   bytes and one object against every grant whose scope matches it, and a
   write over any ancestor's limit is refused with `grant_quota_exceeded`
   (`skrynia/memory_store_model.js:200-233`).
8. **Large value rows are already stubs locally** (stage 2). In a browser
   database a `values` row of 4 KiB or more is stored as
   `{"stub":1,"sha256":...,"bytes":N}` and its bytes go to the root `blobs`
   sublevel in the same batch (`database/value_blobs.js:25`, `:91-106`,
   `database/stored_bytes_hook.js:254`). A read answers a stub with its
   blob, and a stub without its blob reads as `MissingDataError`
   (`value_blobs.js:175-185`). `collectUnusedBlobs` deletes blobs no stub
   names, under the exclusive lock (`database/stored_bytes_open.js:104-132`).
9. **Some batch code wraps errors.** The unifier that migrations use wraps
   every read error in `UnificationReadError`
   (`database/unification/core.js:255-294`), and reads both sides' values
   through the stub-resolving `get` (`database/unification/db_to_db.js:193`,
   `:205`).

**Orders of magnitude** for one replica of an upgraded database with a
history of roughly ten thousand entries:

| Part | Bytes | Note |
| --- | --- | --- |
| Journal records | tens of MB | most of it in a handful of old records from the upgrade that each hold the whole entry list; the rest are many thousands of records, nearly all under 1 KiB |
| retained state | around ten MB | most of it in the entry list's shard |
| values | under ten MB | about half is the entry list; transcriptions are tens of KB each; nearly everything else is a few KB or less |
| freshness, timestamps, occurrence, valid, global | a few MB | |

Media comes on top.

## The cache folder

Each browser has one folder on vau.place that only it writes:

```
R/c/<dev>/<sha256>          one dropped item of up to 4 MiB
R/c/<dev>/<sha256>.<i>      chunk i (0, 1, 2, ...) of a dropped item over 4 MiB
```

- **Who writes it:** only that device, through its own grant `G_cache`
  (scope `R/c/<dev>/*`; create, delete, list; spec 03). No other grant of
  a device can write there, and `G_cache` can write nowhere else.
- **Who reads it:** anyone who knows a key, like every object under `R`.
  In practice only the browser that wrote it, because nothing else names
  its keys.
- **What an object holds:** the exact bytes of one dropped item: a value
  row's stored text, a Journal row's text, or a packed range of Journal
  rows (below). `<sha256>` is the SHA-256 of those bytes. An object is
  created once and never modified.
- **Items over 4 MiB** are cut into 4 MiB chunks, the same limit as every
  other object Volodyslav writes (spec 02, "Size limits"). Chunk names are
  the item's hash plus `.<i>`, so a stub, which already holds the hash and
  the size, names every chunk without storing a list, and cleanup can work
  out every name from the stubs alone. A chunk is checked through the hash
  of the whole item.
- **Its own limits.** `G_cache` has its own `maxBytes` and `maxObjects`
  (default 1 GiB and 100,000 objects, spec 03), so a full cache folder can
  stop only drops, never publishing.
- **Key length:** `vy/` 3 + 64 + `/c/` 3 + 16 + `/` 1 + 64 + `.99` 3 = 154
  bytes, under the limit of 255.

The cache folder holds only synced data (section "What may be dropped"), so
it is a cache in the strict sense: deleting all of it loses nothing.

## The stub

A stub is a short row that stands where the bytes were. It names the hash
and the size of the bytes, and nothing else: no segment, no record, no
place on vau.place, because the cache folder's key follows from the hash.
There are three shapes, for the three kinds of local item that may be
dropped. (Media is the fourth kind, and needs no stub: see "Media".)

**A value stub** (built, stage 2). A row in a replica's `values` sublevel,
or in the sync staging namespace, of 4 KiB or more is always a stub:

```
{ "stub": 1, "sha256": "<64 hex of the row's stored text>", "bytes": 50000 }
```

Its bytes are in `blobs[sha256]` while they are local. Dropping the value
deletes that one `blobs` row; the stub doesn't change. So the stub format
built in stage 2 is the final one. A stub has exactly these three keys
(`value_blobs.js:95`), and every computed value has a `type`, so the two
can't be confused.

**A range stub** for small Journal rows. The rows of author A with
coordinates a to b that are under 4 KiB are packed into one item and deleted
together, and one row is written in their place:

```
dropped|<author>|<a>|<b>  →  { "stub": 1, "sha256": "<of the packed bytes>", "bytes": 1048301 }
```

The packed bytes are the replaced rows in key order, one per line: the row's
key, a tab, and the row's stored text (a record's canonical JSON never holds
a raw tab or newline). Ranges are cut at about 1 MiB, so reading one old
record costs one fetch of at most about 1 MiB. Dropping small records one by
one would cost a 150-byte stub for a record that is usually well under 1 KiB,
and an entry writes about a dozen records. One stub per range costs nothing
worth counting (under 1.1 MB after three simulated years).

**A row stub** for one Journal row of 4 KiB or more, at the row's own key
`record|<author>|<c>`:

```
{ "stub": 1, "sha256": "<of the row's text>", "bytes": 2400000 }
```

Large rows are never inside a range: they are dropped one by one, so the
handful of big old records from the upgrade can go without taking their
small neighbours with them.

**A head keeps its header.** When the row dropped is a node's current head
record, its stub also keeps the record's header (the record without its
payload, exactly as the retained state keeps it, fact 6):

```
{ "stub": 1, "sha256": "<of the record's text>", "bytes": 52000, "header": { ... } }
```

The record's hash is the stub's `sha256`, because the row's text is the
record's text. So `readHeadHeader` checks the stub's hash against the
shard's hash and takes the header from the stub, and a cold start needs no
fetch. A small head inside a dropped range keeps a header stub of its own at
its key, with no object of its own: its bytes are in the range, and a stub
under 4 KiB means "look in the range stub that covers this coordinate". When
a node gets a new head, the old head's header stub is simply stale: readers
of the range read the range, and only `readHeadHeader` reads header stubs.
Header stubs are part of the floor, a few hundred bytes for each head in a
dropped range.

**A Journal row is never confused with a stub.** A record always has `id`
and `kind` at its top level; a stub has neither.

**Each writer's last range stays**, in both replicas, large rows included.
So every reader that looks only at a writer's end (its length, its head, its
committed frontier) never meets a stub.

**The value row is the record's payload.** For a node without a merge rule,
the row a device writes for its own value holds exactly the bytes of the
record's payload as `JSON.stringify` writes it
(`backend/tests/skrynia_value_row_matches_record.test.js`). Before Dec 26 a
dropped value could only come back this way, so this fact carried the design.
Now a value comes back from the cache folder, and this fact is used only when
a cache object is lost or damaged ("When things go wrong"). The test stays,
because that recovery checks the hash and would fail without it.

**Readers of local Journal rows** must know range and row stubs. The review
of Dec 25 found these, and they are unchanged by Dec 26 except that a stub's
bytes now come from the cache folder:

| Reader | Where | With a dropped range or row |
| --- | --- | --- |
| writer lengths from the last record key | `journal_store/sublevel_source.js:148-200` | unaffected, because the last range is never dropped |
| writer head and committed frontier checks | `writer_head.js:40-87`, `retained_source.js:50-58` | unaffected, for the same reason |
| prefix and suffix readers, which refuse holes | `sublevel_source.js:218-235` | read a range stub as its rows and a row stub as its row: fetch them by key, or throw `MissingDataError` |
| x/y catch-up, which compares the text at the inactive replica's frontier | `journal_publish/journal_suffix_keys.js:209-216` | compares the stub rows; copies a stub row as a row; never falls back to a whole-replica copy because of a stub |
| `holdsSameRecords` | `journal_publish/incorporated_source.js:202` | compares hashes where either side holds a stub |
| a cold start's head reads | `retained_shard_reader.js:45-79` | reads the header from a head stub, with no fetch |

Each replica keeps its own Journal stubs; the drop pass drops a range in each
replica whose rows pack to the same bytes, and both stubs name one cache
object. The held summary in `skrynia_sync/peer_reader.js` and
`lacksJournalKey` describe a peer's published state, not local rows, so they
don't change.

## Where the bytes live locally (built, stage 2)

Both replicas point at one shared table, `blobs[sha256] → bytes`, in the same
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
count, no cache folder.

**How a row becomes a stub.** One prewrite hook on the root database sees
every write, whichever sublevel or raw helper makes it, inside the batch it
belongs to. A put to a `values` row of either replica or of the sync staging
namespace whose stored bytes are 4 KiB or more is turned into its stub, and a
put of the row's bytes to `blobs[sha256]` is added to the same batch. So a
stub is never on disk without its blob unless the blob was dropped on
purpose, and a crash leaves at worst a blob nothing names. A copy between
replicas (the catch-up, a whole-replica copy) copies the stub as a row and
shares the blob. A blob holds the row's stored JSON text, so every read of
`values` answers a stub with exactly the value the row held, and code above
the database never sees a stub. A write of a value whose blob was dropped
puts the blob back, because the hook always adds it.

**Merge-node values** (`all_events`, `deleted_entries`) are written like any
other row: one of 4 KiB or more is a stub, so the two replicas share one copy
of the entry list. The database layer doesn't know which node a row belongs
to, and doesn't need to. They are never dropped: the entry save reads them
(section "Saving an entry"), and their current value is not the payload of
any one record, so a lost cache object could not be rebuilt from a record
(fact 4). The drop pass, which runs above the database layer and knows the
node definitions, skips rows of nodes with a merge rule. They stay local and
are part of the floor. The entry list is a few MB for ten thousand entries,
about 300 bytes per entry. Each entry save writes the entry list under a new
hash, so the copy it replaces stays as garbage until the next cleanup, which
runs after every synchronization.

## Head records by reference (built, stages 1 and 1b)

Before stage 1 the retained replay state kept every head record whole, and a
cold start read and kept every head row. Then:

- if a head record could be dropped, every page load would fetch every
  dropped head before the graph opens;
- if it couldn't, the head record kept a second copy of every current value,
  and dropping the `values` row freed nothing.

Stage 1 (`6e127a14`) keeps a header for each head in the retained state and
reads the head's payload only when a step needs it. The header holds what
other code reads from a head without the payload: its id, kind, node,
identifier (read at `local_projection.js:44-50`), authority time (read when
a new head is admitted, `retained.js:297-306`), timestamps and hash.
Projecting the graph reads timestamps and payloads
(`oracle/projection.js:320-342`); sync and reset load the head records they
need after forking (`journal_retained/head_records.js`). Stage 1b
(`0baf1022`) narrows a staged sync to the head rows it publishes.

The commit must never throw `MissingDataError`: it takes the warm retained
copy out of the cache before it writes (`graph_retained_cache.js`, `stage`),
so any error there sends the next commit back to a cold read of every head.
The commit therefore reads only floor rows and headers, and a dropped head
row keeps its header (above), so the cold read needs no fetch either.

This also cut the memory a cold start needs by about the size of all
current values (several MB for ten thousand entries).

## What may be dropped

An item is a `blobs` row, a range of small Journal rows, one large Journal
row, or the contents of a photo or recording. It may be dropped only when
all of these hold:

- **It is synced**, so that losing the cache folder loses nothing:
  - a Journal row, once this device's own published state covers it at the
    database's current version: `authors[A].end` is at or past the row's
    coordinate, and the state's `databaseVersion` is the local one. This
    covers other devices' records too, because a device republishes every
    record it holds (spec 02, "Duplication across devices"). So the test is
    the same for every author, and recovery never depends on another
    device's folder. (Another device's record could also count as synced as
    soon as it was read from vau.place; this one test waits at most one
    publish longer. Coordinator's pick, marked as such.)
  - a value, once every row naming its blob qualifies: the row belongs to a
    replica, not the staging namespace; its node has no merge rule; and the
    node's head record in that replica is synced as above. The drop pass
    finds the rows by the same scan as cleanup (every `values` row is small
    once large ones are stubs).
  - a file's contents, once its manifest is on vau.place (`media-done`,
    spec 05).
- **It is at least 4 KiB**, or it is a range of small rows.
- **It is not in each writer's last range.**
- **The operation that is running did not use it**, and it is not pinned.
- **It was not fetched in the last 24 hours**, even when it is the largest
  item, as long as the protected bytes stay under a quarter of the limit
  (beyond that, the oldest protections lapse first, so browsing many old
  photos in one sitting can't hold the store far over the limit).

**No rule about other devices.** Until Dec 26 a range could be dropped only
once every known device's published state also covered it (spec 11's rule,
with its 30-day bound, decision D22), because sync would otherwise need
records that were only on vau.place in a form that was hard to find. Now
sync reads any old record by key from the cache folder, so that rule is not
a drop condition. No preference is kept beyond the score itself: the records
another device hasn't seen yet are the recent ones, their age term is small,
and the newest range of each writer is never dropped.

## Dropping: upload first, then drop

A drop pass moves items to the cache folder and only then deletes them
locally. The upload happens without any graph lock, so saving an entry waits
only for the short local step at the end.

1. **Pick.** Without a lock, read the access table (below), score every
   candidate and pick from the top until the picked bytes bring the total
   under 90% of the limit. Read each picked item's bytes: a `blobs` row, a
   large Journal row, or a range of small rows packed as above. Its hash is
   its name.
2. **Upload.** For each item, `create R/c/<dev>/<sha256>` (or each chunk)
   with the `G_cache` token. The client checks the acknowledgement against
   the bytes sent (fact 7). Then:
   - `object_exists`: `head` it. The same size and hash means it is already
     there (an earlier pass uploaded it, or the item was dropped, fetched
     back and is being dropped again). A different one means the folder
     holds a damaged object under that name: `delete` it with `ifSha256` set
     to the hash `head` reported, and `create` once more; if that fails,
     skip the item and log it.
   - an unknown outcome (connection lost, malformed reply): `head` it. Found
     with the same size and hash: uploaded. `object_not_found`: `create`
     once more. If `head` can't be answered either, the pass stops here,
     keeps everything local, and the next pass starts again.
   - `grant_quota_exceeded`: see "When things go wrong".

   Every item uploaded in this pass is kept in the pass's upload set, in
   memory, until step 3 has written its stub or the pass has ended. Cache
   cleanup treats the upload set as in use, so a cleanup that runs in
   between (below) can't delete these objects.
3. **Drop.** Take the exclusive ("holiday") lock, the one cleanup and sync
   use, so no pull or entry save runs at the same time. Check each uploaded
   item again: a blob is still in `blobs` and every row naming it still
   qualifies; a range's rows still pack to the same hash; a large row's text
   still has the same hash. Then, in **one local batch**, write each item's
   stub (a range stub, a row stub with its header for a head, or none for a
   blob, whose stubs already exist) and delete its bytes. Release the lock.
   An item that changed meanwhile is skipped; its uploaded object is garbage
   for the next cleanup.

The batch is atomic, so a stub never stands without its bytes being either
local or confirmed on vau.place. Because blobs are shared by hash, the
exclusive lock matters: a commit writing a row whose blob has the same hash
as one being dropped would otherwise lose its bytes. The step holds the lock
only for local reads and one batch.

## What gets dropped, and when

**Order.** Drop the candidate with the largest score first:

```
score = (days since last use + 1) × bytes
```

Ages and sizes only; nothing about what the bytes mean. A photo viewed today
scores about 3 million, the same photo untouched for a month about 90
million, and a 5 KB value untouched for a year about 2 million. So large,
old things go first, a just-used photo is safe for a while, and small text
values go only when nothing larger is left.

**When.** A pass runs when the stored total passes the limit, at most once
every few minutes, and only while vau.place answers. It drops down to 90% of
the limit in one go. The 10% margin means it doesn't run on every write.

**One at a time.** The drop pass and the cache cleanup run one after the
other in one queue in the engine, never together. A second tab never runs
either: the Web Lock `volodyslav-engine` lets only one engine run in a
browser (spec 06), so each cache folder has one writer.

**No sorted index.** The pass reads the access table (one small row per
candidate), scores every candidate and sorts them. On the simulated data
that is thousands to tens of thousands of rows. Sampling 16 candidates at a
time instead cost 10 to 50% more fetches in the simulation, so the full sort
is the default; sampling stays available if the table ever grows too large
to read in one pass.

**Over the limit, and a warning.** Nothing written is ever refused. The
total goes over the limit, and Settings shows a warning naming the reason,
when:

- the browser is offline, so nothing can be uploaded (Lemko's answer);
- the data past the limit is not synced yet;
- one item that must stay (just fetched, or in use) is larger than the room
  left;
- the cache folder is full (below);
- this browser has no cache folder yet (spec 03, "Browsers that joined
  before the cache folder");
- the floor alone passes the limit.

## Media

A photo's or recording's contents are dropped without any upload: once its
manifest is on vau.place, the asset objects of spec 05 are the copy. The
media library keeps the file's entry (name, size, directory listing) and
drops only its contents, so a directory scan sees the same files as before.
Reading the contents of a dropped file throws `MissingDataError`, never "not
found", and the fetch is spec 05's download (`skryniaSync.fetchMissingMedia`,
`skrynia_sync/media.js:100`), which checks each chunk and the whole file.

This changes one line of spec 05 once the limit is built: "This is the
original; it is never treated as cache" holds only until the file is
uploaded. After that, the device that captured a file may drop it like any
other device.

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

## Counting bytes (built, stage 2)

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

**A fetch is a read by key.** For a stub with hash h and size n: `get
R/c/<dev>/<h>`, or each chunk `R/c/<dev>/<h>.<i>` when n is over 4 MiB, then
check that the bytes are n long and hash to h. The client's own check proves
only the transfer (fact 7), so this check is what proves the object. A
dropped file's contents come from its asset objects instead (spec 05). A
value that was fetched is written back as its `blobs` row, in a small batch
of its own taken under the same lock mode a pull uses, so it never meets a
drop pass or a cleanup; adding a blob only makes a stub readable again. A
fetched Journal range or row stays in memory, pinned, for the operation that
asked for it, and is not written back: the operations that read old records
(sync far back, migrations, rebuild) read each once per pass.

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
   Code that wraps errors, such as the unifier's `UnificationReadError`
   (fact 9), either lets it through unwrapped or is only used by batches
   that fetch first (below); a test for each.
5. **Side effects run once.** A restart repeats everything after the last
   committed nested pull. A node marked `hasSideEffects` (calories,
   transcription, `event_audios_list`) must read every input before its
   side effect; calories does today (`wrapper.js:23-24`). Transcription
   reads the audio while the AI call is streaming, so it checks that the
   contents are present (fetching them first) before it calls the AI. Hidden
   reads are declared for every node, so step 1 sees them all the way down
   the tree. A test checks this for every side-effect node.
6. **No livelock.** The drop pass never runs while a pull holds the lock and
   never drops pinned items, so what a restart fetched is there when it runs.
7. **No wasted fetches.** A recompute reads the node's old value first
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
migrations, rebuild-database, reset) fetch what they need before taking the
lock: every stub in the rows they will read whose bytes are not local.

## Saving an entry never needs a dropped value

`POST /entries` (`event_log_storage/transaction.js:150`) reads:

| Read | Where | Can it be dropped? |
| --- | --- | --- |
| config, whole, to apply shortcuts | `event/from_input.js:83` | No: the entry save declares the values it reads, and those are pinned (today only config, a few KB) |
| the entry list, whole, and again in the merge | `transaction.js:161`, `pull.js:88/99`, `merge.js:148-149` | No: merge node |
| the deleted list, on delete or restore only | | No: merge node |
| `valid` of the entry list; `freshness` and `valid` of every dependent the change reaches; occurrence rows of newly stale dependents | invalidation | No: floor |
| at commit: valid sets, Journal state, global version and graph scheme, retained-state metadata, the shards of affected nodes | `graph_state.js:584` | No: floor |
| at commit with a cold retained cache: every shard and every head row | `retained_shard_reader.js:45-79` | No: a dropped head row keeps its header, which is all a cold start keeps (stage 1) |

Invalidation marks dependents stale and reads none of their values. So an
entry save reads only floor rows and headers, works offline, and never waits
for a fetch or for an upload.

## The floor

The floor is what stays whatever the limit: merge-node values, the values
the entry save declares it reads (today config), the graph's bookkeeping
(`freshness`, `valid`, `timestamps`, `global` including the identifier map,
Journal `state`, occurrence and retained-state rows, transport settings),
the stubs themselves (headers of dropped heads included), each writer's last
range, plus inline rows under 4 KiB and unsynced data.

For roughly ten thousand entries it is a few tens of MB, counting the small
rows in both replicas. It grows by about a kilobyte per entry: about 300
bytes for the entry in the entry list, a few hundred bytes in the entry
list's retained proof shard, which keeps every merged change, and the rest
for the rows of new nodes. At about twenty entries a day that is several MB
a year. In the simulation the floor doubled in three years, and a limit under
about 100 MB stops working within a few years for this reason alone.
Settings shows the floor next to the limit and refuses a limit below it.

## Migrations, rebuild and reset

- **A version migration** streams the retained history since #1750, and
  reads kept values through the unifier (fact 9). It reads dropped rows and
  values by key from the cache folder before each pass, without pinning them
  across passes, so a small limit makes it fetch the history once per pass.
  It writes the rewritten rows locally like any other write. The old cache
  objects become garbage for the next cleanup once no replica's stubs name
  them; the next drop pass uploads the new rows under their new hashes.
  So a migration costs, on top of its fetches, an upload of about what is
  dropped again afterwards. In the simulation a migration fetched about 30 to
  70 MB at limits of 200 and 500 MB, and about 150 to 175 MB at 50 MB. It
  waits until the browser is online.
- **rebuild-database** rebuilds values from record payloads and streams the
  same way, fetching dropped ranges by key.
- **Reset** (to another device's state) reads every current value of the
  receiving database today: stage 1b narrowed only sync's reads, not
  reset's. So a reset fetches every dropped current value from the cache
  folder before it takes the lock, then writes the target's rows as usual.
  Narrowing reset like sync is possible later and is not planned.
- **Restore** from an old device folder reads that folder's records from
  vau.place, as today; the restored browser starts with an empty cache
  folder of its own.
- **The first upgrade of a pre-Journal database** never happens in the
  browser, because a browser starts from a join.

## Cleaning up

**Local blobs (built, stage 2).** A `blobs` row that no stub refers to any
more is garbage: a value was replaced, a node was deleted, or a replica was
cleared. Cleanup runs under the exclusive ("holiday") lock, from the browser
runtime after every synchronization: it scans the stubs of both replicas and
of the sync staging namespace (`sublevel_encoding.js:64`) and the rows pinned
in memory (none until fetching exists), then deletes the blobs nobody names
(`stored_bytes_open.js:104-132`). The scan reads only `values` rows, which
are all small once large ones are stubs, and the keys of `blobs`.

**Cache objects (not built).** A cache object that no stub names any more is
garbage too: a dropped value was replaced, a migration rewrote a range, an
upload was never followed by its local drop, or this browser was reset. The
same queue that runs the drop pass runs this cleanup after a sync, at most
once a day, and when the cache folder is full:

1. Under the exclusive lock, build the set of names in use: for every value
   stub, range stub and row stub in `x`, `y` and the sync staging namespace,
   its hash (and `<hash>.<i>` for each chunk of an item over 4 MiB), plus
   every item pinned in memory and every item in the current drop pass's
   upload set. Release the lock. The set stays a superset of the names
   in use until the next drop pass, because only a drop pass writes stubs
   that name cache objects, and the queue runs no drop pass until this
   cleanup ends.
2. `list R/c/<dev>/*` with the `G_cache` token, page by page (`listAll`).
3. For every key not in the set, `delete` it with `ifSha256`: the hash in its
   name, or for a chunk the hash `head` reports. A key that is already gone
   is success.

A cleanup that stops halfway leaves garbage for the next one, never a
missing object, because it deletes only names outside the set. Header stubs
of small heads name no object of their own and add nothing to the set.

## When things go wrong

**The connection drops between upload and drop.** The upload's outcome is
unknown, so the pass asks `head` before it believes either way (step 2). If
it can't ask, it drops nothing and stops; the next pass uploads again, and
`create` answers `object_exists` for whatever did arrive. An object that
arrived but whose local drop never happened is named by no stub; cleanup
deletes it. Nothing local was deleted, so nothing is missing.

**A cache object is missing or damaged** (`get` answers `object_not_found`,
or the bytes don't hash to the name). Everything in the cache folder was
synced, so the browser rebuilds the item from the published Journal, by
itself, with no question to the user:

- a value: read the node's head record (local, or from this device's
  published segments when its row is dropped too), lower its payload as the
  device does when it writes its own value, and check the hash against the
  stub. This is what the value-row test guarantees.
- a range or a large row: read the records from the segments this device's
  published state names for that author (spec 02), and check the hash.

The rebuilt bytes are written back locally (the item is then not dropped),
and the damaged object is replaced at the next drop of that item
(`object_exists` with a different hash, step 2). The user sees nothing but a
slower screen.

If that fails too (the record was rewritten by a later migration, or the
published copy is gone), the item can't come back as it was. The operation
that needed it fails with a message, and Settings offers **Reset this
browser from vau.place**: the local database is cleared and rebuilt from this
device's own published state, the way an absent restore builds one (spec 04,
"Absent restore"), in the same folder and with the same writer. The reset
first publishes and waits for vau.place to confirm, so the published state
holds everything this browser wrote and the writer continues exactly where
its folder ends; offline, it waits. Spec 04 doesn't yet describe a restore
into the device's own folder; until it does, the way back is spec 03's
"Restore" with a new link from an owner device. Saving new entries keeps
working meanwhile, because an entry save reads only the floor.
The message says, in plain words: "Some older data kept on vau.place for
this browser can't be read back. Your entries are safe on vau.place. Reset
this browser to load them again."

**The cache folder reaches its own limit** (`create` refused with
`grant_quota_exceeded`). Run the cache cleanup at once (it keeps everything
uploaded in this pass), and retry that one `create` once. If it is refused
again, stop dropping, keep everything local, go over the local limit, and
warn: "The space this browser may use on vau.place is full." The same code
would come back if `G_app` itself were full, because every ancestor is
checked; spec 03 sizes `G_app` so that the cache caps fit, so the usual
cause is the cache's own cap, and the warning names the cache. The cap is
raised from an owner device (spec 03, "Limits").

**A second tab.** The Web Lock lets only one engine run in a browser; the
other tab offers "Use here" (decision D14). So one cache folder has one
writer at a time, and the queue in that engine runs drop passes and
cleanups one after the other.

**A browser reset from vau.place**, or any other way the same device folder
ends up with a fresh database. Its database holds no stub that names the old
cache objects, so its first cache cleanup deletes them all. Nothing is lost:
they held only synced data.

**A browser whose storage was cleared** and that comes back through
"Restore" or "Join as new" (spec 03) is a new device with its own new cache
folder. The old device's cache folder is cleaned as for a removed device.

**A revoked or lost device.** `revokeGrant` never deletes objects, so its
cache folder stays. It holds only synced data, so it is garbage: the owner
device that removes or restores the device deletes it with the owner token
(list, then delete), as part of device management (spec 03). Until then it
only costs quota. A lost device that still holds `R` can read it, but that
tells it nothing `R` didn't already give it.

**Unsynced data past the limit.** Nothing to upload yet: the browser goes
over the limit and warns until a sync confirms the data.

## Crash points

| Crash during | What is on disk or on vau.place | What happens next |
| --- | --- | --- |
| writing a new row | row and blob together, or neither | nothing to repair |
| an upload | the object, or not, or unknown | step 2 asks `head`; an object with no stub is garbage for cleanup |
| after a confirmed upload, before the local drop | the object, and the bytes still local | the item is still local; the next pass finds the object (`object_exists`, same hash) or cleanup deletes it |
| the local drop batch | stubs written and bytes deleted, or neither | nothing to repair: the object is confirmed before the batch |
| a drop pass meeting a write | can't happen: the batch holds the exclusive lock | |
| a fetch | the stub, no local bytes | the next read fetches again |
| writing back a fetched value | the blob row, or not | either way the stub is readable or fetchable |
| writing access times | some times missing | they read as the item's creation time |
| local blob cleanup | some garbage left | the next cleanup removes it |
| cache cleanup | some garbage left on vau.place | the next cleanup removes it; it never deletes a name in use |
| a migration rewriting dropped rows | the migration's own stages (inactive replica, then a pointer switch) | old cache objects stay named while either replica still has the old stubs, and are garbage after that |
| a publish | the record is not yet marked as published | it can't be dropped until the next publish confirms it |

## Why not the synced Journal

The design before Dec 26 uploaded nothing: a dropped value came back from
the payload of its head record, and a dropped range from the author's
published segments. That needed three things that each held only by care.
The value row had to be exactly the lowered payload on every write path,
because the hash check depended on it. A range stub could name no segment,
because tail segments are merged and collected and migrations rewrite them
(spec 02), so every fetch had to resolve the range through the author's
current published state and hope it still covered the same bytes. And a
range could be dropped only once every known device had seen it (spec 11's
rule and its 30-day bound), or sync would need records it could only find
that way. The cache folder trades those for an upload of what is dropped and
a second copy of it on vau.place: a fetch is one `get` of a name that never
changes, checked by its hash. The synced Journal stays as the way back when a
cache object is lost.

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
and the head records that sync and reset load after forking. (Since stage
1 the retained state no longer keeps a copy of every head record.) A
migration still holds the target graph and the retained replay state, so its
memory grows with history (§22 of the migrations spec). An upgrade rehearsal
before #1750 needed a heap of several hundred MB; #1750 cut the peak at
40,000 records from 134 to 57 MB. A phone tab is the number to measure
first.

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

The simulation counted fetches, not uploads, and was run before Dec 26.
With the cache folder, every byte dropped is uploaded once, and again after
a migration rewrites it, so uploads are about the bytes dropped: of the same
order as the migration fetches above. Photos and audio are never uploaded to
the cache. Fetch counts don't change: a fetch is still one read per dropped
item, now one `get` of at most about 1 MiB for a Journal range instead of one
segment.

These are a model, not a measurement. The first build should log fetches
and drops so the numbers can be checked.

## Trade-offs

- **Speed:** a dropped value costs one `get` of its own bytes, probably 0.1
  to 1 second, outside the lock. A dropped old record costs one `get` of its
  range, at most about 1 MiB. Dropping itself costs uploads, also outside
  the lock; saving an entry waits only for the local drop batch.
- **Offline:** anything dropped is unavailable offline, and nothing is
  dropped offline. Saving entries keeps working, past the limit if it must.
- **Upload:** new. What is dropped is uploaded once (Journal rows and values,
  never media), and again after a migration changes it.
- **Space on vau.place:** dropped Journal rows and values are stored twice
  there, once in the published Journal and once in the cache folder, up to
  the cache cap. `G_app`'s limits grow by the sum of the cache caps (spec
  03). One more grant per device.
- **Concepts:** the stub in its shapes (a value, a Journal range, a large
  Journal row, with a header for a head), the `blobs` table, the
  access-time table, `MissingDataError`, the cache folder and its cleanup.
  The Journal and the graph's rules don't change, and the grant service
  gains nothing: the cache folder uses `create`, `get`, `head`, `delete`
  and `list` as they are.
- **Losing things:** losing the cache folder loses nothing; it costs fetches
  from the published Journal or, at worst, a reset of this browser. Losing
  vau.place's asset objects loses the photos and recordings that every
  device has dropped, as it would have before Dec 26.
- **Floor:** grows with history, mainly through the entry list and its
  retained proof shard.

## Stages

| Stage | What | State |
| --- | --- | --- |
| 1 | head headers in the retained replay state; a cold start keeps headers only | built (`6e127a14`, tests `cd1305d3`) |
| 1b | a staged sync reads only the head rows it publishes | built (`0baf1022`) |
| 2 | the `blobs` table, the byte count, the local blob cleanup after each sync, the `storage` message | built (`533965da`, `febcd6ae`) |
| 3 | `G_cache` for new and already-joined browsers (spec 03); cache keys in `skrynia/layout.js` | not built |
| 4 | the access-time table; the drop pass and the fetch for values; the cache cleanup; the pull loop and its rethrows | not built |
| 5 | range, row and header stubs for the Journal, with every reader in the table above | not built |
| 6 | dropping the contents of uploaded media | not built |
| 7 | Settings: the limit, the floor, the memory setting and the warnings | not built |

Stage 4 can start right after stage 3: value stubs are already in their
final form. Until stage 5, only values and (after stage 6) media can be
dropped.

## What the review of Dec 25 changed

A fresh reviewer read this spec against the code on Dec 25. What changed as
a result (the first point is partly superseded by the cache folder of
Dec 26; its note says how):

- Journal ranges: the stub names a hash of the records instead of a
  segment, which can be merged or rewritten; ranges follow spec 11's rule
  and its 30-day bound; each writer's last range stays; the local readers
  that see ranges are listed. Before, the spec named the wrong readers.
  (Dec 26: the hash and the readers stay; spec 11's rule is no longer a drop
  condition.)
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

- The default cache cap (spec 03 proposes 1 GiB and 100,000 objects per
  browser), and whether removing a device should delete its cache folder at
  once (proposed) or leave it for him to delete.
- Whether to make the entry list's retained proof shard stop growing with
  every merged change. It is more than half of the floor's
  growth. This is a Journal change in the area of #1607, which he left
  for now. Without it, limits under about 100 MB stop working within a few
  years; with it, the floor grows only with the entry list itself.
