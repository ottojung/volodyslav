# 12. A storage limit for the browser, with vau.place behind it

Status: proposal, 2026-12-25. Not built. Written for branch
`next-waterfall-skrynia` after master 6fd92509 (streaming migrations, #1750)
was merged into it. Picks are
listed in [skrynia-README.md](skrynia-README.md).

This follows Lemko's request of Dec 25: a setting in the interface caps how
much the browser keeps, every graph value can live on the server instead of
on the device, and the browser's storage acts as a cache in front of
vau.place. It keeps his earlier rules: no new concepts where an old one will
do (Dec 22), the Journal knows nothing about the type of node values
(Dec 24), and a Journal never misses a write (Dec 20).

## Plain summary

The limit is one number in Settings, such as "500 MB". Volodyslav keeps its
stored bytes under it by dropping local copies of things vau.place already
holds and fetching them back when they are needed.

- **What can be dropped:** Journal records, the node values they carry, and
  photos and audio. Each one only once vau.place holds it.
- **What is never dropped:** anything not yet sent to vau.place, and the
  small bookkeeping the graph needs to decide what to recompute (freshness,
  dependents, timestamps, the identifier map, settings).
- **Where the seam is:** the database layer. A stored row is either its
  bytes or a short stub that says which published record the same bytes
  come from. Code above the database never sees a stub.
- **The one new idea** is the stub. The bytes it points at are already on
  vau.place today, because they are the records every device publishes.
  Nothing new is uploaded.

A memory (RAM) limit can be offered only as a cap on Volodyslav's own
caches. Browsers give a page no way to hold itself under a hard memory
ceiling, and one value, the entry list, is always loaded whole.

## What the code holds today (from master 6fd92509 and the branch)

These facts change the first reading of the request, so they come first.

1. **Values are not on vau.place.** Devices publish Journal records only
   (`skrynia-store-layout.md`, "What is not published"). The `values`
   sublevel is a local projection of those records. A value dropped from
   the browser can only come back from a record.
2. **The Journal is the bigger store.** A `value` record carries the node's
   whole value as JSON (`journal/codec.js:105`), and records are never
   compacted. So the Journal holds every past value of every node, while
   `values` holds only the current one. Capping `values` alone saves little.
3. **Everything is held twice.** The browser keeps two replicas, `x` and
   `y` (live and inactive). Each holds its own full `values` and its own
   full `journal` (`database/root_database.js:266`). Catch-up copies the
   changed keys from one to the other byte for byte
   (`journal_publish/replica_catch_up.js:73`).
4. **Merge nodes are different.** `all_events` and `deleted_entries` have
   merge rules (`interface/default_graph.js:109`). Their records carry a
   change, never the whole value (`journal/merge_record.js:23`). So their
   current value is not the payload of any one record. It has to be folded
   from changes, or kept.
5. **No byte accounting exists.** The browser's file system keeps one
   IndexedDB row per whole file (`browser/virtual_fs.js:103`). Each Level
   directory is its own IndexedDB database (`vy-level-<16>`). Nothing counts
   bytes in the Level databases, and nothing calls
   `navigator.storage.estimate()`.
6. **Values are read one at a time, under the graph lock.** A pull reads
   the node's old value before its inputs (`recompute.js:193`) while holding
   the "nighttime" mode and a per-node mutex (`locking-design.md`). Every
   event node takes the whole `all_events` as an input
   (`default_graph.js:147`), so a recomputation over n events reads it n
   times.

## The stub

A row in a replica's `values` or `journal` sublevel holds either its bytes,
as now, or a stub:

```
{ "stub": 1, "sha256": "<64 hex of the row's bytes>", "bytes": 48213,
  "record": "record|<author>|<coordinate>" }
```

- `record` names the published Journal record the bytes come from. For a
  `journal` row it is the row's own key. For a `values` row it is the
  record whose payload the value is: the occurrence index already maps each
  node to that record (`journal/occurrence|<sha256(node)>`).
- `sha256` is of the bytes the row would hold. A fetch checks it, so the
  bytes that come back are exactly the ones this device's graph expects,
  even when other devices have moved on.
- The stub says nothing about what the bytes mean. The Journal reads and
  writes record text as it does now; only the storage under it learns that
  some rows are fetched.

**Fetching a stub.** The device finds the author's segment that covers the
coordinate from that author's state object, reads the segment (one
immutable object, up to 1 MiB, checked against its SHA-256), and takes the
record's text. For a `values` row it then lowers the payload into the row
the same way synchronization does (`requireComputedValue`, then the
`values` encoding), and checks the hash. This is the read path the peer
reader already has (`skrynia_sync/peer_reader.js`), used for one record
instead of a range.

