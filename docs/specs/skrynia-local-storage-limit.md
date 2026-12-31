# 12. A storage limit for the browser, with vau.place behind it

Status: built on branch `next-waterfall-skrynia`, except what the next
paragraph names as not built; revised 2026-12-26 (section "What changed on
Dec 26", and its list "Changed after the second review") and after the test
round of Dec 27.
Built: head records by reference
and the narrowed sync reads (stages 1 and 1b), the shared `blobs` table, the
byte count and the local blob cleanup (stage 2), the cache folder grant
(stage 3), and, for values, the cache folder client, dropping one value,
fetching it back, rebuilding it from its record and the cache cleanup
(stage 3a), and, for the Journal, range stubs (a
large row being a range of one row), header stubs for heads, dropping a run
of rows, fetching it back, and every local reader of Journal rows reading
through them (stage 3b), pulls and screens that meet a dropped value
fetching it outside the graph lock and starting again (stage 4, the pull
loop), and, for media, dropping a synced file's contents while its entry
stays, a read of them throwing `MissingDataError`, the pull loop and the
assets route fetching them back, and the entry save's declared reads that
are never dropped (stage 6, section "Media", "As built"), and the access
times, the drop pass over values, Journal runs and media, its schedule in
the browser engine, the cache cleanup after syncs and the limit setting
(stage 6a, sections "Access times", "What gets dropped, and when" and
"Cleaning up", each "As built"), and Settings' storage section with the
limit, the floor, the warnings and lost items, the memory setting, a pass
that opens the database once, rebuilding a lost cache item from the
published Journal, and the end-to-end test that empties the cache folder
(stage 6b, sections "Settings", "Memory", "When things go wrong" and "Why
losing the cache folder loses nothing", each "As built"), and migrations
that carry dropped values and dropped Journal ranges as they are, or fetch
them when their codec rewrites records (`migration_source.js`,
`readSourceRow`; section "Migrations, rebuild and reset"). Not built: Reset
this browser from vau.place, and raising a cache cap (section "Stages").
Section "Stages" lists what is built and what is not. Picks are listed in [skrynia-README.md](skrynia-README.md).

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
  synced: for a Journal row, a sealed segment or page that this device
  published covers it; for a value, the record that explains it is
  published; for media, the file itself is already stored there. So losing
  the whole cache folder never loses data; at worst this browser has to be
  reset from vau.place. This rests on a few facts that tests keep true
  (section "Why losing the cache folder loses nothing").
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
  one lets go of the graph lock, fetches, and starts again. Maintenance work
  (sync, migrations, reset, rebuild) already holds the exclusive lock while
  it talks to vau.place, and fetches inside its own pass, one item at a time.
- **What is new:** the stub (for a value, a Journal range, a large Journal
  row, a file's contents), the shared `blobs` table, an access-time table,
  `MissingDataError`, the cache folder with one more grant per browser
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

**Changed after the second review** (a fresh reviewer read the Dec 26
version against the code the same day):

- A Journal row counts as synced only when a **sealed segment or page** this
  device published covers it, never a tail segment, and never the row at an
  author's published end, because the publish reads those rows again
  (fact 10). The publish's readers are now in the readers table, and they
  refuse a stub instead of publishing its text as a record.
- Migrations, reset and the first publish after a migration **fetch inside
  their own pass**, streaming, without pinning, under the exclusive lock
  they already hold; equality is checked by hash. An identity migration
  carries stubs as they are and fetches nothing. What an updated browser
  does offline is stated (it waits, and only when its migration must fetch).
  (Corrected on Dec 27: the carry fetches nothing, but the migration's
  whole-history checks read every record, so every update after Journal
  drops fetches each dropped range once and waits offline; the first
  publish after an identity migration fetches nothing. Section "Migrations,
  rebuild and reset".)
- `G_app` can't be overcommitted: an owner device checks its room before it
  gives or raises a cache cap. Node installs get no `G_cache`. Removal and
  restore revoke `G_cache` and empty the old cache folder, and say what
  happens when that is interrupted (spec 03).
- **Every head has a row or a header stub**, kept by every step that admits
  a head, with a fallback fetch at a cold start.
- The synced test uses the version of **the replica holding the row**, and
  recovery checks published bytes against a known hash before trusting them.
- An item with no access time counts as **first seen at the drop pass**
  instead of reading a time the stub never stored.
- Cache cleanup deletes with the hash `head` reports, so a damaged object
  can be deleted.
- Spec 03's procedures for the cache grant were made consistent with the
  code (five roles today, a token nobody used, credentials that cost quota).
- The claim that losing the cache folder loses nothing now names the facts
  it rests on and the end-to-end test that must pass.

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
   whole value as JSON (`journal/codec.js:110`), and records are never
   compacted. So the Journal holds every past value of every node, while
   `values` holds only the current one.
3. **Everything is held twice.** The browser keeps two replicas, `x` and
   `y` (live and inactive). Each holds its own full `values` and `journal`
   (`buildSchemaStorage`, `database/root_database.js:281`). Since stage 2, large value rows of both
   share one copy in `blobs` (fact 8).
4. **Merge nodes are different.** `all_events` and `deleted_entries` have
   merge rules (`interface/default_graph.js:115`). Their records carry a
   change, never the whole value (`journal/merge_record.js:23`), so their
   current value is not the payload of any one record.
5. **Values are read one at a time, under the graph lock.** A pull reads the
   node's old value before its inputs (`recompute.js:213-216`) while holding the
   "nighttime" mode and a per-node mutex (`locking-design.md`).
6. **A cold start reads every head row, and keeps only its header** (stage
   1). The retained replay state keeps, for each node, the head record
   without its payload plus the record's hash
   (`journal_retained/head_header.js`). A cold start still reads each head
   row whole once, checks its hash and decodes it, in one function,
   `readHeadHeader` (`journal_store/retained_shard_reader.js:55-91`). A
   staged sync reads only the head rows it publishes (stage 1b).
7. **The grant client has the operations this needs** (`skrynia/client.js`):
   `get` and `head` by key with no token (`:138`, `:147`), `create`
   (`:159`), `delete` with an optional `ifSha256` (`:181`) and paged `list`
   (`:191`, `listAll` at `:228`). Every acknowledgement of `create` and
   `get` is checked against the bytes sent or received (`checkedAck`, `:125-131`), which
   proves the transfer, not that the object's name is its hash. A transport
   failure is an unknown outcome (`GrantUnknownOutcomeError`, in `call`, `:83-95`) and
   is never replayed by the client. Each object costs its size plus 512
   bytes and one object against every grant whose scope matches it, and a
   write over any ancestor's limit is refused with `grant_quota_exceeded`
   (`usage` and `checkCapacity`, `skrynia/memory_store_model.js:203-235`).
8. **Large value rows are already stubs locally** (stage 2). In a browser
   database a `values` row of 4 KiB or more is stored as
   `{"stub":1,"sha256":...,"bytes":N}` and its bytes go to the root `blobs`
   sublevel in the same batch (`VALUE_BLOB_THRESHOLD_BYTES` and
   `parseValueStub`, `database/value_blobs.js:34`, `:125-142`; `hookOperation`,
   `database/stored_bytes_hook.js:335-376`). A read answers a stub with its
   blob, and a stub without its blob reads as `MissingDataError`
   (`makeBlobBackedValuesDatabase`, `value_blobs.js:179-215`). Since Dec 27
   the write hook deletes a blob with its last name (`database/stub_index.js`),
   and `collectUnusedBlobs` deletes any it missed, under the exclusive lock
   (`database/stored_bytes_open.js:123`).
9. **Some batch code wraps errors.** The unifier that migrations use wraps
   every read error in `UnificationReadError`
   (`database/unification/core.js`), except `MissingDataError` and
   `NeedsVauPlaceError`, which it lets through (built). It reads the source's
   values through the stub-resolving `get` and the target's row as stored,
   only to compare it by hash where either side is a stub (`equals`,
   `database/unification/db_to_db.js`, built).
10. **Publishing rereads old local records.** A publish reads this device's
    records through `localRecordTexts` and `localRecordText`
    (`skrynia_sync/local_cut.js:117-162`). Besides the new records, it
    rereads (a) the record at each author's last published end, to check
    nothing was rolled back (`publish.js:160`); (b) every record of the
    author's tail segments whenever the tail reaches 32 segments or 1 MiB,
    because the tail is then cut again into sealed segments
    (`skrynia/plan.js:152-157`, `segments.js:18-21`); and (c) after a
    migration, every record of every author that is held as a full row,
    because every segment and page is encoded again (`reencodeLayout`,
    `plan.js`), except a segment covering a dropped row, which is kept as it
    was published (`unchangedDroppedRun`, `local_cut.js`; review of Dec 27). Sealed segments
    and pages are never reread otherwise: paging only lists them
    (`plan.js:115-126`). `localRecordTexts` yields any string
    (`database/types.js:548`, `isJournalText`), and it counts records instead
    of checking their keys, so a hole shows only as the final "not all held
    locally" (`plan.js:102`).
11. **Sync and migrations already run with the database closed.** A
    synchronization closes the graph and its database, then publishes and
    imports while holding the exclusive lock (`internalSynchronizeDatabase`,
    `interface/lifecycle.js:349-400`; `synchronizeSkryniaNoLock`,
    `skrynia_sync/synchronize.js:136`), so it already talks to
    vau.place with no entry save running. A version migration runs inside the
    first graph access after the engine starts, before any graph exists, under
    the same exclusive lock (`internalEnsureInitialized` and
    `internalEnsureInitializedWithMigration`, `interface/lifecycle.js:75`,
    `:206-262`, called
    lazily through `ensureInitialized`); until it finishes, the engine answers
    no request, and if it fails, the next request tries again. (Since Dec 29
    a browser engine runs it only by the starter's explicit decision, before
    it answers anything, and the old build runs while it fails:
    [skrynia-browser-runtime.md](skrynia-browser-runtime.md), "An update is
    one switch". The first try of a new build can still be offline.) Every
    migration in the release lineage today uses the identity codec
    (`interface/lifecycle.js:255`).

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
  its keys; but every device's read grant lists `R/*`, so any device of the
  installation can list the folder and learn the hashes and number of the
  items that browser dropped (spec 02, "Tree"). The objects are copies of
  what the published Journal holds, so they tell a device nothing new.
  vau.place itself sees every read: fetching an item back asks for its key
  (a value or a Journal range from the cache folder, a photo or recording
  whose contents were dropped from its media path, which names its day and
  entry), so vau.place can tell which old items this browser opens and
  when, not only that it holds them (`value_cache/drop_fetch.js`,
  `skrynia_sync/cache_items.js`, `routes/assets.js`). Without a limit those
  items stay local and are never asked for again.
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
  (default 1 GiB and 100,000 objects, spec 03). Every cache object is also
  charged to `G_app`, so a full cache folder stops only drops, never
  publishing, only while `G_app` has room for every cache cap at once; the
  owner device checks that before it gives or raises a cap, and refuses
  otherwise (spec 03, "Limits").
- **Only browsers have one.** A Node install stores everything locally and
  gets no `G_cache` (spec 03).
- **Key length:** `vy/` 3 + 64 + `/c/` 3 + 16 + `/` 1 + 64 + `.99` 3 = 154
  bytes, under the limit of 255.

The cache folder holds only synced data (section "What may be dropped"), so
it is a cache in the strict sense: deleting all of it loses nothing, for the
reasons and under the tests in "Why losing the cache folder loses nothing".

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
built in stage 2 is the final one, and nothing else records the drop: a
value is dropped exactly when a stub names its hash and its `blobs` row is
absent (built, stage 3a, `database/value_blob_rows.js`). The write path
never stores a stub without its blob, and the only delete of a blob a stub
still names is the drop step's, after the upload is confirmed. A blob row
is at least 4 KiB, so the count records its size, and deleting it
subtracts exactly what it held. A stub has exactly these three keys
(`parseValueStub`, `value_blobs.js:125`), and every computed value has a `type`, so the two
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

**A large row is a range of one row.** A Journal row of 4 KiB or more is
never inside a range of several rows: it is dropped alone, as the range
`dropped|<author>|<c>|<c>`, so the handful of big old records from the
upgrade can go without taking their small neighbours with them. (Built this
way in stage 3b, instead of a row stub at the row's own key: one stub shape
for every dropped Journal row means one lookup for readers, and the cache
cleanup finds every Journal stub by reading the `dropped|` keys alone instead
of every record key. A one-row range costs a key, a tab and a newline more in
the cache object.)

**A head keeps its header.** When a dropped row is a node's head record in
either replica, a header stub stays at the row's own key
`record|<author>|<c>`, holding the record's hash and its header (the record
without its payload, exactly as the retained state keeps it, fact 6, in the
text `encodeHeadHeader` writes):

```
{ "stub": 1, "sha256": "<of the record's text>", "header": "<the record with a null payload>" }
```

The record's hash is the stub's `sha256`, because the row's text is the
record's text. So `readHeadHeader` checks the stub's hash against the
shard's hash and takes the header from the stub, and a cold start needs no
fetch. A header stub has no object of its own: its bytes are in the range
stub that covers its coordinate, so it holds no size. When a node gets a new
head, the old head's header stub is simply stale: readers of the range read
the range, and only `readHeadHeader` reads header stubs. Header stubs are
part of the floor, a few hundred bytes for each head in a dropped range.

**Every head has a row or a header stub.** The rule: in either replica, the
record each node's retained state names as its head is at its key either as
the full row or as a header stub. Header stubs written at drop time are not
enough, because a later step can make an older, already dropped record a
node's head:

- a reset keeps the identity of the records it preserves
  (`journal_reset/equivalence.js:13`), so the head it settles on can be an
  old record of another author;
- a migration carries dropped rows as their stubs (section "Migrations,
  rebuild and reset"), heads included;
- the commit and sync's import normally admit records they have just
  written as full rows, which meet the rule by themselves; they check it
  anyway, so that a later change to how heads are chosen can't break the
  rule without a test failing.

So **every step that admits a head** (the commit, sync's import, reset, the
migration, the x/y catch-up) checks whether the new head's row is a stub or
inside a range stub, and if so writes the header stub in the same batch as the
retained-state change. As built (stage 3b) this is one check in the one place
every retained-state change goes through, the shard writer
(`journal_store/retained_shard_writer.js`, `keepHeadHeader`): for every shard
it writes, when the head it names has no row at its key inside a dropped range,
it writes the header stub in the same batch. The header comes from the retained
state itself, which holds every head's header, so nothing is fetched. It looks
among the range stubs first, so a head outside every dropped range costs one
seek there and no read of its record row (commits keep reading no head record).
A Node database never drops a row, so its Journal says so (`keepsEveryRow`,
set from the database's `ValueRows` on its typed Journal and on
`replicaJournalSublevel`), and neither this check nor a reader's search for
the range covering a missing coordinate (`coveringRange`,
`overlapsDroppedRange` in `dropped_rows.js`) seeks at all there; a test
counts the seeks of a Node database's saves and reads
(`journal_node_range_seeks.test.js`). Before, a save of a synced Node
device paid about 17 empty seeks, and a sync's reads of head records one more each.
A header stub whose hash disagrees with the head refuses the batch. The x/y catch-up
copies keys raw and writes no shards of its own; it can only give the inactive
replica heads the active replica holds, and a drop writes header stubs for the
heads of either replica in every replica it drops from, so the rule holds
there too. That argument also needs a head never to become a record that was
dropped before it was a head, and in a catch-up none can: a head is a running
maximum (`admitRetainedHead` in `journal_retained/retained.js`), so a new head
is always a record between the two replicas' frontiers, whose key the catch-up
copies; a step that rebuilds the heads (a migration, a version change) makes
the catch-up copy the whole replica instead. The catch-up
doesn't rest on it alone (review of Dec 27): for every node shard it copies,
when the active replica holds that shard's head only as a header stub and the
inactive replica has nothing at its key, it copies the header stub too, with
its range stub (`withCopiedHeadHeaders` in `journal_publish/catch_up_stubs.js`;
one read of the shard and one of the head's row per copied shard). A test
builds that state by hand. A test drops every range, then runs each of these
steps so that it picks an old head, and checks the invariant in both replicas.

**And a fallback.** If `readHeadHeader` still finds no row and no header
stub at a head's key, it looks for a range stub covering the coordinate,
fetches that range from the cache folder, takes the record from it, and
checks the hash. Then it logs the head as a bug, as an error naming the head
and its node, and writes the head's header stub back at its key, so the next
cold read needs no fetch (`mendHeadHeader` in
`journal_store/retained_shard_reader.js`, built after the test round of
Dec 27; before, it neither logged nor wrote, and only the next full write of
the retained state wrote the stub). So a cold start needs a connection only
in that case, which the rule above should make never happen. It runs only
where fetching is allowed: at the engine's start and in maintenance passes,
which hold the exclusive lock, so the write races with nothing. A commit
never fetches ("Head records by reference"), so a commit whose cold read
meets this fails with `MissingDataError` naming the head's range; the repair
runs at the next cold read inside a maintenance pass, the next
synchronization or the engine's next start (offline, it waits for a
connection; the rule makes this a bug, not a path). Test:
`skrynia_journal_cache.test.js`, "a dropped head keeps a header stub".

**A Journal row is never confused with a stub.** A record always has `id`
and `kind` at its top level; a stub has neither. But both are strings to
every reader that only asks whether a row is text (`isJournalText`,
`database/types.js:548`), so each reader in the table below tells them apart
explicitly, and a stub is never published, copied to a peer or hashed as if it
were a record.

**Each writer's last range stays**, in both replicas, large rows included.
Exactly (stage 3b): a run of writer A's rows may be dropped from a replica
only when it ends below A's last row and below the committed frontier for A
(for the local writer, the greater of its writer head and its frontier) in
both replicas; while one replica holds no row of A, no row of A is dropped
from either. The inactive replica sets no such bound when it is not faithful
(`inactiveReplicaIsFaithful`, the pointer never left it or something wrote
it since), because the next catch-up then copies it whole, stubs included
(`keptLimit`, `journal_cache/eligibility.js`); so a browser whose inactive
replica is still empty, because it never imported a peer, still drops. So every reader that looks only at a writer's end (its
length, its head, its committed frontier, the catch-up's comparison at the
inactive replica's frontier) never meets a stub, whichever replica becomes
active.

**The value row is the record's payload.** For a node without a merge rule,
the row a device writes for its own value holds exactly the bytes of the
record's payload as `JSON.stringify` writes it
(`backend/tests/skrynia_value_row_matches_record.test.js`). Before Dec 26 a
dropped value could only come back this way, so this fact carried the design.
Now a value comes back from the cache folder, and this fact is used only when
a cache object is lost or damaged ("When things go wrong"). The test stays,
because that recovery checks the hash and would fail without it.

**Readers of local Journal rows** must know range and row stubs. The review
of Dec 25 found the first six; the second review of Dec 26 found the
publish's readers (fact 10), which the first list missed. A stub's bytes now
come from the cache folder:

| Reader | Where | With a dropped range or row |
| --- | --- | --- |
| writer lengths from the last record key | `readRetainedLengths`, `journal_store/sublevel_source.js:130` | unaffected, because the last range is never dropped |
| writer head and committed frontier checks | `writer_head.js:40-87`, `retained_source.js:50-58` | unaffected, for the same reason |
| prefix and suffix readers, which refuse holes | `makeSyncJournalSource` and `readerOverRange`, `sublevel_source.js:220`, `:316` | read a range stub as its rows and a row stub as its row: fetch them by key, or throw `MissingDataError` |
| x/y catch-up, which compares the text at the inactive replica's frontier | `keysChangedSince`, `journal_publish/journal_suffix_keys.js:190` | compares the stub rows; copies a stub row as a row, with the range stub covering it (`catch_up_stubs.js`); falls back to a whole-replica copy only for a range it cannot carry, which no drop makes (below) |
| `holdsSameRecords` | `journal_publish/incorporated_source.js:239` | compares hashes where either side holds a stub |
| a cold start's head reads | `readHeadHeader`, `retained_shard_reader.js:55-91` | reads the header from a head stub, with no fetch; falls back to fetching the covering range when a head has no row and no header stub (above) |
| the publish's record reader, one author's records in order | `skrynia_sync/local_cut.js:117-131` (`localRecordTexts`) | checks that each row's key is the coordinate it expects (today it only counts); refuses a row stub, a header stub and a hole with `MissingDataError`, never yields a stub's text as a record; it never fetches, because no publish reads a dropped row (the re-encoding below keeps the segments over them; review of Dec 27), except the re-encoding's fallback below, which reads through the pass's fetcher (`fetchedRecordTexts`, review of Dec 28) |
| the publish's single-record reader | `local_cut.js:141-162` (`localRecordText`) | refuses a stub with `MissingDataError` instead of returning its text; never answers `undefined` for a dropped row, because `undefined` means "rolled back" to its callers (`publish.js:160`, `:220`); a text that starts as a stub and is none (damaged) throws `LocalCutError` (review of Dec 26), as does a header stub no range covers, which `resolvedRecordRows` refuses too (`DroppedRangeError`) instead of yielding its text |
| the rollback check at each author's last published end | `skrynia_sync/publish.js:160` | the row at a published end is never dropped (section "What may be dropped"), so it reads a full row |
| the tail merge, at 32 tail segments or 1 MiB | `skrynia/plan.js:152-157` | reads only rows in tail segments, which are never dropped |
| the re-encoding after a migration | `reencodeLayout` in `plan.js`, called from `planPublish` in `publish.js` | keeps every published segment that covers a dropped row as it is, with no read (`unchangedDroppedRun`), and encodes the others again from full rows; a kept segment beside one whose bytes changed makes it encode every segment again, the kept ones too, reading their dropped rows with the pass's fetcher (`fetchedRecordTexts`; review of Dec 28, before it was refused); an object the confirmed state already names is not uploaded again, nor is a big record's manifest or chunk inside a segment it names or of a record it covers (`isPublishedObject`; section "Migrations, rebuild and reset") |

All of these that read a run of rows go through `resolvedRecordRows`
(`journal_store/dropped_rows.js`). It reads from coordinate 1 even when asked
from 0, and when no range covers a coordinate and no row holds it, it goes on
from the next range or row rather than skipping to the next row, so a writer
whose first records are dropped with no row left at 1 is read from its
first range. Before the test round of Dec 27 it skipped from 0 straight to
the first stored row, so a reader of the whole prefix refused such a Journal
as having a hole at 1: the test round met it after a migration and a drop
pass, and every reset after that refused.

Each replica keeps its own Journal stubs; the drop pass drops a range in each
replica whose rows pack to the same bytes, and both stubs name one cache
object. Rows are packed only when unpacking gives back exactly the same rows
(`packJournalRowsChecked`): a key or text with a newline, or a key with a
tab, which canonical records never hold, is refused rather than dropped. A replica that holds other rows, or not all of them, or is at another
database version, keeps its rows. That is what the x/y catch-up needs: it
reads and copies no row below the inactive replica's frontier, every dropped
run ends below that frontier (above), and a replica that holds a run as rows
stands for the same records as one that holds it as a stub. A sync that
imports a peer's history for the first time stages it into one replica, so
the other holds none of that writer's rows until the next catch-up; nothing
of that writer is dropped until then. The catch-up also carries every range
stub of the active replica that covers a record key it copies, and keeps a
full row the inactive replica holds where the active one holds the same
record only inside a range (`journal_publish/catch_up_stubs.js`); a range
that would overlap another range of the inactive replica, or a header stub
no range covers, makes it copy the whole replica instead. A drop's batch
keeps the inactive replica's `mirror` marker (it changes neither the Journal
it stands for nor its projection), so the next catch-up stays a catch-up and
does not copy the whole replica.

**As built (stage 3b).** Every local reader reads dropped rows through one
module, `journal_store/dropped_rows.js`: the prefix and suffix readers
(`readerOverRange`), `readRetainedRecord`, the cold start's `readHeadHeader`,
`holdsSameRecords` (by the header stub's hash when there is one, else by
reading the range), the publish's `localRecordTexts` (refuses a stub or a
skipped key, never fetches) and
`localRecordText` (`MissingDataError`, never `undefined`, for a dropped row),
and the value drop's synced test, which refuses a value whose record is
dropped. Whether a reader may fetch is decided by whether a maintenance pass
is running: a synchronization, a reset and the engine's start (with its
migrations) run inside `withMaintenanceFetching`
(`skrynia_sync/cache_items.js`), which installs a fetcher for the pass; with
none installed, the same reader throws `MissingDataError` naming the range
stub. Two whole-history steps stage the receiver's whole retained Journal into
the replica they build (`stageRetainedRecords`): the ordinary (not staged)
synchronization path and reset. Until the review of Dec 27 they read it through
these readers, so they fetched every dropped range and wrote it back as full
rows, refilling the device, and the next drop pass cut new ranges and uploaded
them again. Now a browser's receiver is staged from its rows
(`journal_publish/staged_stub_rows.js`): a dropped range travels as its range
stub with the header stubs inside it, naming the same cache object, and a row
the target already holds inside it (a reset's source snapshot holds the same
records) is deleted, because the range stands for the receiver's records there,
as when they are written over it; every other record is decoded, checked
against its key and written as before. Nothing is fetched for that. A range
that would overlap a range stub the target already holds, which no step makes,
is read and written as rows. The heads keep their header stubs, because the
cutover batch writes every retained shard through the shard writer. A Node
receiver keeps every row and is staged as before. The ordinary synchronization
path never runs in a browser: its synchronization imports each peer through the
staged path with no import bound and refuses a state that path cannot read
(`importPeer`, `skrynia_sync/synchronize.js`); it runs for a Node install's Git
checkpoint, which drops nothing. The held summary in `skrynia_sync/peer_reader.js` and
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

**Which blob each row names (built after the test round of Dec 27,
`database/stub_index.js`).** The hook also keeps an index of which hash each
stub row names: `storage/stub|<row key>` holds the hash, written in the batch
that writes the row, and `storage/stubs-indexed` says it was mended (below).
In memory it is shared like the count, with the number of rows naming each
hash. A put or delete of a `values` row moves the row's name; a stub copied
as a row (the replica catch-up, a migration's carry) is a name too. When a
batch takes away the last name of a blob that is stored locally, the hook
deletes that blob in the same batch, at its end, so a batch that names the
blob again later (a delete and a put of the same value) keeps it. A put or
delete outside a batch is a batch to the store too; a range clear deletes the names of the
rows it removes and then the blobs left with none; a failed batch takes its
changes to the index back with the count. So no save leaves a blob nothing
names. The index rows are bookkeeping in `storage` and not counted, about
150 bytes per stub row; in memory it costs about as much per stub row as
the recorded sizes do per large row. The index rows are never trusted on
their own: every open that loads the count (the first open of the database
in a process) checks them against one scan of the `values` rows and mends
what differs, and `storage/stubs-indexed` holds the app version that mended
them last. An index that matches is left as it is, so an open writes
nothing then, and the data's own build opens on a full storage
([skrynia-browser-runtime.md](skrynia-browser-runtime.md), "An update is
one switch"). A wrong index deletes a blob a row still names: the test round
of Dec 27 lost a value that way, on test data, after an index row went
missing and after a stub row was written without one, as an older version
would (a rollback, or the older version's migration); a crash between a range clear and the batch after it
leaves rows in the index that no row backs, which kept their blobs as
garbage. A damaged row that starts with the exact text every stub row is
written with (`{"stub":1,"sha256":"`, `STUB_TEXT_PREFIX` in
`value_blob_rows.js`) but no longer parses as a stub names no blob a parser
can tell, so the scan would drop it from the index and a later delete could
take a blob it still names, even an unsynced value's. When such a row still
shows a whole hash right after that text (64 hex digits, then its closing
quote or the end of the row: a row cut short, as a damaged disk leaves it),
and that hash is known to name a blob, the scan counts the row as naming that
blob: that blob is kept locally and in the cache folder (the drop step refuses
it, the drop pass offers no candidate for it, and the cache cleanup keeps its
object), and every other delete goes on. The scan knows a hash names a blob
when a blob of that hash is stored locally or the row's own index row, written
with the row, names the same hash (a dropped blob); the cache cleanup, which
lists the folder, knows it when the blob is stored locally or the folder holds
its object. A hash that is neither may be the damage itself (64 hex digits
that are not the original hash), and the blob the row named, which nothing
else names, would be deleted locally and in the cache folder (review of
Dec 29), so such a row counts as showing none. The index row of a damaged row
is neither written nor deleted by the scan, as the one witness of what the row
named. When it shows none, it may name any blob, so while a scan knows of such
a row no value's bytes are deleted anywhere (`deletesStopped` in `stub_index.js`).
Neither the write hook nor `collectUnusedBlobs` deletes a blob by its name;
the drop step refuses every value (`deleteLocalBlob` deletes nothing and
answers so, `dropBlob` refuses before it uploads, and the drop pass offers no
value candidate); and the cache cleanup, which scans the stub rows itself,
deletes no cache object while one of them, or a Journal range stub, does not
parse. The open, the pass, the drop step and the cleanup log the rows as an
error, a bug (`damagedStubs` in `stored_bytes.js`, `stubRows` in
`value_blob_rows.js`; review of Dec 27, extended to the drop step and the
cache cleanup in the review of Dec 28, whose test round lost a value's bytes
both locally and from the cache folder that way, on test data). Settings
shows the rows as a warning, in plain words, with a Mend button (section
"Settings"): each entry save keeps the old copy of the entry list while
deletes are stopped, so storage grows until the browser's quota is full and
saves fail, and before the review of Dec 28 only a log line said so. The
mend (`value_cache/mend.js`) writes each damaged row of a replica again from
its node's current value record, read locally or from its dropped range (the
cache folder, or this device's published segments), under the exclusive
lock, after a fresh scan, with nothing new written to a Journal: the row is
put back to what the Journal already says, as a projection rebuild would. The
lock is let go while dropped ranges are fetched, so the write happens only
when the row is still damaged and its node's current value record is still the
one read before (same author and coordinate); otherwise the row is left for
the next mend (review of Dec 29). A row of the synchronization staging
namespace, or of a node with no current value, is left and counted. So is a
row of a node with a merge rule (the entry list `all_events`, the deleted
entries): its value is what its rule makes of every merge record after its
selected `ValueEvent`, not that record's payload, so writing the payload would
put an old value back, the entry list without the entries saved since (review
of Dec 29). Only a replay of the node's whole history rebuilds it, which no one
record does and which in a browser is a reset; the mend counts such rows in
`needsReset`, and Settings says that the entries are in the history and how to
load everything again into this browser (the reset steps under "Lost items").
The value itself is not lost there either: its merge records are in the
Journal, published or about to be. The next scan that finds none lifts it. Nothing else
about a row counts: a value that holds a key named `stub` anywhere is an
ordinary value, since the storage layer knows nothing of value shapes (until
Dec 28 any small row holding the text `"stub":` counted, so such a value
would have stopped every delete for good). The value itself is not lost: its
current record holds it, locally, in a dropped range in the cache folder, or
in this device's published segments, and `volodyslav rebuild-database` writes
its row again from that record
(`skrynia_value_cache_damaged.test.js` does so with the value's row damaged,
its blob dropped, its record's range dropped and every cache object gone). The scan costs about 20 ms for 6,000 `values` rows and 140 ms for
60,000 on Node's Level, on top of reading the index and size rows; an open
of a database another holder in the process keeps open reads nothing. A
check before each delete instead would need such a scan for every delete:
no row records which hash a stub row names except the index itself (stub
rows are too small for a recorded size, and a recorded size holds no hash).
A read that finds a stub whose blob
is gone reads the row again before it treats the value as dropped, up to
three times: a write that replaced the row between the two reads took the
blob with it, and the row read again names the newer value
(`value_blobs.js`, `ROW_REREADS`); `droppedStub` does the same. A fetch of a
dropped value checks, under the exclusive lock, that some row still names
it, before it fetches and again before it writes the blob back
(`fetchBlobWith`, `blobIsNamed`), so a value replaced meanwhile is neither
fetched nor written back as garbage. The test round of Dec 27 had found
every save leaving a copy of the whole entry list behind (10 saves of a
17 MB list: 170 MB of garbage) and, during a drop pass of four minutes, a
counted total of 3.1 GB that was 39 MB after a cleanup
(`database_value_blobs.test.js`, `storage_limit_saves_during_pass.test.js`).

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
hash, and the batch that writes it deletes the copy it replaces (above).
Keeping merge-node values inline instead would leave no garbage behind either,
but each replica would then hold its own copy of the entry list, and the write
hook would have to know which node a row belongs to; the blob keeps one copy
for both replicas, so they stay blobs, and the index keeps them clean. Node
installs keep every value inline either way.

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
identifier (read by `projectLocalRetainedReplay`, `local_projection.js:60-90`), authority time (read when
a new head is admitted, `admitRetainedHead`, `retained.js:319`), timestamps and hash.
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
  - a Journal row of author A, once a **sealed segment or a page** of A in
    this device's own last confirmed layout (the layouts kept with the
    published state, `publish.js:194`) covers its coordinate, and that
    state's `databaseVersion` equals the database version of **the replica
    that holds the row** (`x` and `y` can differ for a while after a
    migration). A tail segment never counts: the publish cuts the tail again
    whenever it grows (fact 10), so its rows are read again. The row at A's
    published end never counts either, because the next publish reads it to
    check for a rollback (`publish.js:160`); that is one row per author.
    This covers other devices' records too, because a device republishes
    every record it holds (spec 02, "Duplication across devices"). So the
    test is the same for every author, and recovery never depends on another
    device's folder. (Another device's record could also count as synced as
    soon as it was read from vau.place; this one test waits at most one
    publish longer. Coordinator's pick, marked as such.)
  - **A browser that synced another device's history** (test round of
    Dec 27). A synchronization publishes before it imports, so until the
    browser's next synchronization its own state named none of the records
    it imported: a browser that had just joined and synced 4,017 entries
    counted 102.7 MB with nothing droppable. Counting a row synced by its
    author's own published state instead was weighed and not chosen: this
    device republishes every author's records, those in its tail are read
    again by its publish, so it would need to fetch rows it dropped to
    publish them byte for byte, and a lost cache object would then be
    rebuilt from another device's folder, which that device may rewrite (a
    migration encodes every segment again) or remove. Instead a browser
    publishes again at the end of a synchronization that imported something
    (`skrynia-journal-sync.md`, "Read peers and import"), so the one test
    holds right after it, for values whose record is another author's too.
    Journal rows of an author the inactive replica does not hold yet wait one
    import more: the run must be below the other replica's last kept row
    (`keptLimit`), and the inactive replica catches up at the next import
    that stages on it (`storage_limit_joined_browser.test.js`).
  - Why the version matters: within one database version, the bytes of the
    record at a coordinate never change, so a sealed segment published at
    that version holds exactly the row's bytes. A migration may change them,
    and then the published copy at the old version is no copy of the new
    row. (An identity migration doesn't change them, which is why it may
    carry stubs into the new version's replica; see "Migrations, rebuild and
    reset".) The recovery path does not rely on this alone: it trusts
    published bytes only after they hash to the stub's hash ("When things go
    wrong").
  - a value, once every row naming its blob qualifies: the row belongs to a
    replica, not the staging namespace; its node has no merge rule; and the
    node's head record in that replica is published: the confirmed state's
    `authors[A].end` is at or past it, at that replica's database version.
    Here a tail segment counts, because a value is never reread by the
    publish; only its recovery reads the record, through whatever layout is
    published then. The drop pass
    finds the rows by the same scan as cleanup (every `values` row is small
    once large ones are stubs).
  - As built (stage 3a, `value_cache/synced.js`), the node's head record in
    a replica is its current value record, found through that replica's
    occurrence index, and the identifier comes from that replica's own
    identifier map. The test is also stricter than the spec's by one check:
    the record's payload, lowered into a row as the device writes its own
    value, must hash to the blob's hash. That checks, before each drop, the
    fact recovery rests on (fact 1 of "Why losing the cache folder loses
    nothing") instead of trusting the test that keeps it true. A blob no row
    names is refused: it is garbage for the local cleanup.
  - **A value whose record is dropped** (built after the drive of Dec 26,
    `value_cache/dropped_record.js`). The pass drops old Journal ranges too,
    so a value's record is often dropped first, as a header stub inside a
    range. Until then such a value was refused ("holds no current value
    record"), so large values stayed local for good (about 12 MB in the
    drive) and passes stopped with `nothing-left`. Such a value is as
    recoverable as one whose record is stored: recovery reads the range back
    from the cache folder or the published segments and lowers the record
    (stage 6b). So it may be dropped, after the same check done without the
    range: the header stub keeps the record without its payload and the hash
    of its stored text, so the record is rebuilt from the header and the
    blob's own bytes; it must hash to the header stub's hash (which the
    range's drop checked against the stored text), and its lowered payload
    to the blob's hash. A dropped record with no header stub, or a header
    stub no range covers, keeps the value local. A test drops every Journal
    run first, then every value, reads all back, and reads them back again
    with the values' own cache objects gone, so recovery rebuilds them from
    the records in dropped ranges (`storage_limit_dropped_records.test.js`).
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
2. **Upload.** For each item, `head R/c/<dev>/<sha256>` (or each chunk)
   first: the same size and hash means the folder holds it already (the
   item was dropped before, fetched back or written back by a reset, and is
   being dropped again), and nothing is sent (review of Dec 28; before, the
   bytes went out again and the create was refused). A `head` that gets no
   answer stops the pass with `cache-unreachable` before any byte of the
   body is sent (review of Dec 28: before, a folder that did not answer was
   sent one item, 45 to 79 KB, at every pass while it was down). Otherwise
   `create` it with the `G_cache` token. The client checks the
   acknowledgement against the bytes sent (fact 7). Then:
   - `object_exists`: `head` it. The same size and hash means it is already
     there (another pass uploaded it meanwhile). A different one means the folder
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
   stub (a range stub, with a header stub for every row that is a head, or
   none for a blob, whose stubs already exist) and delete its bytes. Release the lock.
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
- data that must stay for now, because it was fetched back in the last day,
  is larger than the room left: the last pass left it out and without it the
  total would fit (`recently-opened`, `overReasons` in `report.js`; an item in
  use is refused by its drop step and counted in `refused`, and is shown as
  `nothing-left`);
- a pass reached its estimate but the total it measured afterwards is still
  over the limit, because saves wrote meanwhile or a drop freed less than
  counted (`again-soon`): the next pass runs 30 seconds later;
- the cache folder is full (below);
- this browser has no cache folder yet (spec 03, "Browsers that joined
  before the cache folder");
- the floor alone passes the limit.

**As built (stage 6a, `storage_limit/`).** `runDropPass(capabilities,
{ limitBytes, keptLocal })` does nothing when the counted total
(`storedBytesUsage`, files included) is at or under the limit. Otherwise:

- **Why it can't drop.** Offline (`grantTransport.reachable()` false), not
  joined, or no cache folder: nothing is dropped, and the result's `stopped`
  says `offline`, `not-joined` or `no-cache-folder`.
- **Candidates** (`candidates.js`), gathered in one pass of each kind: every
  blob stored locally that some row names, except blobs a row of which is in
  the staging namespace or belongs to a node `keptLocal` keeps (one scan of
  the value stubs, `valueRowsByBlob`, and one identifier map per replica);
  every run `journalDropCandidates` offers; every media file whose contents
  are stored and whose `media-done` marker is set. Whether a value is synced
  is left to `dropBlob`, which checks it in score order, so a pass checks only
  as many values as it tries. The access table is read in the same locked
  step as the values.
- **Order** (`order.js`): the score above; candidates fetched back in the
  last 24 hours are left out, newest first, each while it still fits in a
  quarter of the limit (so the oldest protections lapse first, and one too
  large for what is left lapses alone, without ending the protection of
  older ones that still fit); a pinned
  value is skipped when its turn comes, and a pinned file's contents are
  refused by `dropMediaContents`. Ties go by item name, so the order is the
  same every time.
- **Dropping.** Highest score first, each through its kind's own step
  (`dropBlob`, `dropJournalRange`, `dropMediaContents`), which checks under
  the exclusive lock, uploads with no lock held and checks again before its
  batch. The pass counts the bytes each drop freed off its estimate (for a
  Journal run both replicas hold, only the copies the drop replaced, since
  a replica that changed meanwhile keeps its rows) and stops at 90% of the
  limit; at the end it deletes the blobs no value names (the safety net of
  "Cleaning up") and measures the total again (`finish`). A
  refused candidate is counted and skipped; an upload the cache folder can't
  settle under its name (`CacheUploadError`) is logged and skipped.
- **When the cache folder fails.** An upload with no answer, or one
  vau.place answers `busy` until the client's retries run out, or `internal`,
  stops the pass with `cache-unreachable`, since it may succeed later
  (`isTemporaryRefusal`, `skrynia/errors.js`; `isUnreachableError`). A full
  folder (`grant_quota_exceeded`, wrapped or not) runs the cache cleanup and
  tries the same item once more; still full, the pass stops with
  `cache-full`. An object a step reads that is not there (`object_not_found`)
  keeps that item, logged, and the pass goes on. Any other refusal from
  vau.place (the cache token revoked or expired, or not covering the key)
  stops the pass with `cache-refused`, which Settings shows as "vau.place no
  longer lets this browser use its space there". Reading an item back
  classifies the same way: busy or failing past the retries says the item
  needs vau.place (`NeedsVauPlaceError`, 503 on the assets route), and a
  missing cache object goes to the recovery from the published Journal.
  Test: `storage_limit_pass_faults.test.js`.
- **The transport store during a pass.** The pass keeps this browser's
  transport store open from its first upload to its end, with no lock held
  while it uploads, so a synchronization, a reset or a pull's fetch may open
  the store meanwhile. In a browser each engine could open its own IndexedDB
  connection anyway; inside one engine every holder shares one connection,
  which closes with its last holder (`openTransportStore`,
  `skrynia_sync/transport.js`), so a Level database that opens only once,
  as Node's does in the tests, never sees a second open. Every write to the
  store is one `put`, `del` or `batch`, so holders see each other's writes
  whole. Test: a pull and a synchronization during a pass's upload
  (`storage_limit_pass_faults.test.js`).
- **The result:** `{ limitBytes, before, after, dropped: { value, journal,
  media } (count and bytes each), refused, protectedBytes, stopped }`, where
  `stopped` is `nothing-left` when every candidate was tried and the total is
  still over the limit, and `again-soon` when the pass stopped at its
  estimate and the total measured after it is still over the limit (before
  the test round of Dec 27 both said `nothing-left`, which Settings shows as
  "everything that can be moved has been moved").
- **Reaching the database.** A pass opens the live database once, at its
  first step, and keeps it open for every step (`passDatabaseAccess` in
  `browser_storage.js`); a step that finds the stored replica pointer or the
  active replica's fingerprint moved since (another instance's
  synchronization or reset, `matchesStoredActiveReplica`) opens it again.
  Given `access: openDatabaseAccess(capabilities, db)`, it uses one already
  open instead. Either way each step takes the exclusive lock. The pass opens
  the transport store once too, and every step takes it
  (`withJoinedTransport`), and it scans the value stubs and loads each
  replica's identifier map once (`value_cache/blob_index.js`), again only
  after a write to a `values` row or a replica's `global` row since (a
  counter the write hook keeps). Before stage 6b each value drop reopened
  the database twice and the transport once, and scanned every value row
  twice. A test counts the opens and the scans (stage 6b,
  `storage_limit_pass_opens.test.js`).
- **One queue.** Passes and `runCacheCleanup` share one mutex.

**Scheduling** (`schedule.js`, wired in `frontend/src/engine/worker.js`): a
pass runs after every synchronization and on a tick every minute, only when
the total is over the limit, and at most once every five minutes, or 30
seconds after a pass that stopped with `again-soon` (`AGAIN_SOON_MILLIS`). A pass asked
for while one runs is that pass, and its caller gets its result (built after
the drive of Dec 26): before, the
tick and a synchronization's end could both start one, and the second, finding
nothing left to do, replaced the first in what Settings showed ("moved
nothing" right after a pass that moved 139 items). Its steps
take the exclusive lock, so a pass never runs inside an entry save or a pull,
and an entry save that comes while a step holds the lock waits for it. The
limit is a file `storage-limit` in the working directory (default 200 MB);
the worker answers a `storage-limit` message, which sets it when the message
carries `limitBytes` and answers the limit set, and its `storage` answer
includes the limit. Settings' storage section uses both (section
"Settings").

## Media

A photo's or recording's contents are dropped without any upload: once its
manifest is on vau.place, the asset objects of spec 05 are the copy. The
media library keeps the file's entry (name, size, directory listing) and
drops only its contents, so a directory scan sees the same files as before.
Reading the contents of a dropped file throws `MissingDataError`, never "not
found", and the fetch is spec 05's download (`skryniaSync.fetchMissingMedia`,
`skrynia_sync/media.js:205`), which checks each chunk and the whole file.

Spec 05 says so too: a captured file is the only copy until its manifest is
on vau.place, and never dropped before; after that, the device that captured
it may drop its contents like any other device. A kept download (spec 05,
"Download and cache") is the same: its manifest is on vau.place by
definition, so it may be dropped and fetched back like a captured file.

**As built (stage 6).** Nothing is uploaded and no cache object is made:

- **Where the marker lives.** In the file's own entry in the browser's
  virtual file system (`browser/virtual_fs.js`): `dropContents` deletes the
  contents row and, in the same batch, rewrites the entry with
  `dropped: { sha256, source }`, the hash of the contents and the manifest's
  key on vau.place. Name, size and time stay, so `stat`, `readdir`, a
  directory scan and the entry's asset list see the same file. The media
  library of a browser (`browser/media_library.js`, installed by the host)
  exposes it as `dropContents`, `droppedContents`, `restoreContents` and
  `storedFileBytes`; a Node installation's library has none of them and
  keeps every file whole.
- **When.** `valueCache.dropMediaContents(path)` refuses a file whose
  `media-done` marker is not in the transport store (written after the
  manifest's `create` succeeded, or after a checked download), a file that
  is not on this device or is dropped already, and contents an operation has
  pinned (by their hash). Since the review of Dec 26 it also reads the
  manifest (one small `get`) and drops only contents whose hash is the one
  the manifest names, since the marker says only that a manifest exists and
  the file could have been written since; a missing or malformed manifest is
  a refusal, no answer stops the pass as `cache-unreachable`. A manifest
  whose bytes are not even JSON (damaged on vau.place) is malformed too
  (`MediaIntegrityError`, `skrynia/media.js`), so that file stays and is
  logged and the pass goes on with its next item; before, the parse error
  stopped every pass at that file. The step runs under the exclusive lock, and the
  file system refuses it if the entry changed while the contents were read
  and hashed. The drop pass (stage 6a) is its caller.
- **Reading.** A read of the contents throws `MissingDataError` with item
  `media`, the file's path as its key and the contents' hash. The class now
  lives in `backend/src/missing_data`, because the file system and the file
  reader capability, which wraps every other read error in `ReaderError`,
  pass it too. A Node file system never throws it.
- **Fetching.** The pull loop fetches item `media` like a value: its source's
  `fetchMedia` calls `skryniaSync.fetchDroppedMedia` (spec 05's download,
  each chunk and the whole file checked), checks the bytes against the hash
  in the entry, writes them back into the same entry (`restoreContents`,
  which checks size and hash again and keeps the time), pins the hash and
  starts again. Offline it gives up at once with `NeedsVauPlaceError`, as
  for a value. Transcription's read before the AI call
  (`confirmAudioContents`) is what meets the error, so a dropped recording
  is fetched before the call and the AI is called once.
- **One way back** (stage 6a). The pull loop and the assets route bring
  contents back through one function, `valueCache.fetchMediaContents`: the
  download runs with no lock held and the contents' hash pinned, the write
  back runs under the exclusive lock, and the fetch is recorded as an access
  time, so the next passes leave the file alone for a day (within a quarter
  of the limit). `skryniaSync.downloadDroppedMedia` only downloads and checks;
  `fetchMissingMedia` leaves dropped contents alone.
- **Element requests.** The service worker hands an `<img>` or `<audio>`
  request to the engine as before (spec 05). The assets route fetches a
  dropped file back from vau.place before it serves it, and records every
  request of a media file as a use; offline, or when
  vau.place doesn't answer, it answers 503 with `needsVauPlace`, and the
  entry page shows "Needs vau.place" in place of the photo or player and
  loads it again when the browser comes back online, when the page is shown
  again, and on a timer (5 seconds, then twice as long each time, up to 5
  minutes), because vau.place can be unreachable while the browser counts
  itself online (`frontend/src/online_retry.js`, also used by the entry page
  and Search for an entry list that needs vau.place). The page asks the URL
  once more only to learn why the element failed; when it answers now, the
  body is not read and the element loads again, once, by itself
  (`frontend/src/EntryDetail/AssetMedia.jsx`). Another failure of a dropped
  file's fetch answers 502.
- **A publish** skips a dropped file in its upload of pending media: only a
  file already in the store is ever dropped.

## Access times

- **Kept in memory.** A read records "used now" in an in-memory map from
  item to time. The read itself does nothing else.
- **Written out cheaply.** The map's changes go to disk in the next write
  batch that happens anyway (an entry save, a sync), or after five idle
  minutes, and on `pagehide` as a best effort. A write batch already in the
  database layer carries them; no extra round trip.
- **An item with no time.** Nothing stored with an item holds a time: a
  value stub has exactly three keys (`parseValueStub`, `value_blobs.js:125`), a blob holds only
  the row's text, and range and row stubs hold only a hash and a size. So
  when the drop pass meets a candidate with no row in the access table (it
  is new since the last write-out, or the table is new), it writes "first
  seen now" for it into the table, in the access-time write-out, and scores
  it as used now. Coordinator's pick, marked as such: it works the same for
  all four kinds of item without reading any content (Lemko's "generic"
  rule), changes no stored format, and errs toward keeping an item one more
  pass rather than dropping something just used. The other times at hand
  were worse: a head header's `modifiedAt` exists only for values and says
  when the value changed, not when it was read; a record's own time exists
  only for Journal rows and needs the record read.
- **After a crash.** Times not yet written are lost, so an item used just
  before a crash keeps its older time and may be dropped and fetched once
  more. Items used since startup are protected by the in-memory map.
- **Why this is enough.** In the simulation, losing every access time (only
  creation times kept) changed the bytes fetched by about 2% under the
  size-aware score, against four times as much under pure least recently
  used. Size carries most of the decision.

**As built (stage 6a, `database/access_times.js`).**

- **Resolution.** A day: a row holds the day of the last use, in whole days
  since the epoch, so an item used again the same day is not written again.
  The time an item was last fetched back is kept in milliseconds, in a row
  of its own, because its protection lasts 24 hours.
- **Where.** Rows of the root `storage` sublevel, `storage/used|<item>` and
  `storage/fetched|<item>`, which the byte count leaves out. Items are named
  `v|<sha256>` (a value blob), `j|<writer>|<first coordinate>` (a Journal
  run) and `m|<month>/<day>/<event>/<file>` (a file's contents).
- **In memory.** One set of times per engine, kept with the Level capability
  the host makes once, so it outlives every open and close of the database
  and is lost only when the engine stops. A read adds the item to a set and
  takes no clock; the write-out dates it.
- **What counts as a use.** A read of a value row that resolves to its blob,
  a fetch of a value or of a file's contents, and an element request of a
  media file. Transcription's read of a recording is a fetch when the
  recording is dropped and no use otherwise. Reads of Journal rows are not
  recorded: only maintenance passes, the cold start and the publish read
  them, so recording would mark the whole Journal used at every migration; a
  Journal run's time is the day the drop pass first saw it, which for rows
  that are only appended is close to their age.
- **Written out** with the next write batch of the database (the write hook
  appends them to it, and puts them back if the batch fails), after five
  idle minutes by the engine's tick, and on `pagehide` as a best effort (the
  page sends `write-out-access-times`).
- **The table stays small.** Each pass writes "first seen today" for the
  candidates with no row and forgets the rows of items that are no
  candidates any more and were not used since the engine started.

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
  deleting one subtracts exactly what it held. Writing or deleting a
  smaller row subtracts nothing, and the drift bound grows by that key's
  bytes plus 1 KiB, whether the row was there before or not: the hook can't
  tell a new row from a replaced one without reading it. So the total is
  never below what is stored, and never more than the drift bound above it.
  The real gap is the size of the small rows replaced, a few hundred bytes
  for each node a save touches; the bound grows by about 1 KiB for every
  small row written, a new Journal record included. A Journal
  drop or restore reads every row it replaces, so its batch tells the hook
  those sizes (`PRIOR_ROW_BYTES`, built in stage 3b): it subtracts exactly
  what it freed, and the drift bound does not grow.
- **Clears.** The hook doesn't see a range clear, so a clear counts its
  range first, with a recount marker set until the total is written again.
- **Failed writes.** Every write the hook counts, a `put` or `del` (which
  the store turns into a batch while a hook is installed), a batch, and the
  bookkeeping batches a clear, a recount or the index write
  (`writeCounted`, `stored_bytes_hook.js`), is counted into its own delta,
  which is taken back in memory when the store refuses the write, with the
  recount marker left for the next open. Before the test round of Dec 27 a
  bookkeeping batch that failed after a clear (the blobs left with no name)
  left the count in memory short by those blobs until the next open.
- **Recounts.** A full count reads every row. It runs when a database opens
  with no total, with the marker left (a crash in a clear, or a failed
  batch), or with the drift bound past the larger of 16 MiB and a twentieth
  of the total (`driftCallsForRecount`, `stored_bytes.js`);
  and after a cleanup that finds the bound past that. Otherwise an open
  reads the total and the recorded sizes, a few thousand rows. Before the
  engine's tick, the end of a sync and a drop pass read the total, they
  recount only when the recount could change what they decide: when the
  total is past the limit (for a pass, also past its target of 90% of it)
  and the total less the drift bound is not (`tidyBeforeCounting`,
  `recountCouldDecide`, `browser_storage.js`). So garbage counted by the
  drift never starts a pass, and ordinary saves and syncs far under the limit
  never recount, however much the bound grows; it then waits for the bound
  of an open above. The storage report also recounts when the drift bound is
  past 2% of the limit, because the floor it shows counts all of it.
- **Files count too (built, stage 6).** The limit applies to one number:
  `browserStorage.storedBytesUsage` adds to the database's count the bytes
  of every file's contents the browser's virtual file system stores (photos
  and recordings, the log, the release name), and reports both parts
  (`databaseBytes`, `fileBytes`). The file system keeps every entry's size
  in memory, so this costs no read; dropped contents count nothing, so
  dropping a file brings the total down by its size.
- **Where it shows.** The engine worker answers a `storage` message with the
  storage report (section "Settings") and with `navigator.storage.estimate()`,
  which reports what the browser charges the whole site, including IndexedDB
  overhead and space not yet reclaimed. Settings shows both; how far apart
  they get is still to be measured on a real browser. Since stage 6b the
  floor is the total less what may be dropped now and what is not sent yet,
  so it counts merge-node values and leaves out old Journal ranges.

## Fetching without holding the graph lock

**A fetch is a read by key.** For a stub with hash h and size n: `get
R/c/<dev>/<h>`, or each chunk `R/c/<dev>/<h>.<i>` when n is over 4 MiB, then
check that the bytes are n long and hash to h. The client's own check proves
only the transfer (fact 7), so this check is what proves the object. A
dropped file's contents come from its asset objects instead (spec 05). A
value that was fetched is written back as its `blobs` row, in a small batch
of its own taken under the same lock mode a pull uses, so it never meets a
drop pass or a cleanup; adding a blob only makes a stub readable again. (As
built in stage 3a, `fetchBlob` takes the exclusive lock for that batch,
which is stricter and what it can take from outside the graph.) A
fetched Journal range or row is not written back. A pull or a screen keeps
what it fetched in memory, pinned, until it is done; a maintenance pass
(below) keeps only the range it is reading.

A pull never waits for the network while it holds the lock.

1. **Before the lock:** the pull looks at the stubs it can see without
   computing anything: the node's own row, its declared inputs' rows, and
   declared hidden reads (calories reads the ontology through
   `getOntologyDuringPull`, `individual/calories/wrapper.js:23`; that read
   gets declared). It fetches those and pins them in memory.
2. **Under the lock, a stub read throws** `MissingDataError`, naming what to
   fetch. Nothing is half written: the pull's changes live in its in-memory
   overlay until it commits (`withTransaction`, `graph_state.js:577`), and the locks are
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
   it: transcription around `instantiate` (`transcription/compute.js:115`) and
   `event_audios_list`, which returns an empty list when the scan fails
   (`event_audios_list/compute.js:68-86`). Otherwise a dropped file would
   commit a wrong value, and the Journal would publish it to every device.
   Code that wraps errors, such as the unifier's `UnificationReadError`
   (fact 9), lets it through unwrapped, so that a maintenance pass that
   meets one sees it as what it is; a test for each.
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
   (`recompute.js:213-216`), even when the computor ignores it (calories,
   `wrapper.js:18`). An old value that is a stub is not fetched for that:
   where the old value is only compared with the new one, the stub's hash is
   compared with the new row's hash. To check when building: every use of
   the old value.

**As built (stage 4, the pull loop).** One module, `missing_data.js`, holds the
loop, `withMissingDataRestarts`, and it runs in three places: around each
top-level pull (`pull.js`, `pullTopLevel`, so `pull` and `pullUserValue`),
around `getValue` (`inspection.js`), and around every operation of the
interface (`interface/graph_access.js`, `withGraph`), which covers the reads
the interface makes with no lock of the graph's own, such as
`unsafeGetValue` for a user-set node's default. Each runs outside every graph
lock and inside `withGraph`, so the graph stays open while it fetches. The
graph gets its `MissingDataSource` when it is created: a browser database's
is `valueCache.makeMissingDataSource` (it fetches with `fetchBlobInto`, which
is `fetchBlob` on the database the graph already holds, writing the blob row
under the exclusive lock, one fetch at a time, and pins with `pinCacheItem`);
a Node database has none, and the loop runs the operation once. Details as
built:

- **Restarts.** A restart that meets an item this operation has already
  fetched stops with `MissingDataRestartsError`; so do 50 restarts. What it
  fetched stays pinned until the operation returns or fails.
- **Offline.** The grant transport says whether the network is known to be
  down (`GrantTransport.reachable`, `navigator.onLine` in a browser; Node has
  no such flag). When it is, the loop gives up at once with
  `NeedsVauPlaceError` ("This needs vau.place: ..."), fetching nothing. A
  fetch whose grant call got no answer (`GrantUnknownOutcomeError`,
  `GrantTransportError`) is the same error. Any other failure of a fetch, such
  as `CacheItemLostError`, passes through as it is.
- **A dropped Journal row passes through.** `MissingDataError` says what
  it stands for (`item`: `value` or `journal`). The loop fetches values only:
  a fetched Journal range is not written back, and the readers inside a pull
  consult no pins, so a restart could not use it. A pull meets one only in the
  case this spec calls a bug (a commit's cold read of a head with neither a
  row nor a header stub), and that error reaches the caller.
- **Step 1, the walk.** Before the dome, `pull_prefetch.js` walks from the
  pulled node down through every node that is not up to date, and fetches
  each dropped row the pull will read: an up-to-date node's own row, a hidden
  read's row, and the old value of a node whose computor may use it in any
  way. Hidden reads are declared on the node definition (`NodeDef.hiddenReads`,
  nodes of no arguments, checked when the schema is compiled); `calories(e)`
  declares `ontology`. Offline the walk is skipped.
- **Step 7, the old value.** The graph cannot tell how a computor uses its
  old value, so the definition says so (`NodeDef.oldValueUse`). `ignored`: the
  computor is always given none, so nothing is fetched for it. `compared`: the
  computor uses it only to return Unchanged exactly when its new value would
  be stored as the same text; when its row is dropped it is given none, and
  the pull counts the result as Unchanged when its stored text hashes to the
  stub's hash (`storedValueHash`). Absent: the old value is read as before,
  and a dropped one is fetched. Whatever the declaration, a node answered
  from the cache (all its inputs still validate it) needs its own value, and
  that read fetches it. In the default graph `event(e)` is `compared`;
  `basic_context(e)` compares its events in any order, which is not the
  stored text, so it declares nothing; the nodes whose computors never look
  at the old value are `ignored`.
- **Step 4, catches.** `transcription/compute.js` and
  `event_audios_list/compute.js` rethrow `MissingDataError`. Nothing else in
  the graph, interface or individual code catches around a read: merge's
  three-attempt loop has no catch, and the pull's transaction and locks are
  released in `finally`. A test runs every node of the default graph with side
  effects against a read that throws it, and fails when a new node with side
  effects is added without such a check.
- **Step 5, side effects.** Calories reads its input and its hidden read
  before the AI call. Transcription confirms the audio's contents are present
  before it calls the AI (`confirmAudioContents`): on a browser installation
  it reads the file once first, where stage 6 makes a dropped file's read
  throw `MissingDataError`; a Node installation keeps every file whole and
  reads nothing more. `event_audios_list` only scans the directory.
- **Screens.** `GET /entries` and `GET /entries/:id` answer a
  `NeedsVauPlaceError` with 503 and `needsVauPlace: true`; the entry list and
  the entry page show a short message and ask again when the browser comes
  back online (`frontend/src/online_retry.js`). Every other route that can
  read a dropped value answers it the same way, never with 500
  (`answerNeedsVauPlace` in `routes/needs_vau_place.js`): the entry's assets
  list, its additional properties (one property that needs vau.place still
  gives the message under `errors` beside the others, as before; a read before
  them answers 503), deleting and restoring an entry, saving
  one, the config and the ontology (read and saved), the diary summary, and,
  through the error handler every route falls through to
  (`routeErrorHandler`), the graph inspection routes. The review of Dec 28
  found `GET /entries/:id/assets` answering 500 "Internal server error"
  while it needed vau.place (`needs_vau_place_routes_all.test.js`).
- **A cost.** A node answered from the cache still pulls its inputs first,
  as before, so an up-to-date input whose row is dropped is fetched even when
  only the cache answer is used.

**Reads outside a pull** (the interface's queries through `unsafeGetValue`,
`domain_queries.js:164`, for screens) meet the same error. The query layer
catches it, fetches outside the lock, and asks again; a screen offline says
it needs vau.place. A read inside a pull, such as `getOntologyDuringPull`,
lets the error reach the pull loop.

**Maintenance passes fetch inside the pass.** Sync (with its publish),
the replica catch-up, migrations, rebuild-database and reset already run
under the exclusive lock with the graph closed, and sync already talks to
vau.place there (fact 11). The rule "no network under the lock" is for
pulls, whose lock entry saves and screens also need; it does not apply to
these, which keep entry saves waiting today already.
So a maintenance pass fetches what it meets, when it meets it, inside its
own pass:

- **Streaming.** It reads old rows in key order. When it reaches a range or
  row stub, it fetches that one item, uses its rows, and lets go of them
  before the next. It pins nothing and holds at most one range (about
  1 MiB) or one large row at a time, so #1750's streaming of migrations
  stays as it is. Fetching "before the lock" and pinning, as this spec said
  before, would have held the whole dropped Journal in memory.
- **Each range once per pass** (built after the drive of Dec 26,
  `journal_store/fetched_ranges.js`). Some readers look records up one at a
  time by coordinate instead of streaming (a migration's record lookups,
  `readRetainedRecord`; the publish's `holdsText`). Each such lookup fetched
  the whole range again: the first start of an updated build fetched about
  3,500 objects, about 145 MB, for a cache folder of about 12 MB, and
  answered nothing for about 37 s. Now the rows of every range a pass
  fetched are kept for that pass, keyed by its fetcher, so they go when the
  pass ends. They are bounded by a share of the memory setting (a quarter,
  1 to 32 MB, section "Memory"), the least recently used range first out,
  and a range larger than that is not kept. That keeps memory bounded, which
  restoring the ranges locally and dropping them again would not (it would
  write them back past the limit and upload nothing new). A failed fetch is
  not kept. A test counts the gets of a migration over many dropped ranges:
  each range at most once (`storage_limit_migration.test.js`).
- **Equality by hash.** Where a pass only needs to know whether two rows
  are equal (the unifier's `equals` on the target's value,
  `db_to_db.js:245`; the catch-up's comparison at the frontier;
  `holdsSameRecords`), it compares the stub's hash with the hash of the
  other row's stored text, and fetches nothing. The unifier's adapter reads
  the target side raw for this, not through the resolving `get`.
- **Offline.** A pass that meets a stub with no connection fails with
  `MissingDataError` and changes nothing: each of them already stages its
  work and commits it at the end (the inactive replica and a pointer switch,
  or one batch). The next start or sync tries again.

**As built (version migrations).** The engine's start runs the migration
inside two fetchers: `withMaintenanceFetching` for dropped Journal ranges and
`valueCache.withMaintenanceValueFetching` (`value_cache/pass_fetch.js`) for
dropped values (`interface/lifecycle.js`). A value read inside the pass whose
blob is dropped (`value_blobs.js`, through `database/value_item_fetcher.js`) is
read from the cache folder by its hash, checked, used and let go of; it is
neither written back nor pinned, and a missing or damaged cache object is rebuilt
from the value's record as outside a pass. The unifier passes
`MissingDataError` and `NeedsVauPlaceError` through unwrapped
(`unification/core.js`, `passesUnwrapped` in `missing_data/index.js`), reads the
target's value row as stored (`getRow`), and compares a stub with another row by
hash (`db_to_db.js`, `storeSameText`). With no connection (the grant transport
says the network is down, or a fetch got no answer) both fetchers fail with
`NeedsVauPlaceError`, before the cutover, so the old replica stays in use; the
routes answer it with 503 and `needsVauPlace`, and the screens show their
"needs vau.place" message until the next request after the browser is online
runs the migration again. Tests: `storage_limit_migration.test.js`,
`unification_missing_data.test.js`.

## Saving an entry never needs a dropped value

`POST /entries` (`event_log_storage/transaction.js:150`) reads:

| Read | Where | Can it be dropped? |
| --- | --- | --- |
| config, whole, to apply shortcuts | `event/from_input.js:83` | No: the entry save declares the values it reads, and those are kept on the device by rule, never offered to a drop pass (`keptLocalOf`, `value_cache/synced.js`; today only config, a few KB) |
| the entry list, whole, and again in the merge | `transaction.js:161`, `pull.js:88/99`, `merge.js:148-149` | No: merge node |
| the deleted list, on delete or restore only | | No: merge node |
| `valid` of the entry list; `freshness` and `valid` of every dependent the change reaches; occurrence rows of newly stale dependents | invalidation | No: floor |
| at commit: valid sets, Journal state, global version and graph scheme, retained-state metadata, the shards of affected nodes | `withTransaction`, `graph_state.js:577` | No: floor |
| at commit with a cold retained cache: every shard and every head row | `readHeadHeader`, `retained_shard_reader.js:55-91` | No: a dropped head row keeps its header, which is all a cold start keeps (stage 1) |

Invalidation marks dependents stale and reads none of their values. So an
entry save reads only floor rows and headers, works offline, and never waits
for a fetch or for an upload.

As built (stage 4), a test drops every value of a default-graph browser
database but the merge nodes', and saves an entry's reads and writes offline
with a source that records fetches: none is asked for and nothing throws
(`backend/tests/missing_data_entry_save.test.js`).

As built (stage 6), the entry save declares what it reads besides the merge
nodes: `ENTRY_SAVE_READS` in `backend/src/entry.js`, today only `config`.
The value drop's synced test takes the values that stay on the device as a
rule, `valueCache.keptLocalOf(mergeOf, ENTRY_SAVE_READS)`, and refuses a
blob any row of which belongs to a merge node or to a declared read, so
neither the drop step nor the drop pass names a node. A test saves a config
of more than 4 KiB, drops everything that rule lets go, and saves an entry
offline; without the declaration the same config is dropped and an offline
read of it says it needs vau.place
(`backend/tests/missing_data_entry_save_config.test.js`).

## The floor

The floor is what stays whatever the limit: merge-node values, the values
the entry save declares it reads (today config), the graph's bookkeeping
(`freshness`, `valid`, `timestamps`, `global` including the identifier map,
Journal `state`, occurrence and retained-state rows, transport settings),
the stubs themselves (headers of dropped heads included), each writer's last
range, the rows in this device's published tail segments (at most about
1 MiB per author) and the row at each author's published end, plus inline
rows under 4 KiB and unsynced data.

**What the count holds (built after the drive of Dec 26).** The floor
Settings shows is the counted total less what a pass may drop now and what is
not on vau.place yet, so it is only as right as those two:

- **Garbage** is not counted: the blobs no value names any more are deleted
  before the report counts and before a pass counts (section "Cleaning up").
  Before, they made the floor and the smallest limit jump with every entry
  save, and a pass ran for room that garbage took.
- **Both replicas' Journal rows are candidates.** A run both replicas hold
  alike is one candidate whose bytes are both copies, since one drop frees
  both; a run only one replica holds as rows is a candidate of its own; a
  replica at another version than the published one proposes nothing, since
  it may drop nothing (`journal_cache/candidates.js`). Before, only the
  active replica's runs were proposed, at one copy's bytes, so the floor
  counted the other copy as staying. The catch-up rules are unchanged: each
  replica drops only what `eligibility.js` lets it drop, below its own last
  kept row and committed frontier.
- **After a version migration** a browser clears the replica the migration
  left (`cutOverMigration`, `migration_checkpoint.js`): it stays at the old version, so no drop may
  free its rows, and the next staged synchronization replaces it whole
  anyway (`replica_catch_up.js`). In the drive it held a second copy of
  everything, about 7 MB, and the smallest limit rose above the person's
  limit with only `floor` as the reason. A Node database keeps it. If the
  cut-over stops after the pointer moved and before the old replica is
  cleared, that replica stays at the old version, which until the next
  publish is still the published one; a replica at another version than
  the active replica therefore proposes and drops nothing either
  (`eligibility.js`, `candidates.js`). Its rows also name the values it
  held, at a version no published state names, so while it stays no value
  it shares may be dropped (`value_cache/synced.js`), and a test drive saw
  storage stay about four times higher through later synchronizations,
  which replaced it only when a peer had new records. So the next start of
  the engine finishes the cut-over: under the exclusive lock, a browser
  database at the running version clears an inactive replica that holds
  rows and is no faithful mirror (`replica_mirror.js`), at whichever
  version (`clearReplicaLeftByCutOver`, `migration_checkpoint.js`): also
  the half-built copy of a migration killed before its switch, which in
  its first phase is still at the old version. Nothing is lost, since a
  staged synchronization makes such a replica a whole copy anyway. Tests:
  `storage_limit_migration_cutover_crash.test.js` (a crash at each write
  after the pointer moved), `browser_engine_open_leftover.test.js` (a
  kill before it).

When the floor is above 90% of the limit, Settings says in plain words what
must stay (the newest part of the history, the bookkeeping, what the app
needs offline), that none of it can be moved to vau.place, and the smallest
limit to set.

For roughly ten thousand entries it is a few tens of MB, counting the small
rows in both replicas. It grows by about a kilobyte per entry: about 300
bytes for the entry in the entry list, a few hundred bytes in the entry
list's retained proof shard, which keeps every merged change, and the rest
for the rows of new nodes. At about twenty entries a day that is several MB
a year. In the simulation the floor doubled in three years, and a limit under
about 100 MB stops working within a few years for this reason alone.
Settings shows the floor next to the limit and refuses a limit below it.

**Long entries (measured after the test round of Dec 27).** The kilobyte per
entry holds for short entries. The floor grows with each entry's text, because
the text is in it several times: twice in the entry list (`original` and
`input`), which is a merge-node value and stays, and again in the entry list's
retained proof shard of each replica, which keeps every merged change, the
whole entry each time. A Node-side run of the default graph with 400 entries,
50 of them of 12,000 characters, synced and then dropped until nothing was
left, kept 2.85 MB: the entry list's blob 1.32 MB and the retained shards
1.45 MB (one replica held them then), the other 0.1 MB being stubs and
bookkeeping; about 55 KB, or 4.6 times its text, per long entry. With both
replicas holding the shard that is about 6 to 7 times the text, so the test
round's 500 entries of 12,000 characters (and 300 deleted and restored
entries, each a merged change of the whole entry twice) account for most of
the 23 KB per entry its writing browser kept. That is the design, not a row
the pass fails to offer: in the run every row left was the entry list's
value, a retained shard, a stub or small bookkeeping. Keeping the shard's
merged changes by reference, or folding old changes, would cut it, but it
changes the retained state's format, so it is left to Lemko.

## Migrations, rebuild and reset

- **A version migration** builds its target in the inactive replica, under
  the exclusive lock, and switches the replica pointer at the end (fact 11).
  It streams the retained history since #1750, and reads kept values
  through the unifier (fact 9). With dropped data it works like this:
  - **History, identity codec.** (Built, stage 3b: a codec that declares no
    transform says so, `preservesRecordText`, and the carry copies range and
    header stubs as they are.)
    Every migration in the release lineage
    today uses the identity codec (`interface/lifecycle.js:255`), which
    leaves every record's text as it was. The carry then copies a range
    stub, a row stub or a header stub as it is, with no fetch: the bytes it
    stands for are unchanged, so the same cache object still holds them,
    and no new upload is needed. A test checks, for the identity codec, that
    a carried row's text equals its source row's text, which is what makes
    copying the stub correct.
  - **History, any other codec.** (Built, `migration_journal_dropped.js`.)
    The carry fetches each dropped range or
    row inside its pass, one at a time, rewrites its records and writes them
    as full rows, and writes neither the range stub nor the header stubs inside
    it; a header stub that no dropped range covers is refused. They are new bytes, not yet published at the new version,
    so they stay local until the first publish at that version confirms
    them; the store may go over the limit until then, and Settings says why.
    The old cache objects become garbage once no replica's stubs name them.
    So an update with such a codec needs vau.place once: offline it can't
    start (the fetch fails before the cutover and leaves the old replica as
    it was), and the page says "This update needs vau.place once, which
    cannot be reached now. It starts again once this browser is online."
    (`interface/update_wording.js`, a `NeedsVauPlaceError` with those words). It
    starts at the next open that is online.
  - **Values.** (Built, `migration_source.js`.) Under a codec that keeps
    every record's text (`preservesRecordText`), a value the migration keeps
    or invalidates, on a node with no merge rule, is carried as its stub,
    whether or not its blob is stored, so a
    dropped one stays dropped and is not fetched. The unifier compares the
    target's value by hash (section "Fetching ...", maintenance passes), and
    so does the verification (`migration_verification.js`), which compares a
    stub with the hash of the replayed payload's JSON. Any other codec rewrites
    every value it transports, so it reads each one whole and fetches a dropped
    one inside the pass, once. A
    value the migration's callback reads to transform is fetched inside the
    pass. Today's callback only keeps, invalidates or deletes ordinary nodes,
    and reads only the merge nodes' values, which are never dropped
    (`incremental_graph/migration.js:158-198`), so it fetches no value.
  - **Heads.** A carried head that is a stub gets its header stub in the
    target too (the invariant in "The stub").
  - **The first publish after it** re-encodes every segment and page
    (fact 10), except a segment that covers a dropped row, which it keeps
    as it was published without reading it (`unchangedDroppedRun` in
    `skrynia_sync/local_cut.js`, `reencodeLayout` in `skrynia/plan.js`;
    review of Dec 27). That is exact: a row is dropped only once a sealed
    segment or page published at its replica's version covers it, nothing
    is published at the new version before this publish, and only a codec
    that keeps every record's text carries a dropped row as a stub; a codec
    that rewrites records writes every dropped row it carries as a full row
    (above), so there the publish finds no stub and encodes everything. A
    kept segment beside one whose bytes changed can only come from a build
    that encodes segments otherwise (a test pins the encoding,
    `skrynia_plan.test.js`); the publish then encodes every segment again,
    the kept ones too, reading their dropped rows with the pass's fetcher
    from the cache folder or the published Journal (`fetchedRecordTexts`),
    and with no connection it fails with "This needs vau.place" and runs
    again at the next synchronization. Until the review of Dec 28 it was
    refused, and every later synchronization of that browser would have
    failed the same way. The pages over kept segments encode to the bytes
    they had, and an object the confirmed state already names is not
    uploaded again. Neither is a big record's manifest or chunk (a record
    over 4 MiB) when the segment holding it is one the state names, or,
    outside the re-encoding, when the state covers its record
    (`isPublishedObject` in `plan.js`): before Dec 28 every device, Node
    included, uploaded every big record again after every update, because
    those objects are not in the layout's names. So after an identity
    migration the publish fetches nothing and uploads only what is new.
    The published state and objects are the same bytes either way. Before
    the review of Dec 27, it fetched every dropped range again to produce
    bytes vau.place already held, a second download of the dropped Journal
    after the migration's own.
  - **Its whole-history scans fetch.** The carry fetches nothing, but a
    migration then reads the target's whole Journal several times: the
    allocator witness scan and the merge folds (`migration_journal.js`,
    `migration_merge.js`), the repair (`migration_repair.js`) and the
    verification (`migration_verification.js`). Each reads a dropped range
    from the cache folder when it reaches it, one range at a time; the pass
    keeps the ranges it fetched up to its memory share (section "Fetching
    ...", "Each range once per pass"), so a migration after drops fetches
    each dropped range about once, more only when the dropped Journal is
    larger than that share. (This
    spec said before that an identity migration fetches nothing; it is true of
    the carry only.) The database version is the app version
    (`backend/src/version.js`), so every release runs a migration, and every
    update of a browser that has dropped Journal ranges fetches them once.
    **Why they are not avoided** (review of Dec 27): the checks need every
    record's contents, not only its hash. The verification replays the
    target's whole history and compares each replayed head's payload with the
    graph (§22 step 5); the merge folds need every merge record's change; the
    repair rebuilds the retained summary from every record; the witness scan
    needs the writer-state records. Keeping those records out of drops, the
    way heads keep a header, would keep most of what dropping frees: the large
    old records are the upgrade's head values and merge restatements of the
    whole entry list. Skipping the checks for carried rows would mean trusting
    the source replica's summary instead of replaying the target, which holds
    only when the target schema derives the same summary (the same graph
    scheme and merge rules), a second kind of migration that this spec does
    not add without Lemko's word (section "Lemko's to decide").
  - **Offline.** A migration of a database with no dropped Journal rows
    fetches nothing, so it runs offline exactly as today. A migration that
    does need a fetch and has no connection fails with `NeedsVauPlaceError`
    (built; a `MissingDataError` wrapped in it)
    before its cutover, so the old replica is untouched. Since Dec 29 the
    old build keeps running meanwhile (Lemko's rule: an update is one atomic
    operation, [skrynia-browser-runtime.md](skrynia-browser-runtime.md), "An
    update is one switch"): the new build is downloaded beside the old one,
    and at each start the starter first asks the new build's engine to
    migrate from the old version. With vau.place out of reach it stays away
    and says why, and the old build opens the data and saves entries as
    usual; the next start tries again. Before such a migration the engine
    asks vau.place one small question with a five-second limit when the data
    holds a dropped Journal range or a dropped value, so an offline start
    doesn't run most of a migration first. Settings says that an update waits and why it hasn't
    started. Until Dec 29 the new build replaced the old one at once and
    served nothing until it could reach vau.place (the coordinator's pick of
    Dec 26, now gone). The update's own words in the routes' 503 answer
    (`update_wording.js`, `routes/needs_vau_place.js`) stay, but in the
    browser no request starts a migration any more. Tests run it
    (`storage_limit_migration.test.js`,
    "offline under the identity codec, after Journal drops", and
    `browser_engine_open.test.js`).

  In the simulation (before Dec 26, when every migration rewrote the
  history) a migration fetched about 30 to 70 MB at limits of 200 and
  500 MB, and about 150 to 175 MB at 50 MB; with the identity codec that is
  now the migration's whole-history checks' fetch, once, and the first
  publish after it fetches nothing.
- **rebuild-database** rebuilds values from record payloads and streams the
  same way, fetching dropped ranges by key.
- **Reset** (to another device's state) reads every current value of the
  receiving database today: stage 1b narrowed only sync's reads, not
  reset's. So a reset reads them one at a time inside its pass, under the
  exclusive lock: it compares by hash where it only needs equality, and
  fetches a dropped value where it needs the value itself, then writes the
  target's rows as usual. A head it settles on gets its header stub (the
  invariant in "The stub").
  Narrowing reset like sync is possible later and is not planned.
  The receiver's retained Journal goes into the replica the reset builds
  with its dropped ranges as stubs (section "Readers of local Journal rows",
  "As built"), so a reset fetches only the rows and values it reads and
  leaves the Journal about as small as it was. In the test
  (`storage_limit_reset.test.js`) a browser whose Journal holds 0.70 MB with
  12 dropped ranges keeps 0.70 MB and its 12 ranges, and fetches 7 cache
  items; before the review of Dec 27 the same reset wrote 1.35 MB of full
  rows back, as with no limit, and fetched all 12 ranges. The values it
  writes are the projection's, so a dropped value it lowers is written back
  whole. Since the review of Dec 28 (whose test round saw a browser's stored
  total go from 8.0 to 42.3 MB in one reset, and the next drop passes send
  about 26.6 MB of bytes the cache folder held already) the reset notes,
  before it writes, which node had which value dropped, and after its last
  publish it drops again every value it wrote back whose rows all belong to
  nodes that had those very bytes dropped (`skrynia_sync/reset_drops.js`):
  such a node was droppable then and is synced again now. The cache folder
  is asked for the bytes first (a `head`, or an upload if it lost them) and
  only then the local row is deleted, under the lock the reset holds; a
  value whose upload fails stays local for the next drop pass. A reset that
  fails before it moves the replica pointer (no connection, a crash of a
  write) has written such values into the inactive replica, and their local
  rows are deleted again at once, with no request: that is the state before
  the attempt (in the harness of Dec 28 every reset that filled the store
  back was a retry after a failed attempt). A reset that fails after its
  cutover (a crash of its last publish's local write, or of the deletes
  themselves) leaves them stored: until its last publish is confirmed they
  may not be dropped, and its retry cannot tell them from values that were
  never dropped. The next drop pass drops them, sending no
  bytes the cache folder holds (a throwaway test that crashed a reset at one
  write and retried it: the two crash points before the cutover left no
  value stored, the two after it about 1.25 MB). In the test
  above the browser stores 1.40 MB before the reset and 1.46 MB after it
  (2.74 MB before this change, 4.03 MB with no limit). A drop pass
  sends no bytes the cache folder holds already (section "Dropping"). A
  dropped range the reset reads and cannot fetch for want of a connection
  fails it with "This needs vau.place ..." (`withResetCacheFetching` in
  `skrynia_sync/cache_items.js`), as in every other maintenance pass; until
  Dec 28 it failed with the transport's own words.
- **Restore** from an old device folder reads that folder's records from
  vau.place, as today; the restored browser starts with an empty cache
  folder of its own.
- **The first upgrade of a pre-Journal database** never happens in the
  browser, because a browser starts from a join.

## Cleaning up

**Local blobs (built, stage 2; deleted with their last name since Dec 27).**
A `blobs` row that no stub refers to any more is garbage: a value was
replaced, a node was deleted, or a replica was cleared. The write hook
deletes such a blob in the batch that takes its last name away (section
"Where the bytes live locally", "Which blob each row names"), so none is left
by a save, a sync or a clear. The full cleanup stays as a safety net, for
blobs a version without the index left and for any the index missed: under
the exclusive ("holiday") lock it scans the stubs of both replicas and of the
sync staging namespace (`SYNC_STAGING_SUBLEVEL_NAME`, `sublevel_encoding.js`),
mends the index from that scan, then deletes the blobs nobody names
(`collectUnusedBlobs`, `stored_bytes_open.js`), and the caller logs what it
deleted or mended. The scan reads only `values` rows, which are all small
once large ones are stubs, and the keys of `blobs`.

It also runs on the engine's tick and at a synchronization's end, at most
once an hour (`GARBAGE_INTERVAL_MILLIS`, `storage_limit/schedule.js`); at
the start of every drop pass, and before a pass is started whenever the
total is over the limit; and before every storage report. Each time it
holds the exclusive lock, and it scans only when some `values` row or a
replica's `global` row was written since it last ran
(`collectUnusedBlobsIfWritten`, the write hook's value-index count), so a
quiet engine scans nothing. The scan reads every `values` row, which is why
it does not run on every tick after a save. A drop pass also runs it when it
ends, before it measures the total it reports (`finish`, `drop_pass.js`).
Before Dec 27 each entry save left the entry list it replaced as garbage
(161 MB in a test drive when nothing collected it, 3.1 GB counted during one
drop pass in the test round of Dec 27), because the hook could not see which
hash a row it overwrote or deleted named without reading it; the index now
tells it.

The tick and a synchronization's end don't open the database at all when
this process wrote nothing since the count was last read
(`knownStoredBytesUsage` in `browser_storage.js`): the write hook counts
every batch and clear the process commits (`storedWriteCount`), and every
count read is kept with that number. After a write, the tick opens the
database once to read the count, and goes on to collect garbage and
measure again only when that count is over the limit, so garbage alone
never starts a pass that "moved nothing" and holds off the next one for
five minutes; a pass that finds the total under the limit is not shown.
The storage report checks every value candidate under one hold of the
exclusive lock.

**Cache objects (built for value stubs, stage 3a, `value_cache/cleanup.js`;
run by the engine since stage 6a, after a successful synchronization at most
once a day, and inside a drop pass when the cache folder is full).** A cache object that no stub names any more is
garbage too: a dropped value was replaced, a migration rewrote a range, an
upload was never followed by its local drop, or this browser was reset. The
same queue that runs the drop pass runs this cleanup after a sync, at most
once a day, and when the cache folder is full:

1. Under the exclusive lock, build the set of names in use: for every value
   stub in `x`, `y` and the sync staging namespace, and every range stub in
   `x` and `y` (stage 3b),
   its hash (and `<hash>.<i>` for each chunk of an item over 4 MiB), plus
   every item pinned in memory and every item in the current drop pass's
   upload set. Release the lock. The set stays a superset of the names
   in use until the next drop pass, because only a drop pass writes stubs
   that name new cache objects (a migration's carry and the x/y catch-up
   only copy stubs whose names are already in use), and the queue runs no
   drop pass until this cleanup ends.
2. `list R/c/<dev>/*` with the `G_cache` token, page by page (`listAll`).
3. For every key not in the set, `head` it and `delete` it with `ifSha256`
   set to the hash `head` reported, for every key alike. The hash in the
   name would not do: a damaged object's bytes don't hash to its name, so a
   delete conditioned on the name would be refused and the damaged object
   would stay forever. A key that is already gone (at `head` or at
   `delete`) is success; a delete refused because the hash no longer
   matches means the object changed between the two calls, which only this
   device can do, and is left for the next cleanup.

A cleanup that stops halfway leaves garbage for the next one, never a
missing object, because it deletes only names outside the set. Header stubs
of small heads name no object of their own and add nothing to the set. When
step 1 meets a value row that starts like a stub and does not parse, or a
range stub that does not parse, it deletes nothing and logs the rows as a bug:
such a row may name any object, and that object may be the last copy of its
bytes (review of Dec 28).

## When things go wrong

**The connection drops between upload and drop.** The upload's outcome is
unknown, so the pass asks `head` before it believes either way (step 2). If
it can't ask, it drops nothing and stops; the next pass uploads again, and
`create` answers `object_exists` for whatever did arrive. An object that
arrived but whose local drop never happened is named by no stub when it is
a Journal range or row, and cleanup deletes it; a value's stub exists
whether or not it is dropped, so the object stays named and the next drop
reuses it. Nothing local was deleted, so nothing is missing.

**A cache object is missing or damaged** (`get` answers `object_not_found`,
or the bytes don't hash to the name). Everything in the cache folder was
synced, so the browser rebuilds the item from the published Journal, by
itself, with no question to the user:

- a value: read the node's head record (local, or from this device's
  published segments when its row is dropped too), lower its payload as the
  device does when it writes its own value, and check the hash against the
  stub. This is what the value-row test guarantees. As built
  (`value_cache/recovery.js`, `recordSourcesOf` and
  `rebuildBlobFromSources`), the record is found through each replica's
  occurrence index; a stored record is read locally, and one whose row is
  dropped is read from its range through the cache folder's fetcher, which
  falls back to this device's published segments when the range's own cache
  object is gone too (`skrynia_sync/cache_items.js`, `makeCacheItemFetcher`;
  next item).
- a range or a large row: read the records from the segments this device's
  current published state names for that author (spec 02), find each one by
  its coordinate, and check the hash. As built (stage 6b,
  `skrynia_sync/published_records.js`): the cache folder's fetcher
  (`skrynia_sync/cache_items.js`), which every reader of dropped rows and
  `fetchJournalRange` use, is told the range's writer and coordinates; when
  the cache object is missing or damaged it reads each record of the range
  through the reader sync uses for a peer, from the state this device has
  last confirmed (read from the transport store at that moment, so a
  publish earlier in the same pass is seen), packs them as the drop did, and
  trusts them only when they hash to the range stub's hash. A failure to
  reach vau.place passes through and is not taken for a lost item.
- a value whose record is in a dropped range (stage 6b,
  `value_cache/recovery.js`): where the record is is read under the
  exclusive lock, the range is read with no lock held, from the cache folder
  or, when that object is gone too, from the published segments as above,
  and the value is trusted when its lowered payload hashes to the stub.

Published bytes are trusted only after a check, never because of where they
were found. A record read from a segment must hash to what the local side
already knows of it: for a large row, the row stub's `sha256`; for a head,
the retained shard's hash; for the record at an author's published end, the
state's `endSha`. A range is trusted when the rows read pack to bytes that
hash to the range stub's `sha256`. A value is trusted when the lowered payload
hashes to the value stub's `sha256`. A published state at another database
version than the replica holding the stub may hold other bytes at the same
coordinates (section "What may be dropped"); the check then fails, and the
item counts as lost, below.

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
this browser can't be read back. Settings, under Storage, says whether
anything saved here is not on vau.place yet, and how to load everything
again." As built (stage 3a, and for Journal ranges stage 6b), `fetchBlob`
and the cache folder's Journal fetcher throw `CacheItemLostError` with that
message, and the transport store keeps the item under `cache-lost/<sha256>`
(`skrynia_sync/lost_items.js`, `lostItems`) until it comes back. Settings
shows how many items are lost and whether the entries are safe: only when
nothing is unsent does it say that everything this browser saved is on
vau.place; otherwise it says how much is not there yet, and to keep the
browser open and online until a sync sends it. When this device's Journal
writer state can't be read, nobody can tell what is unsent: the count is
then unknown, never 0 (`journal_cache/unsent.js` answers `undefined`, the
report's `unsentKnown` is false), and Settings says plainly that it could
not tell whether everything is on vau.place, under the counts and in this
warning, and never says that the entries are safe (review of Dec 27). A
Journal with no writer state yet has written nothing, and counts as 0. Since
Reset this browser from vau.place is not built, it gives the steps that work
today (`ConfigPage/storage_words.js`): wait until it says that everything
this browser saved is on vau.place; on another
owner device, make a restore link that continues this browser (spec 03,
"Restore"); clear this site's data in this browser; open the link here.
Making the link freezes this browser, so anything saved here after it is
lost. A browser can't make a restore link for itself, so with a single
owner device the way is to add a second owner device first.

**The cache folder reaches its own limit** (`create` refused with
`grant_quota_exceeded`). Run the cache cleanup at once (it keeps everything
uploaded in this pass), and retry that one `create` once. If it is refused
again, stop dropping, keep everything local, go over the local limit, and
warn: "The space this browser may use on vau.place is full." The same code
would come back if `G_app` itself were full, because every ancestor is
checked; an owner device gives or raises a cache cap only when `G_app` has
room for every cap at once (spec 03, "Limits"), so the usual cause is the
cache's own cap, and the warning names the cache. The cap is to be raised
from an owner device (spec 03, "Limits"); that is not built yet, so Settings
says the space is full, that what is left stays on this device, and that
giving a browser more space is not built yet. (If `G_app` were overcommitted anyway, for example by two
owner devices raising caps at the same moment, a publish would meet the
same refusal; spec 03 says how the Devices page notices.)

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
cache folder stays, and stays charged to `G_app`. It holds only synced data,
so it is garbage: the owner device that removes or restores the device
empties it with the owner token (list, then `head` and delete each key), as
the last step of the removal or restore (spec 03). If that is interrupted
(the tab closed, the connection lost), the device is marked removed in
`R/admin/<dev>` before the emptying starts, so any owner device's Devices
page shows it as "removed, cache not yet emptied" and finishes it the next
time it is open; meanwhile the folder only costs quota, which the room check
for new caps counts. A lost device that still holds `R` can read it, but
that tells it nothing `R` didn't already give it.

**Unsynced data past the limit.** Nothing to upload yet: the browser goes
over the limit and warns until a sync confirms the data.

## Crash points

| Crash during | What is on disk or on vau.place | What happens next |
| --- | --- | --- |
| writing a new row | row and blob together, or neither | nothing to repair |
| an upload | the object, or not, or unknown | step 2 asks `head`; an object with no stub is garbage for cleanup (a value's stub always names its object, which the next drop reuses) |
| after a confirmed upload, before the local drop | the object, and the bytes still local | the item is still local; the next pass finds the object (`object_exists`, same hash) or, once no stub names it, cleanup deletes it |
| the local drop batch | stubs written and bytes deleted, or neither | nothing to repair: the object is confirmed before the batch |
| a drop pass meeting a write | can't happen: the batch holds the exclusive lock | |
| a fetch | the stub, no local bytes | the next read fetches again |
| writing back a fetched value | the blob row, or not | either way the stub is readable or fetchable |
| writing access times | some times missing | the item keeps its older time, or, with no time at all, counts as first seen at the next drop pass |
| local blob cleanup | some garbage left | the next cleanup removes it |
| cache cleanup | some garbage left on vau.place | the next cleanup removes it; it never deletes a name in use |
| a migration carrying or rewriting dropped rows | the migration's own stages (inactive replica, then a pointer switch) | carried stubs keep naming the same objects; with another codec, old cache objects stay named while either replica still has the old stubs, and are garbage after that |
| a step that admits a head whose row is dropped | the head and its header stub together, or neither | one batch: nothing to repair |
| a publish | the record is not yet marked as published | it can't be dropped until the next publish confirms it |
| a publish, after an object is stored and before its outbox marks it | the object on vau.place, still named in the outbox | the resumed publish asks `head` for the first object it still names, the only one that can be stored already, and sends nothing when it is there (`finishOutbox`; review of Dec 28, whose retry after a crash sent a stored segment again) |
| the first publish after a migration | nothing written yet: it keeps the segments over dropped rows and fetches nothing | the next sync starts the publish again |
| an owner device emptying a removed device's cache folder | some keys deleted; the device is already marked removed | any owner device finishes it later; until then it only costs quota |

## Why losing the cache folder loses nothing

The claim rests on the recovery path above, so on the same facts the design
before Dec 26 rested on. Each is kept true by a test, and if one of them
stops holding, the claim stops holding with it:

1. **A value row is its record's lowered payload.** For a node without a
   merge rule, the row a device writes for its own value holds exactly the
   bytes of its head record's payload as `JSON.stringify` writes it
   (`backend/tests/skrynia_value_row_matches_record.test.js`). Without this,
   a lost value could not be rebuilt and checked. Merge-node values are
   never dropped, because this fact doesn't hold for them (fact 4).
2. **A dropped Journal row is in a segment the current published layout
   names.** A row is dropped only when a sealed segment or page of this
   device's confirmed layout covers it, at the version of the replica that
   holds it, or it was carried as a stub by an identity migration from such
   a row, which leaves its bytes as they were; within a version its bytes
   never change; a later publish keeps covering it (the layout only grows,
   a migration's re-encoding covers the same coordinates, and it keeps a
   segment over a dropped row as it was); so the
   recovery finds it through whatever state is published then. Old
   segments are deleted only after a newer published state stops naming
   them (spec 04, garbage collection), never while one still does.
3. **Nothing unsynced is dropped,** and the drop pass checks each item again
   under the exclusive lock before its batch.

If a fact fails for one item, that item comes back through "Reset this
browser from vau.place", which rebuilds from the same published state, and
still loses nothing this device had published.

**The test that has to pass:** an end-to-end test in a browser database,
with a small limit, drops as much as it can (values, ranges, large rows,
heads in dropped ranges), then deletes every object in the cache folder,
then reads every node's value, runs a cold start, a pull of every node, a
sync with a peer and the first publish after a migration, and checks that
every value and every record equals what it was before the drop. A second
run damages every object instead of deleting it. The stage that first drops
anything (stage 4) is not done until this passes, and stage 5 extends it to
Journal ranges.

**As built (stage 6b, `storage_limit_empty_cache.test.js`).** Two browser
engines run the scenario of the equivalence test (entries, edits, photos,
syncs both ways) with a limit of one byte, and a last pass on each drops
what reading back brought back: values, Journal ranges, large rows and heads
inside dropped ranges, and photos. Then every object of both cache folders is
deleted, or, in the second test, overwritten. Every value (read through
pulls on a cold graph), every Journal record of both replicas and every photo
equals what the same scenario gives with no limit, and nothing counts as
lost; the same holds after syncs both ways, and after an identity migration
of one engine and the first publish after it. The migration runs as the
engine's start runs it: with no Git checkpoint ([skrynia-browser-runtime.md](skrynia-browser-runtime.md),
"Installing and updating the app"), inside the fetchers of a maintenance
pass, with dropped values and dropped Journal ranges carried as stubs; the
ranges are read back from the published segments.
`storage_limit_migration.test.js` runs migrations of the same dropped scenario
under the identity codec and under a codec that rewrites values, online and
offline (section "Fetching ...", "As built (version migrations)").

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

## A browser may delete it all (built, Dec 30)

The limit keeps what Volodyslav stores under a number the user sets. It does
not stop the browser itself from deleting all of it, and that is a real
risk the limit does not remove. A browser keeps a site's data only as "best
effort" until the site is granted persistent storage, and may then delete
every IndexedDB database and cache of the site, without asking: under
storage pressure, and Firefox ESR 128 also at its start when the site holds
more than its share, before any page of the site runs (the u6f probe and
the u7t round of Dec 30, on two commits). Entries not yet on vau.place go
with it. Persistent storage prevents that, and only the browser grants it:

| Engine | How it is granted | What the app does |
| --- | --- | --- |
| Firefox | a prompt the user answers, shown only for a request made from a user action | asks from the button "Keep my diary on this device"; where `permissions.query` reports it refused, and after any press that is not allowed, says how to remove the block in the site's permissions (Firefox ESR 128 with persistent storage blocked by default answered `prompt`, so a block may show only after a press) |
| Chromium | by itself, without asking: an installed app gets it (a fresh profile answers `false`) | says to install Volodyslav, then press the button there |
| Safari | to an app on the Home Screen or in the Dock | says to add it there and use it from there, which keeps its data apart from the Safari page, so it joins with a new invitation link |

What is built (`frontend/src/engine/keep_data.js`, `keep_words.js`,
`KeepDataNotice.jsx`, `NoDiaryHere.jsx`):

- Every start of the starter still calls `navigator.storage.persist()`,
  which Chromium may grant by itself. Its answer is not what the app goes
  by.
- Right after joining, the home screen asks, while the browser does not
  keep the data: what may happen in this engine, what helps, the button,
  and "Not now".
- Settings' storage section reads `navigator.storage.persisted()` each time
  it opens, and says in plain words whether this browser may delete the
  diary's data, what would be lost (what of it is not on vau.place yet, by
  size, as the storage report counts it: the report counts bytes, not
  entries), and what helps, with the button, until the browser keeps it.
  A browser that can't say says so.
- Where this browser holds no diary, the app says so, that a browser that
  was used before may have deleted it, that everything that had reached
  vau.place is still there, and the steps: open the invitation link, or,
  to load the diary again, make a restore link for this browser on another
  owner device. A field takes the link. The app cannot tell a wiped site
  from one never joined: the browser deletes every mark the app could keep,
  the starter's registry and the cache folder's grant included, so the
  words cover both. Nor can it tell either from a page that can't see a
  diary this device still holds elsewhere: Safari's Home Screen app, which
  the table above recommends, keeps its data apart from the Safari page,
  and so does another profile or browser. So the words never say that the
  data is gone, only that the browser may have deleted it, and they say
  plainly that if Volodyslav still holds the diary elsewhere on this
  device, a new invitation link is opened here and no restore link is made
  for that copy: the copy a restore link continues stops, and loses what
  it had not sent to vau.place (review of Dec 30).

Tests: `frontend/tests/keep_data.test.jsx`, and the Firefox and Chromium
quota drives with the permission denied, prompted and allowed.

## Settings (built, stage 6b)

Settings (the Configuration page, `frontend/src/ConfigPage/StorageCard.jsx`)
has a section "Storage on this device", in the browser build only. It asks
the engine worker (`storage`, `storage-limit`, `storage-mend`, `memory`
messages) and shows:

- **The limit**, in whole MB (default 200), with the smallest one accepted
  beside it. A smaller one is refused on the page and again by the worker
  (`StorageLimitBelowFloorError`). The smallest is the floor divided by 0.9
  (a pass drops to 90% of the limit) plus 10 MB of room to grow, rounded up
  to whole MB (`storage_limit/report.js`, `minimumLimitFor`). While nothing
  can be counted (no database yet), the smallest is unknown and the worker
  refuses any change with a message Settings shows
  (`StorageLimitUncountedError`, `schedule.js`); before the test round of
  Dec 27 it accepted any limit then, with no floor check.
- **What Volodyslav counts**: the total and its data and file parts; of it,
  what may be moved to vau.place now (every candidate a pass would try,
  values only when they pass the synced test), what is not on vau.place yet
  (this device's own Journal rows after its published end, and photos or
  recordings without `media-done`), and the floor, the rest.
- **What the browser reports** for the whole site
  (`navigator.storage.estimate()`), and that it counts its own overhead too.
  It also says that the limit counts bytes as Volodyslav writes them, before
  the browser compresses them, so the browser's figure is usually smaller
  (`UNCOMPRESSED_TEXT`): in the test round of Dec 27 Chrome reported 2.5 to
  3.5 times less than Volodyslav counted for text-heavy data. What is
  counted is unchanged.
  What the cache folder on vau.place holds is not shown: it is not known
  without listing the folder.
- **The last drop pass** since the app opened, in plain words: when, how many
  items and bytes it moved, the total before and after, and why it stopped
  when that was not "nothing left".
- **Over the limit, and why**: by how much, and one sentence per reason:
  offline, not joined, no cache folder yet, vau.place did not answer, the
  cache folder is full, everything that can go has gone, more stored than
  the last pass counted on (it runs again within a minute), data opened in
  the last day that does not fit, data not sent yet, or the floor alone past
  90% of the limit; with none of these (no pass has run yet), that the next
  pass makes room within a few minutes.
- **Lost items**: how many, the message above, and how to reset today.
- **Damaged data** (review of Dec 28): how many `values` rows look like a
  stub and are none (section "Where the bytes live locally"), what they hold
  back (with a row that shows no hash: nothing moves to vau.place and nothing
  no longer needed is deleted, so storage keeps growing; else only the data
  they point to stays), that mending loses nothing, and a Mend button
  (`storage-mend` message, `value_cache/mend.js`), which says how many it
  mended, how many could not be mended now, and how many hold data made of
  many changes (a merge node's value) that only loading everything again
  mends, with the reset steps for those.
- **The memory setting** (section "Memory").

The report is counted when Settings opens: it reads the value stubs, the
Journal runs a pass would offer, and each value's record once. A pass is not
held back while it is counted.

## Memory (coordinator's pick, marked as such)

Settings keeps a memory setting, because Lemko asked to "limit the disk and
RAM usage of the local browser". It caps what Volodyslav keeps in memory by
choice: the node cache, the copies the retained-state cache keeps, how many
segments a batch holds open, and how many fetched rows stay pinned. The
interface text says: "This caps what Volodyslav keeps in memory to go
faster. One large operation, such as an update of the app's data format,
can need more for a while."

**As built (stage 6b, `incremental_graph/memory_caps.js`).** One number, in
whole MB (default 128, at least 16), kept in the file `memory-cap` of the
working directory and applied when the engine opens and when it is saved.
It is shared out among the caches that exist:

- the copy of the retained replay state kept between commits
  (`journal_store/retained_registry.js`): four copies at 32 MB or more, and
  one below, never none, because without a copy every entry save would read
  the whole summary from its shards again;
- decoded segments one sync keeps while it reads a peer
  (`skrynia_sync/peer_reader.js`): half the cap at about 1 MB a segment, 4 to
  64;
- the graph's cache of node instantiations (`lru_cache.js`): a quarter of
  the cap at about 1 KB a node, 1,000 to 10,000; a graph made after the
  change uses it;
- the dropped Journal ranges one maintenance pass fetched
  (`journal_store/fetched_ranges.js`, since the drive of Dec 26): a quarter
  of the cap in bytes as stored, 1 to 32 MB, least recently used first out,
  let go of when the pass ends.

The default gives each cache what it had before. The sizes per item are
estimates, not measurements. Fetched items that an operation pins are only
names (their bytes are written back to the database), so there is nothing to
cap there; "how many segments a batch holds open" is the sync's segment
cache above. Settings shows the interface text above and says whether the
summary copy is kept at the chosen setting.

What it can't cap: the entry list loaded whole (a few MB, held a few times
during a pull and its encoding), the identifier map, the worker's own code,
and the head records that sync and reset load after forking. (Since stage
1 the retained state no longer keeps a copy of every head record.) A
migration still holds the target graph and the retained replay state, so its
memory grows with history (§22 of the migrations spec). An upgrade rehearsal
before #1750 needed a heap of several hundred MB; #1750 cut the peak at
40,000 records from 134 to 57 MB. A phone tab is the number to measure
first.

**Memory over time (after the test round of Dec 27).** In that round a
browser's renderer grew from 245 to 444 MB over 65 minutes of light use, and
to 1.09 GB after fetching about 130 photos back and a pass, while the page's
own heap stayed small. A Node-side test repeats the engine's work 24 times
(a drop pass of everything, every value and photo fetched back, a
synchronization every sixth time) and measures the heap after garbage
collection: it levels off within a few cycles, at about 20 KB a cycle after
that, with the bytes held outside the heap flat too
(`storage_limit_memory.test.js`). A first run grew 1.3 MB a cycle, all of it
the test's own mocked capabilities recording every call. So the engine's
caches, pins, access times, fetched ranges and blob index are bounded. One
thing the browser keeps that Node does not: each log line went to the
worker's console as the logged object itself, and a console keeps its
messages' arguments alive while an inspector is attached (DevTools, or the
test driver, which read the console), so every logged result and error, and
what it held, stayed. The browser's logger now writes each line as one
string of at most 4,000 characters (`browser/shims/pino.js`). Whether that
was the growth has to be measured on a browser again; IndexedDB's own
memory is the browser's, not the engine's.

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
  the lock; saving an entry waits only for the local drop batch. A
  migration after Journal drops fetches the dropped Journal once, at the
  engine's start, so the first start of a new build takes longer than usual;
  the first publish after it fetches nothing.
- **Offline:** anything dropped is unavailable offline, and nothing is
  dropped offline. Saving entries keeps working, past the limit if it must,
  with one exception: after an update whose migration has to fetch, the
  engine waits for vau.place before it serves anything. Every update of a
  browser that has dropped Journal ranges is such an update, because the
  migration's whole-history checks read every record (section "Migrations,
  rebuild and reset").
- **Upload:** new. What is dropped is uploaded once (Journal rows and values,
  never media), and again after a migration changes it.
- **Space on vau.place:** dropped Journal rows and values are stored twice
  there, once in the published Journal and once in the cache folder, up to
  the cache cap. `G_app`'s limits grow by the sum of the cache caps (spec
  03). One more grant per browser, none for a Node install.
- **Concepts:** the stub in its shapes (a value, a Journal range, a large
  Journal row, with a header for a head), the `blobs` table, the
  access-time table, `MissingDataError`, the cache folder and its cleanup.
  The Journal and the graph's rules don't change, and the grant service
  gains nothing: the cache folder uses `create`, `get`, `head`, `delete`
  and `list` as they are.
- **Losing things:** losing the cache folder loses nothing, as long as the
  facts in "Why losing the cache folder loses nothing" hold; it costs fetches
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
| 3 | `G_cache` for new and already-joined browsers, the room check, removal and restore that revoke it and empty its folder (spec 03, "What the code does"); cache keys in `skrynia/layout.js` | built, except raising a cap |
| 3a | the cache folder client (`skrynia/cache_folder.js`: put by hash with `head` settling, chunks, checked get, list, delete with the hash `head` reports); for values, `dropBlob` with the synced test, `fetchBlob`, rebuilding from the local record, the lost-item state, pins and the cache cleanup (`value_cache/`), which the drop pass of stage 6a calls | built |
| 4 | the access-time table; the drop pass for values, calling stage 3a; running the cache cleanup after syncs; the pull loop and its rethrows; carrying value stubs through migrations and comparing by hash in the unifier; the end-to-end test that empties the cache folder | the pull loop and its rethrows built (section "Fetching without holding the graph lock", "As built (stage 4, the pull loop)"), with hidden reads, the old value compared by hash, reads outside a pull and the screens' "needs vau.place"; the access times, the drop pass and the cache cleanup after syncs built in stage 6a; the end-to-end test built in stage 6b; carrying value stubs through migrations and comparing by hash in the unifier built after stage 6b (section "Fetching ...", "As built (version migrations)") |
| 3b | for the Journal, as calls the drop pass of stage 6a makes: range stubs (a large row as a range of one row) and header stubs (`journal_store/journal_stub.js`); every reader in the table above reading through `dropped_rows.js`, fetching only inside a maintenance pass (`skrynia_sync/cache_items.js`); `dropJournalRange`, `fetchJournalRange` and the candidates a drop pass would pick (`journal_cache/`); the head invariant in the shard writer and the cold-start fallback; carrying Journal stubs through an identity migration, with the first publish after it keeping the segments over them (review of Dec 27; before, it fetched them); exact byte counting of drops and restores; cache cleanup counting range stubs | built (fetching and rewriting dropped rows for a codec that changes records: built after stage 6b; the fallback's log and header-stub write-back: built after the test round of Dec 27, and a commit's cold read that meets a head without one is mended at the next maintenance pass's cold read, section "And a fallback") |
| 5 | the drop pass over Journal ranges, with the end-to-end test that empties the cache folder | built: the drop pass over Journal runs in stage 6a; rebuilding a lost range from the published segments and the end-to-end test in stage 6b |
| 6 | dropping the contents of uploaded media | built (section "Media", "As built"): the marker in the file's entry, `dropMediaContents`, `MissingDataError` for item `media`, fetching back through the pull loop and the assets route, the page's "Needs vau.place", files in the byte count; also the entry save's declared reads (`ENTRY_SAVE_READS`) that the value drop refuses; the drop pass of stage 6a is what drops them |
| 6a | the access times; the drop pass over values, Journal runs and media; its schedule in the engine; the cache cleanup after syncs; the limit setting read by the worker; the assets route's fetch-back pinned and under the exclusive lock | built (sections "Access times", "What gets dropped, and when", "Cleaning up" and "Media", each "As built"), with a test that runs the same two-browser scenario with and without a limit of one byte and finds the same values, records, published objects and photos |
| 6b | Settings: the limit, the floor, the memory setting, the warnings and lost items; a pass that opens the database and the transport once; rebuilding a lost cache item from the published Journal; the end-to-end test that empties the cache folder | built (sections "Settings", "Memory", "When things go wrong", "Why losing the cache folder loses nothing", each "As built"), except: Reset this browser from vau.place (Settings says how to reset with a restore link instead), and what the cache folder holds (not shown) |

Stage 4 can start right after stage 3: value stubs are already in their
final form. Since stage 6a the browser engine drops by itself whenever its
total passes the limit.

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
- Whether an update whose migration must fetch dropped data may keep the
  app waiting for vau.place when it first starts offline (as built), or
  whether such an update should wait to start until the browser is online,
  which needs a change to how the app takes up a new build. Since every
  release migrates and every migration after Journal drops fetches them
  (review of Dec 27), this is every update of a browser that has dropped
  Journal ranges, and it breaks "an entry save never needs the network" for
  that first start. The other way out is a migration that trusts the source
  replica's summary for carried records when the schema derives the same
  one, instead of replaying the target (section "Migrations, rebuild and
  reset", "Why they are not avoided"): a new kind of migration, not built.
- Whether a browser that does not keep the diary's data (no persistent
  storage, section "A browser may delete it all") should keep asking: today
  the home screen asks only right after joining, and Settings says it until
  the browser keeps it. A browser can still delete everything not yet on
  vau.place, which no limit prevents, so he may want the home screen to ask
  at every start until it does, or the app to refuse to save until it does.
- Whether to make the entry list's retained proof shard stop growing with
  every merged change. It is more than half of the floor's
  growth. This is a Journal change in the area of #1607, which he left
  for now. Without it, limits under about 100 MB stop working within a few
  years; with it, the floor grows only with the entry list itself.
