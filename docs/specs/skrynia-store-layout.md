# 02. Store layout

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23. Picks used are listed in [skrynia-README.md](skrynia-README.md).

## Plain summary

Everything Volodyslav stores on vau.place sits under one secret folder.
Inside it each device has a small "state" file it keeps replacing, and a
pile of files it only ever adds. Photos and audio sit in their own branch
of the folder, at the same paths as today.

## Constraints from the grant service (as implemented)

- Keys: at most 255 bytes, `/`-separated non-empty segments of
  `[A-Za-z0-9_-.]`, no segment starting with `.` (`model/src/scope.rs`).
- A key can't be an object and a directory at once (`path_conflict`), and
  a directory never stops being one, even when emptied.
- `get` and `head` are public to anyone who knows the exact key; `list`
  needs a token with `list` and returns keys only, in byte order, paged,
  with no snapshot across pages.
- Each object costs its size + 512 bytes and 1 object against every grant
  whose scope matches it.
- Scopes are one string: an exact key, or a raw prefix followed by `*`.
  `a/b*` also matches `a/bc`, so every prefix here ends with `/` before `*`.

## Root

```
R = vy/<64 lowercase hex>          256 random bits, chosen at installation
```

Knowing `R` is the read permission for everything (Kawun's model: a
high-entropy unlistable key is a read capability). `R` is a secret:
never logged, never in a normal URL, never sent anywhere but `/_skrynia/`.

## Tree

```
R/dev/<device>                       device registration (create once)
R/d/<device>/state                   the device's published state (CAS)
R/d/<device>/s/<64 hex>              immutable segment or page, named by SHA-256
R/a/<YYYY-MM>/<DD>/<eventId>/<name>/m     media manifest
R/a/<YYYY-MM>/<DD>/<eventId>/<name>/c<i>  media chunk i
R/jobs/<job>                         job lease (CAS), spec 06
R/admin/<device>                     issuer tokens for that device's grants, spec 03
R/c/<device>/<64 hex>                a browser's cache object, up to 4 MiB, spec 12
R/c/<device>/<64 hex>.<i>            chunk i of a larger cache object
```

- `R/c/<device>/` is a browser's cache folder (spec 12, "The cache folder"):
  values and Journal ranges it dropped locally, each named by the SHA-256 of
  its bytes. Only that browser's `G_cache` grant writes there (spec 03,
  "Limits"); an owner device empties it with the owner token when the
  device is removed or restored. Like everything under `R`, an object there
  can be read by anyone who knows its key, and every device's read grant
  lists `R/*`, so any device of the installation can list every browser's
  cache folder and so learn the hashes and the number of the items each
  browser dropped. The objects are copies of what the Journal already holds,
  so this tells a device nothing it could not read anyway.
- `<device>`: 16 lowercase letters, random, chosen when the device joins.
  It is a transport name only. It is kept in the installation's transport
  settings, never in the database, so intent `$id-4373538486707762`
  (no transport locators in persisted Journal state) holds.
- `<name>`: the media file's name, encoded as spec 05 says (the original
  name when it fits the grammar and 80 bytes, else a 33-character hash
  form). The manifest holds the true name.
- Invitations live outside `R`, under `vy-join/` (spec 03, decision D18),
  so that an invitation link never has to carry `R`.
- `dev/` exists separately from `d/` so that listing devices is one cheap
  `list R/dev/*` that never walks segment keys.

Length check, worst case: `vy/` 3 + 64 + `/d/` 3 + 16 + `/s/` 3 + 64
= 153 bytes. Media keys: 3 + 64 + 3 + 7 + 1 + 2 + 1 + eventId + 1 + name
(≤ 80) + 4 (`/c99`) ≈ 166 + eventId, so event IDs must stay under about
89 characters. New IDs are 16 characters (`event/id.js`).

## Device registration: `R/dev/<device>`

Created once with `create` when a device first synchronizes (spec 03).
Content (JSON):

```json
{"format":1,"device":"abcdefghijklmnop","label":"Phone","writer":"<fingerprint>","installation":"<random nonce>","joined":"2027-01-05T10:00:00Z"}
```

`writer` binds the device folder to one Journal writer, and
`installation` to one installation of it: the first installation to
create this object owns the folder. An installation whose fingerprint or
installation nonce differs refuses to publish there (spec 03, spec 08).
The nonce is chosen when the installation joins and kept in its transport
settings; it stops one restore link opened in two browsers from forking
one writer.

## Device state: `R/d/<device>/state`

The device's whole published Journal view, as one object. It is the
snapshot cut: a reader that has this object's bytes has one consistent
moment of that device, because everything it names is immutable.