To check when building: that the row text a device wrote for its own value
is byte for byte what lowering its published payload writes. If it is not,
the stub keeps the hash of the payload instead, and the check is done on
the payload.

**Where the bytes live locally.** Both replicas point at one shared table,
`blobs[sha256] → bytes`, in the same Level database as the replicas. A row
over a small size (1 KiB is a starting point) is written as a stub whose
bytes go into `blobs`, whether or not they are dropped later. That makes the
two replicas share one copy, which roughly halves storage, and it turns
dropping into one thing: deleting a `blobs` row. Small rows stay inline,
because a stub would not save space.

A simpler variant keeps bytes inline and swaps a row for a stub only when
it is dropped. It needs no shared table and no cleanup, but every byte the
device keeps is stored twice and counts twice against the limit. I suggest
the shared table.

**Merge-node values.** `all_events` and `deleted_entries` have no record
that holds their whole value, so they are never stubs. They stay local and
count against the limit. At about 300 bytes per event, the real data's
14,025 entries make `all_events` about 4 MB. The alternative is to rebuild
them from the merge records each time, which means reading every record
since the node's last delete. That is far too slow to do on a pull, so I
suggest keeping them.

## What may be dropped, and when

A `blobs` row may be dropped only when vau.place holds its bytes:

- **Another device's record:** always, because it was read from vau.place.
- **This device's record:** once this device's published state covers its
  coordinate. The transport store already knows the published counter.
- **A value:** when its `record` may be dropped by the two rules above.
- **A photo or recording:** once its manifest is on vau.place
  (`media-done`). A kept download, at any time. This changes the media spec's
  "never delete": the original stays on vau.place, and the local copy
  becomes a cache.

Not yet published means never dropped. That holds for records, for values
whose record is unpublished, and for media not yet uploaded.

**Order:** least recently used first, one list over records, values and
media. A read moves an entry to the front. Rows read by the pull that is
running are not dropped until it ends. Spec 11's rule for records still
holds: a record some known device has not seen yet stays, because sync
reads it.

**What stays local, always:** `freshness`, `valid`, `timestamps`, `global`
(including the identifier map), the Journal `state`, occurrence and
retained-state rows, the transport settings, the inline small rows and the
merge-node values. Call this the floor. The Settings screen shows it next
to the limit, because a limit under the floor can't be met.

## Counting bytes

Volodyslav counts what it stores itself, as the sum of the bytes of each row
it writes, kept as a running total in `global` and corrected by a full count
at startup. The limit applies to that number.

`navigator.storage.estimate()` reports what the browser charges the whole
site, including IndexedDB overhead and space not yet reclaimed. Chrome keeps
IndexedDB in LevelDB, which frees deleted space only when it compacts, so
the browser's figure can stay higher than Volodyslav's for a while after a
cleanup. That is my expectation, not a measurement. The Settings screen
shows both numbers, and the first build measures how far apart they get.

## When fetches happen

- **On a pull.** A stub read inside a pull waits for the network while the
  graph lock is held. Invalidations, other reads and synchronization wait
  too. Today a request can take up to 60 seconds plus 30 seconds of busy
  retries (`grant_transport/index.js`, `skrynia/client.js`). Inside a pull,
  a fetch should instead fail after a few seconds with a clear error, and
  fail at once when the browser reports it is offline.
- **In batches, where the keys are known ahead.** Synchronization, the
  replica catch-up, migrations and rebuild-database know their key sets
  before they read them. They fetch those stubs first, one segment at a
  time, before taking the graph lock where they can, and they read many
  records from each segment. A pull can do the same for a node's known
  inputs (`concreteNode.inputs`) before it recurses.
