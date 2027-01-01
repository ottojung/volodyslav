# 05. Photos, audio and other media

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23. Picks used are listed in [skrynia-README.md](skrynia-README.md).

## Plain summary

Every photo or recording becomes a few objects in the store, at the same
path it has today. Files are cut into pieces of 4 MiB so a phone upload
never has to be all-or-nothing. A device uploads its files before it
shares the events, so other devices never see an event whose files
aren't there yet. Other devices download a file only when it's needed,
and keep a local copy.

## Before this transport

- Files live at `<assets>/<YYYY-MM>/<DD>/<eventId>/<filename>`
  (`event/asset.js` `targetDir`), written during the entry transaction.
- They sync by `rsync` both ways, never deleting (`assets/synchronize.js`).
- The graph node `event_audios_list(e)` **scans that directory**
  (`generators/individual/event_audios_list/compute.js`) and keeps files
  whose extension looks like audio. So its value depends on which files
  have reached this device yet.
- Transcription reads the file from disk.

## The media library

Each installation has a media library capability
(`backend/src/media_library`): `list()` every original this device holds,
`read(item)` its bytes, `keep(item, bytes)` downloaded bytes. In Node it
is the assets directory; in a browser it is the browser's own media store
(spec 06). An item is `{ month, day, eventId, filename }`.

## Layout

```
R/a/<YYYY-MM>/<DD>/<eventId>/<name>/m      manifest (written last)
R/a/<YYYY-MM>/<DD>/<eventId>/<name>/c<i>   chunk i, i = 0, 1, 2, ...
```

- `<name>` is the original filename when it fits the key grammar and is
  at most 80 bytes (true for names Volodyslav makes, such as
  `diary-audio.webm` or camera names); otherwise `h<32 hex of sha256(name)>`
  followed by the original extension when that fits. The manifest always
  holds the true name.
- Chunk size: 4 MiB (decision D16). Below Kawun's sample nginx body limit
  of 10 MB, and small enough to finish within a request timeout on a slow
  phone connection.

Manifest (JSON):

```json
{"format":1,"name":"diary-audio.webm","type":"audio/webm",
 "bytes":9437184,"sha256":"<whole file>",
 "chunks":[{"sha256":"...","bytes":4194304},{"sha256":"...","bytes":4194304},{"sha256":"...","bytes":1048576}]}
```

## Upload (the device that captured it)

1. The capture's bytes are written durably on the device with the entry.
   This is the original, and the only copy until step 2 has stored its
   manifest; until then it is never treated as cache. Once the manifest is
   on vau.place, the asset objects are a copy, and a browser under its
   storage limit may drop the file's local contents like any other device
   (spec 12, "Media"); it fetches them back as in "Download and cache".
2. The uploader, before every publish:
   1. `create` each chunk `c<i>`. On `object_exists`: `head`; same
      SHA-256 → already done; different → `StoreIntegrityError`
      (a file's bytes never change).
   2. `create` the manifest last. Its presence means "complete".
   3. Remember the file as uploaded in the transport store, so it is
      uploaded once.

All writes are `create`, so retries are safe and there is nothing to
conflict.

## Order relative to the Journal (decision D9)

**Rule:** a publish (spec 04 step 7) uploads every pending media file of
the device before it swaps its state.

Effect: when any other device sees an event, its files are already
complete in the store, so opening it never shows a missing file.

Cost: a 40 MiB recording on a slow connection holds back sharing of that
device's other new entries until it finishes.

## Download and cache (other devices)

- On demand: when the UI shows an image or plays audio, or when a job
  needs the bytes (transcription). The device reads the manifest, then the
  chunks, checks each chunk's SHA-256 and the whole file's, and keeps it
  with `keep`. A kept file is not uploaded again.
- A kept file's manifest is on vau.place, so a browser under its storage
  limit may drop its contents again like any synced original (spec 12,
  "Media"): the entry stays, and the contents come back the same way, checked
  against the hash they had. The assets route fetches a dropped file back
  before it serves it, and answers 503 with `needsVauPlace` offline.
- The screens keep using `/api/assets/...` paths. The assets route
  downloads a file this device lacks before serving it
  (`skryniaSync.fetchMissingMedia`). In a browser, the service worker
  (`frontend/src/sw.js`) hands such a request from an `<img>`, `<audio>` or
  link to the tab that runs the engine. A path names a media file only as
  `<YYYY-MM>/<DD>/<eventId>/<name>` with each segment decoded after the
  split, and a name that decodes to hold `/` or `\` names none
  (`mediaItemOfPath`), so nothing is fetched or written outside its event's
  folder; a path that is not valid percent-encoding is answered 400.
- `GET /entries/:id/assets` lists the files this device holds and, on this
  transport, the files whose manifests the store holds for the event
  (`skryniaSync.storedEventMedia`), so a photo taken on another device shows
  before it is downloaded. This is a route, not a graph computation, so it
  does not touch D19 below.
- An entry's transcription is looked up for those same files
  (`GET /entries/:id/additional-properties`), so a recording this device never
  downloaded still shows the transcription another device made. Only a
  transcription still to make downloads its recording.

## Listing an event's files (decision D19, open)

`event_audios_list(e)` keeps scanning, against the local media library.
Moving that scan to a store `list` would put network access inside a
graph computation. Because the computed list travels in the Journal, a
device that imports the event imports the list too and does not scan.

The proposed pick, **the event records its own file names** (filled in for
existing events by a one-time Journal migration), makes the node a pure
function of `event(e)` on every device. It changes the stored form of every
existing event, so this branch leaves it for a separate decision.

## Deleting

Volodyslav never deletes asset files (rsync without `--delete`), and entry
deletion leaves files in place. This design keeps that: no media delete.
The device grants have no `delete` on `R/a/*`.

## Bulk upload of existing media (migration)

The Node install that bridges the move (spec 07) uploads every existing
file with the same rules, at its first publish. With `create`, a rerun
skips what's already there, at the cost of one `head` per chunk.