```json
{
  "format": 1,
  "device": "abcdefghijklmnop",
  "counter": 412,
  "previous": "<sha256 of the previous state object, or null>",
  "fingerprint": "<writer fingerprint>",
  "databaseVersion": "<global/version>",
  "graphScheme": "<global/graph_scheme string>",
  "writerState": "<journal/state, exactly as serialized today>",
  "lastNodeIndex": 1234,
  "authors": {
    "<author>": {
      "end": "9180",
      "endSha": "<sha256 of record <author>:9180's text>",
      "pages": [ {"sha": "...", "start": "1", "end": "8000"} ],
      "sealed": [ {"sha": "...", "start": "8001", "end": "9050", "bytes": 1048000} ],
      "tail": [ {"sha": "...", "start": "9051", "end": "9180", "bytes": 31000} ]
    }
  }
}
```

Sequence numbers are decimal strings, because they are unbounded.

- `counter` rises by exactly 1 on every successful publish. Because it is
  inside the bytes, two states never have the same SHA-256, so the
  `ifSha256` check can't be fooled by an A→B→A change.
- `previous` chains states, so a device can tell its own history apart
  from a stranger's write, and detect a store that went back in time
  (spec 08).
- `writerState`, `fingerprint`, `databaseVersion`, `graphScheme` and
  `lastNodeIndex` are the five things a peer reads today from four Git
  files plus the state file. Git made them consistent with one commit;
  here they are one object.
- For every author the device holds, `authors[A]` names segments that
  together cover records `1..end` of `A` with no gaps and no overlaps.
  `end` equals this device's committed frontier entry for `A` (its
  `writerHead` when `A` is the device's own writer). `endSha` lets the
  device itself check, before its next publish, that its local copy still
  has that exact record (spec 04 step 3), and lets readers check the last
  record they import.

## Segments and pages: `R/d/<device>/s/<sha>`

All immutable, all named by the SHA-256 of their bytes, all written with
`create`. Re-creating an existing one (`object_exists`) is success when
`head` shows the same SHA-256.

- **Segment**: a contiguous run of one author's records, as UTF-8 lines,
  each line the record's canonical JSON text exactly as the Journal codec
  writes it today:

  ```
  {"format":1,"kind":"segment","author":"<A>","start":"9051","end":"9180"}
  <record 9051>
  ...
  <record 9180>
  ```

- **Page**: an immutable list of up to 64 sealed segments of one author:

  ```json
  {"format":1,"kind":"page","author":"<A>","start":"1","end":"8000",
   "segments":[{"sha":"...","start":"1","end":"130","bytes":1047000}, ...]}
  ```

### Size limits

- A segment holds at most 1 MiB of record text, and at least one record.
  A cutover's first publish or a week offline is therefore many 1 MiB
  segments, never one huge object.
- A single record larger than 1 MiB gets a segment of its own. A single
  record larger than 4 MiB (possible for `all_events`, about 300 bytes
  per event, so past about 14,000 events) is stored as a **big record**:
  a manifest plus 4 MiB chunks, exactly like media (spec 05), and the
  segment line holds `{"bigRecord":"<sha of manifest>"}` in its place.
- No object Volodyslav writes is larger than 4 MiB, under the 10 MB body
  limit seen in Kawun's nginx sample (production's limit is unverified).

### How a device keeps the number of objects small

Per author, per publish:

1. New records become new **tail** segments (one, unless there is more
   than 1 MiB of them).
2. When the tail has 32 segments or reaches 1 MiB, its segments are merged
   into sealed segments of up to 1 MiB.
3. When there are 64 sealed segments not yet in a page, they become one
   **page**.

So a publish uploads only its new records, plus now and then a merge of at
most about 1 MiB. The state object stays small: per author at most 32 tail
and 64 sealed entries plus one entry per page (a page covers about 64 MiB
of that author's records).

Old tail segments that a merge replaced are unreferenced. They are deleted
later by the device's own garbage collection (spec 04), never at once,
because a peer may still be reading an older state.

### Why content addressing matters here

- **Migrations.** Volodyslav's `global/version` changes with releases, and
  a Journal migration rewrites every record through the codec, often to the
  same bytes. With content-addressed segments, an unchanged segment has the
  same name, so the device uploads nothing for it. Git got this for free from
  its blob store; this keeps it.
- **Snapshots.** A reader that fetched a state can always fetch exactly the
  segments it names, unchanged, until garbage collection. That is the
  stable snapshot the Journal sync spec requires (Law 11).

## What is not published

Only records, the writer state and the five global values above are
published. Not published: the graph projection (`values`, `freshness`,
`valid`, `timestamps`), the identifier map, the occurrence index, and the
retained proof-summary shards. Every peer path today reads only the
records and the state, except reset, which spec 04 changes to project from
records (decision D2).

## Duplication across devices

Each device publishes every record it holds, for every author, as each
Git branch does today. That keeps "no dependency on absent remotes": a
device that dies without migrating doesn't strand its records, because
others republish them in their own format and version. The price is
storage × number of devices. A shared pool that dedupes across devices is
possible later, but needs every device to cut segments at the same
boundaries, so it is left out of the first version.