- **Offline with something missing.** Reading anything already stored keeps
  working. A screen that needs a dropped value says it needs vau.place and
  tries again when the browser is back online. Adding entries keeps
  working, because new data is never dropped. What happens when unsent
  data alone fills the limit is Lemko's call (see the end).

## Migrations, rebuild and recovery

Each of these reads every value or every record:

- **A version migration** already streams the retained history since #1750:
  it reads it one record at a time, as often as it needs to, and writes the
  target in bounded batches (`incremental-graph-journal-migrations.md`
  §22). With stubs, each pass over a dropped record is a fetch. A migration
  therefore fetches whole segments, keeps them in the cache while there is
  room, and accepts that a small limit makes it fetch the history once per
  pass. It can't run offline when records are dropped, so it waits until
  the browser is online. It still checks every target value, so the values
  it writes count against the limit like any others.
- **rebuild-database** rebuilds values from record payloads. It streams in
  the same way.
- **Restore and reset** read another device's records from vau.place
  already. With the limit they write stubs for what doesn't fit, rather
  than full rows.
- **The first upgrade of a pre-Journal database** never happens in the
  browser, because a browser starts from a join.

## Cleaning up

A `blobs` row that no stub refers to any more is garbage. This happens when
a value is replaced, a node is deleted, or a replica is cleared. Cleanup
runs while sync holds the exclusive ("holiday") lock: it scans the stubs of
both replicas, then deletes the blobs nobody names. Rows and their blobs
are written in one batch, so a crash leaves at worst garbage, never a stub
without bytes and without a published copy.

## Crash points

| Crash during | What is on disk | What happens next |
| --- | --- | --- |
| writing a new row | row and blob together, or neither | nothing to repair |
| a fetch | the stub, no blob | the next read fetches again |
| dropping | the blob is gone or still there | either way the stub can still be fetched |
| cleanup | some garbage left | the next cleanup removes it |
| a publish | the record is not yet marked as published | it stays local until the next publish confirms it |

## Memory

A memory setting can limit what Volodyslav caches by choice: the node cache,
the retained-state cache, how many segments a batch keeps open, and how many
fetched values are kept in memory. It can't limit what one operation needs.
That floor is set by the largest value loaded whole (`all_events`, about
4 MB on the real data, held a few times during a pull and its encoding), plus
the whole identifier map, plus the worker's own code.

Migrations got a bounded history in #1750: they no longer hold the
retained records, only one write batch and the record at hand (peak at
40,000 records went from 134 to 57 MB). They still hold the target graph,
the identifier map and the retained replay state, which keeps every
certificate and the live merge records of each merge node, so a
migration's memory still grows with history (§22 of the migrations spec).
The rehearsal on the real data, before #1750, needed a 512 MB heap. A phone
browser tab may get less, so this is the number to measure first in a
browser.

So I suggest no memory setting at first. The Settings screen would instead
show an estimate of the memory Volodyslav needs, and the cache sizes would
scale with the storage limit.

## Trade-offs

- **Speed:** a value that was dropped costs one segment fetch, probably
  0.1 to 1 second, and it holds the graph lock while it waits. A small limit
  means many waits. A limit of a few times the floor should keep the
  everyday working set (recent entries, the entry list, the config) local.
- **Offline:** anything dropped is unavailable offline. A user who goes
  offline often should set a larger limit.
- **Upload:** none added. Stubs point at records devices publish anyway.
- **Concepts:** one new thing, the stub, and one table under it. The Journal
  and the graph don't change.
- **Merge nodes:** the entry list stays local whatever the limit, so the
  floor grows with history, about 300 bytes per entry.
- **Media:** photos are usually most of the bytes. Making local originals a
  cache once uploaded is what makes a small limit possible at all.

## Open, and Lemko's to decide

- What happens when the limit is reached by data not yet sent while the
  browser is offline: keep writing past the limit and say so, or refuse new
  photos and recordings until it can upload.
- Whether the shared `blobs` table is worth its cleanup, or rows should keep
  their bytes inline and count twice.
- Whether to offer a memory setting at all, or only show the estimate.
