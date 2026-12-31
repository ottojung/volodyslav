# 06. The browser runtime

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23. Picks used are listed in [skrynia-README.md](skrynia-README.md).

## Plain summary

The same Volodyslav engine runs inside the browser, in a background worker
of the open tab, storing its database in the browser's own storage. The
screens call it directly instead of calling a server. AI requests go
straight from the browser to OpenAI and Gemini with keys you enter on each
device. Hourly work runs while some device has the app open, and the
devices take turns so the same job isn't done twice.

## What has to change in the engine (from a code survey of master 160de32)

The engine (graph, Journal, migrations, pull, merge) reaches the outside
world only through `capabilities`. What it touches directly:

| Thing | Where | Browser replacement |
| --- | --- | --- |
| `level` (classic-level) | `level_database/index.js`, the only opener | `browser-level` (IndexedDB), same abstract-level API |
| synchronous `crypto.createHash('sha256')` | Journal-store files + `replica_mirror.js` | a small synchronous pure-JS SHA-256; WebCrypto is async and would force a refactor |
| `Buffer` | about 22 files, mostly WAV and audio sessions | `Uint8Array` helpers |
| `path` | about 35 files, mostly working-directory paths | removed with the directories, or a tiny posix-path helper |
| filesystem capabilities | core files for Git rendering, recovery staging and DB-directory checks | see "Storage" below |
| `capabilities.git` | the Git transport | not used: the Skrynia transport (spec 04) |
| `crypto.randomBytes` seed | `random/seed.js` | `crypto.getRandomValues` |

Level API use is plain: `get`, `put`, `del`, `batch`, `sublevel`, ranged
and reverse iterators, `clear`. Replicas are already sublevels with a
pointer key, so switching replicas needs no directory copy.

## Storage

Three IndexedDB databases per browser profile:

| IDB database | Holds | In Node |
| --- | --- | --- |
| `vy-install` | which root database is live, transport settings (`R`, device name, tokens, installation nonce, last published state, last seen peer counters, publish outbox), AI keys, device settings | `skrynia-transport/`, environment variables |
| `vy-db-<n>` | the root Level database: both replicas, the Journal, `_meta` | `generators-leveldb/` |
| `vy-media` | media originals and kept downloads | assets directory |

Directory operations become database names and one pointer:

- **"Does the database exist?"** → `vy-install` has a `live` entry.
- **Restore via a staging directory, then rename into place** → build into
  a fresh `vy-db-<n+1>`, then set `live = n+1` in `vy-install` in one
  write, then delete the old database. IndexedDB has no rename, but a
  pointer flip is atomic and gives the same "all or nothing" result.
- **Close and reopen after reset** → close and reopen the IDB database.

Durability:

- Journal and media writes use IndexedDB's `strict` durability where the
  browser supports it. Even so, publish checks that its last published
  record is still in local storage (spec 04 step 3).
- Call `navigator.storage.persist()` at every start, and ask from a button
  right after joining and in Settings while the browser does not keep the
  data, saying in plain words what may happen and what helps in this
  engine ([skrynia-local-storage-limit.md](skrynia-local-storage-limit.md),
  "A browser may delete it all").
- Losing the local data is recoverable (re-join, spec 03), but unpublished
  captures would be lost, which is why publish runs after every commit.
  A browser does lose it: Firefox ESR 128, whose storage limit was set
  below what the origin stored and which had refused persistent storage,
  deleted every IndexedDB database and cache of the origin at its next
  start, before any page of it ran (the u6f probe of Dec 30; the app then
  says that this browser holds no diary, what may have happened and the
  steps to join or load it again, with a field for the link). Only
  persistent storage prevents that.

`browser-level` iterators read in chunks and may not give a snapshot while
other writes run. The engine's own lock serialises maintenance; any place
that iterates while writing in the same operation must be checked.

## One engine per browser profile

Two tabs must not both open the database: Level's LOCK file doesn't exist
in IndexedDB.

- The engine runs in a dedicated Web Worker started by the tab that holds
  the Web Lock `volodyslav-engine` (`navigator.locks.request`, exclusive).
- Any other tab shows "Volodyslav is open in another tab" with a "Use it
  here" button, and waits for no lock: pressing the button starts it
  afresh, which takes the lock only if it is free at that moment (close the
  other tab first). So a tab in use never loses the app to a waiting tab
  when it reloads or comes back from the camera. The tab that held the lock
  marks itself in its own `sessionStorage`, and its next page waits up to
  ten seconds for the lock its last page frees
  (`frontend/src/starter/starter.js`). Decision D14 also has the button ask
  the first tab to close its engine; that part is not built. No tab takes
  the lock while the old engine may still be writing.
- Each engine worker holds a Web Lock of its own, `volodyslav-engine-worker`,
  for its whole life (`frontend/src/engine/worker_lock.js`): it asks for it
  as it starts and opens neither the host nor the data before it holds it,
  and the browser frees it only once the worker has ended. So no two engine
  workers ever touch the data at once, whatever the timing of the pages
  that started them: a page reloaded during an update, or "Skip for now",
  which ends a worker that may still be at work, starts a worker that waits
  for the old one to be gone. A browser that gives a worker no Web Locks
  gets an engine that does not open. Web Locks work in dedicated workers in
  the Chromium, Firefox ESR 128 and WebKitGTK 2.50 of the browser runs of
  Dec 31: there the page's `navigator.locks.query()` lists the worker's lock
  as held while the app runs, and once only with two tabs open.
- A browser without Web Locks (`navigator.locks`) gets no engine at all:
  the tab says the browser cannot make sure Volodyslav runs in one tab only
  and names current browsers (`frontend/src/starter/starter.js`).
  Until the test round of Dec 27 such a browser started an engine in every
  tab, and two engines keep separate counts of which blob each row names
  (`database/stub_index.js`), so one could delete a blob the other had just
  named.
- The service worker never runs the engine.

## Screens to engine: the local adapter

The screens call `fetch(API_BASE_URL + ...)` from 7 modules
(`version_api.js`, `Sync/api.js`, `AudioDiary/session_api.js`,
`DiarySummary/api.js`, `Search/api.js`, `DescriptionEntry/api.js`,
`DescriptionEntry/cameraUtils.js`).

- In the browser build, `fetch` to `API_BASE_URL` is answered by the
  engine worker over a small request/response RPC on `postMessage`, with
  the same paths and response shapes. Screens don't change.
- The Express routes become engine functions; their handler code mostly
  moves as is, minus the HTTP parsing.
- Media URLs become object URLs from the media store (spec 05).

## AI

- Text calls use the `openai` SDK from the worker with
  `dangerouslyAllowBrowser: true`.
- Transcription takes a `Blob` in place of a file stream.
- **Keys** (decision D7): entered on each device and kept only in
  `vy-install`.

## Scheduled work

| Job in Node | In the browser |
| --- | --- |
| hourly: watch the recordings folder | gone; replaced by in-app recording (decision D11) |
| hourly: synchronize | replaced by the sync triggers in spec 04 |
| hourly: diary summary | kept, run under a lease (below) |
| daily 02:00: `volodyslav-daily-tasks` | can't run in a browser (decision D10) |

The scheduler code stays. It runs in the engine worker while the app is
open. After downtime, each task runs at most once when it resumes, and
missed runs are not made up (`docs/specs/scheduler.md`).

### Leases: `R/jobs/<job>`

So two devices don't both run the hourly diary summary:

```json
{"format":1,"job":"diary-summary","period":"2027-01-05T14","device":"<dev>","until":"2027-01-05T14:40:00Z"}
```

1. `get` the lease. If `period` is the current period and `until` is in
   the future and `device` is someone else → skip this period.
2. Otherwise write a new lease for this period with `until = now + 30 min`:
   `modify ifSha256=<what was read>`, or `create` if absent.
3. Success → run the job. `content_mismatch` / `object_exists` → someone
   else got it → skip. An unknown outcome is settled by reading the lease.
4. A device that crashes mid-job leaves a lease that expires.

On the Skrynia transport this replaces `VOLODYSLAV_ANALYZER_HOSTNAME`: any
device that is open at the right time does the work. One object per job.

## Notifications

`termux-notification` (errors and warnings) becomes an in-app message,
plus the Notification API when you allow it.

## How this branch builds it

`VOLODYSLAV_BROWSER_ONLY=1 npm run build` (in `frontend/`) makes the browser
build. The Node server build is unchanged.

- **Engine code is the backend's code.** `frontend/vite.config.js` points
  `fs`, `crypto`, `path`, `os`, `child_process`, `util`, `express`,
  `multer`, `pino` and `pino-http` at `backend/src/browser/shims/`, so the
  routes, the graph and the Skrynia transport run unchanged.
- **Files** (`backend/src/browser/virtual_fs.js`): a file system over one
  IndexedDB Level database. A directory that a Level database opens is
  *mounted* on its own IndexedDB database; renaming the directory remaps
  the mount, which is how a staged replica is swapped in. A file's contents
  can be dropped while its entry stays, and its media library
  (`backend/src/browser/media_library.js`) drops and restores a synced
  photo's or recording's contents
  ([skrynia-local-storage-limit.md](skrynia-local-storage-limit.md),
  "Media").
- **Host** (`backend/src/browser/host.js`): installs that file system,
  sets the environment and returns root capabilities.
- **Worker** (`frontend/src/engine/worker.js`, built as
  `engine-worker.js`): opens the host, mounts the same routers as the
  server (`server.routeMounts`) on the express shim, and synchronizes
  every 60 seconds, deleting blobs no stub names after each
  synchronization. It answers a `storage` message with what the database
  stores and what `navigator.storage.estimate()` reports
  ([skrynia-local-storage-limit.md](skrynia-local-storage-limit.md),
  "Counting bytes").
- **Databases**: the host's Level capability opens `browser` databases,
  which keep value rows of 4 KiB or more in a shared `blobs` table and
  count their stored bytes; Node's opens `node` databases, which do
  neither.
- **Page**: the starter (`frontend/src/starter/starter.js`) takes the Web
  Lock `volodyslav-engine` and picks the build ("Installing and updating the
  app"); the build's `boot` entry (`frontend/src/engine/boot.js`) starts its
  worker, and its `main` entry (`frontend/src/browser_main.jsx`) wraps
  `fetch` so calls under `/api/` go to the worker
  (`frontend/src/engine/bridge.js`). A second tab is told the engine runs in
  another tab. The starter's service worker (`frontend/src/starter/sw.js`)
  answers element requests (photos, recordings) through the tab that runs
  the engine: it asks every tab of the app (each window under the app's own
  address, never another page of the site), and only the tab that holds the
  Web Lock `volodyslav-engine` and runs the engine answers
  (`answerServiceWorker` in `bridge.js`), so a request from a second tab,
  or a photo opened in a tab of its own, reaches it. (Chosen over the
  browser's list of locks, `navigator.locks.query()`, whose client ids
  Chromium gives in a form no client of `clients.matchAll()` has.)
- **Joining**: opening an invitation link (`#k=...`) joins this browser,
  and the fragment is removed from the address bar once the link has
  opened. A join writes nothing until it has read and checked the
  invitation, and writes the transport store beside its place, moving it
  there once it holds the settings (`skrynia_sync/join.js`), so a join
  that fails, with vau.place out of reach or the tab closed halfway,
  leaves the browser not joined, and the link opens it later. A failed
  join says why in plain words (`frontend/src/JoinFailed.jsx`): vau.place
  out of reach (nothing changed, "Try again"), this browser already holds
  a diary (what that means, "Open my diary"), the link expired or another
  device opened it (make a new link), or the storage is full.
- **Version**: the build carries its version, from `git describe` at build
  time, as a constant (`VOLODYSLAV_BUILD`, which `backend/src/version.js`
  reads in a browser build), and lives in its own folder `b/<version>/`.
  No build keeps its version in the virtual file system all builds share.
- **AI keys**: each device enters its own OpenAI and Gemini keys in Manage
  Config, under "AI keys on this device"; the page keeps them in
  `localStorage` (`volodyslav-openai-key`, `volodyslav-gemini-key`) and
  never syncs them. The engine gets them in its environment when it starts,
  and saving them hands them to the running engine too, so the next AI call
  uses them without a reload. An AI call without its key fails with words
  that name the missing key and say to add it there
  (`backend/src/browser/device_keys.js`), never with an environment
  variable's name.
- **AI libraries** (`backend/src/ai/browser_build.js`): the worker runs the
  browser builds of the OpenAI and Gemini libraries. The OpenAI client is
  made with `dangerouslyAllowBrowser: true`. A recording goes to Gemini's
  upload as a `Blob` and to OpenAI's transcription as a `File` with the
  recording's own name, both typed by its extension (`.webm` is
  `audio/webm`, `.m4a` is `audio/mp4`, `.wav` is `audio/wav`), the type a
  Node installation sends for the same file. The virtual file system's
  read streams say "open" or "error" as Node's do, which live-diary
  transcription waits for, and the host makes the temporary directory
  (`os.tmpdir()`, `/tmp` in a browser) at start, where live-diary
  transcription writes each audio window.

Known gaps on this branch: the AI calls were tried in headless Chromium
against local stand-ins for Gemini and OpenAI only, never against the
services themselves, so whether they answer requests from a browser
(their CORS headers, and the headers of Gemini's resumable upload) and
how well they transcribe each browser's recordings is untried; Firefox and
Safari were not tried.

## Installing and updating the app

- Built with base `/a/volodyslav/` (the existing `VOLODYSLAV_BASEURL`
  build setting supports a sub-path).
- Released like Kawun: a release command uploads the build under
  `apps/volodyslav/releases/<id>/`, publishes each file, then switches
  `apps/volodyslav/active.json`. The program ID the app uses for
  `/_skrynia/` comes from the invitation link.
- The starter's service worker keeps the starter's files, and each build
  keeps its own cache, so the app opens offline ("An update is one switch",
  below).
- A new release may carry a Journal migration. The migration runs locally
  on first start of the new version; the device then publishes in the new
  version. Devices on different versions don't sync until both have
  updated.
- Every build is a new version (its `VERSION` comes from `git describe`),
  so every update runs the version migration. In a browser it takes no
  checkpoint of its own (`migration_checkpoint.js`,
  `checkpointMigrationWhereKept`): a Node installation renders its
  database into its Git checkpoint repository before and after a migration,
  and refuses to migrate a copy older than the one it saved there, but a
  browser has no Git, and its database is never replaced by copied files
  (a browser starts from a join). What keeps a browser's update safe is the
  migration itself: it builds the new version in the inactive replica and
  switches the replica pointer only once that replica is verified, so a
  failed or interrupted update leaves the old replica in use, and the old
  build runs on it ("An update is one switch", below). One that fails
  before its switch clears what it built in the inactive replica
  (`clearReplicaLeftByFailedMigration` in `migration_checkpoint.js`): on a
  full storage that half-built copy is the very space the browser lacks,
  and the next try builds it afresh anyway. The clear is best-effort; one
  the storage refuses, or one a kill stopped (the tab closed), is left for
  the next open by the data's build, which clears an inactive replica
  that holds rows and is no faithful mirror (`replica_mirror.js`), at
  whichever version: the half-built copy of a migration killed in its
  first phase is still at the old version, as the new version is written
  late, but its writes dropped the marker
  (`browser_engine_open_leftover.test.js`). That loses nothing, as the
  active replica holds every write and a staged synchronization makes a
  replica that is no faithful mirror a whole copy anyway. The data's build
  opens as it is either way.
  After the switch a
  browser clears the old version's replica (`cutOverMigration`, and at the
  next start
  `clearReplicaLeftByCutOver` when a crash stopped the cut-over before the
  clear, both in `migration_checkpoint.js`): no drop may free its rows, and
  the next staged synchronization would replace it whole anyway. The
  device's published Journal on vau.place is its record of the old version
  beyond that. A Node installation keeps the old replica as the inactive
  one until the next synchronization stages over it.
  `browser_version_change.test.js` runs such an update through the browser
  host with Git unavailable, on two browsers with entries, and checks that
  every entry, value and Journal record is kept and that the two synchronize
  afterwards (the first synchronization after the updates fails only for the
  peer still published at the old version, spec 08).
- With a storage limit, an update under the identity codec, which every
  release uses today, carries dropped values and dropped Journal ranges into
  the new replica as they are and fetches no value; its whole-history scans
  still read dropped Journal ranges from the cache folder. A migration whose
  codec rewrites records also fetches every dropped value and range it
  rewrites. So an update of a browser with dropped Journal rows needs
  vau.place once: offline, the new build is tried and stays away, and the
  old build opens and saves entries as usual; the next start while vau.place
  answers runs the update
  ([skrynia-local-storage-limit.md](skrynia-local-storage-limit.md),
  "Migrations, rebuild and reset"). The same holds for a browser with a
  dropped value, which a migration may fetch.

### An update is one switch (built, Dec 29)

Lemko's rule (Dec 29): an app update is one atomic operation; no version is
swapped if the update failed.

**What it guarantees.** The code that runs is always the build of the
version stored in the data. An update builds the new version beside the old
one and switches with one write; until that write the old version is
untouched and the old build opens it, after it the new build does. A failed,
skipped, killed or offline update leaves the data at the old version, and
the old build opens it, also on a full storage, so an update can never lock
the user out: reading the stored version writes nothing, and opening writes
nothing it needs, as it repairs what the storage allows and skips a repair
the storage refuses ("Storage full", below). What a failed update built is
cleared as far as the storage lets it, and what an update killed before its
switch had built is cleared at the next open, by the data's build. Whatever the starter's registry says, or
whether it is there at all, is only a hint: every build's engine opens only
its own version or answers the stored one, so the wrong build never opens
the data, and the starter tries the builds here until the data's own opens. An
update moves the data only to a build whose name proves it newer than the
version the data is at, so the data never moves to an older build, with
the registry or without it: the starter chooses so, and each engine
migrates only from a version its own is provably newer than, by the same
`isOlder` (`frontend/src/engine/migrate_from.js`), whatever it is asked.
Only when the data's build is neither here nor on vau.place does nothing
open, and the page says so. Nothing saved is ever lost on any of these
paths. The same holds for data that arrives after a build opened, as a
restore link's does: only the build of its version restores it, and the
starter opens that build and later runs the update; where that build is
neither here nor on vau.place, nothing opens, nothing is written, and the
data stays on vau.place ("A join or a restore link", below).
The switch comes before the new build has shown that it can open its
screens: its engine migrates and opens, and only then are its screens
loaded. If a release's screens fail after its switch, the data stays at the
new version, as no build may move it back, and the user sees the plain page
that the screens of this version did not load, with "Try again", until a
fixed release arrives (step 5); no data is lost. Likewise, if the new build's
engine fails to start after its switch, it serves nothing and answers
`failed` (`engine_open.js`), and no screens mount on it: the page says that
the data was updated to that version, which then stopped, that nothing saved
is lost, with "Try again", which opens that build again; no other build is
tried, as none opens the data at that version. The same holds at every
later start until one goes through: the open decision starts the engine on
a database at its own version before it answers `open` (with no database
yet it starts nothing, as a restore link's data may wait for vau.place),
and a start that fails answers `failed`, so the page says that the version
the data is at stopped as it started, that nothing saved is lost, with "Try
again", and no screens ever mount on an engine whose every request would
fail.

| Registry | Builds here | Stored version | Storage, network | What opens |
|---|---|---|---|---|
| present | live whole, no update due | live | any | live; it writes nothing it needs, and repairs what the storage allows |
| present | live and next whole, update due | live | room, online | next, after its migration and switch; old builds then pruned |
| present | live and next whole, update due | live | offline, data holds a dropped value or range | live; next stayed away after a five-second check, wrote nothing, and is tried at every start |
| present | live and next whole, update due | live | fills during the migration | live, writing nothing it needs; next failed before its switch, cleared what it built, waits a day (`storage-full`) |
| present, but its write fails | live and next whole, update due | live | full | live; the update is not tried, as its try can't be marked |
| present | next broken (crashes, doesn't load, skipped, tab ended) | live | any | live; next waits a day, or "Try again" |
| present | live and next whole, update due | live | next's start fails after its switch | nothing mounts: plain words that the data was updated to next, which stopped, and that nothing saved is lost, with "Try again", which opens next |
| present | live whole | live | live's start keeps failing | nothing mounts, at every start until one goes through: plain words that the version the data is at stopped as it started, that nothing saved is lost, with "Try again"; a fixed release is looked for meanwhile |
| present | live, next | next (switch made, then a crash) | any | next: live answers that the data is at next |
| present | any | a version no slot names | any | that version's build, fetched if not here |
| absent | some whole builds | any | any | the newest whole build if it is the data's; if its name proves it newer, it is tried at once as the update from the data's version, and on a failure the data's build opens; if it is older, or of no known order, the data's build opens; if it crashes, each other whole build in turn |
| absent | none whole (lost with the registry) | older than the newest release | online | the newest release, tried at once as the update from the data's version; on a failure, the data's build, fetched |
| absent | none whole | any | online, the newest release crashes | nothing: no engine could say the stored version and no whole build here could; plain words with "Try again", never offering the broken release as the fix; the next release that starts opens the data's build |
| any | any | none, joined with a restore link whose data is at another version | online | that version's build, which restores the data with its own code; the build that joined restores and writes nothing; the update from that version at a later start |
| any | any | none, joined with a restore link whose data is at another version | offline | the newest build opens and writes nothing; the restore waits, and is refused at another version once vau.place answers, which starts again as above; a save meanwhile answers 503 in plain words, and what was typed stays |
| any | any | none, joined with a restore link whose data is at a version whose build is neither here nor on vau.place | any | nothing, whatever the order of that version: nothing is written, the data stays on vau.place, and plain words say that the link's data is at a version this browser can't open, with "Try again" for a browser offline, and that clearing this site's data loses nothing here before a plain invitation link |
| present | next whole, a file of it changed since (bytes not its hash's) | live | any | the file is fetched again before next is tried; if it can't be, live |
| present | next whole, published again with other bytes | live | online | the next look fetches again each file that doesn't match the new `build.json` |
| any | live whole, a file of it damaged in its cache | live | online | its screens or entry fail to load: plain words with "Try again"; the look that page starts checks every file of live and fetches again what doesn't match, so "Try again" opens it |
| any | live whole, the tab killed while a damaged file of it was fetched again | live | offline, then online | the damaged file is still there, never a gap: offline the same plain words with "Try again"; online the look fetches it again past the cache |
| any | live's cache holds its `build.json` but lacks a file, or its `build.json` is damaged | live | online | live opens (the file, or `build.json`, read from vau.place past the cache); the first look fetches again what is missing or damaged |
| names a build deleted here | others whole | that build's | online | that build, fetched from vau.place |
| names a build deleted here | others whole | that build's | offline | another whole build here if it is the data's own; else plain words, nothing opens |
| any | live partly here | live | online / offline | live, its files filled in / as above, as missing |
| any | none, or no database yet | none | online / offline | the newest build / plain words, "Try again" |
| any | data's build whole | live | full | live, writing nothing it needs; a save, delete or restore answers 507 in plain words |
| any | data's build whole, its open hangs | live | any | after twenty seconds plain words with "Try again" |

The details follow.

- **The switch** is the version stored in the database, and nothing else.
  A migration builds the new version in the inactive replica and moves the
  replica pointer in one write (`cutOverMigration` in
  `migration_checkpoint.js`, the batch that puts `_meta/current_replica` in
  `root_database.js`). Before that write the data is at the old version,
  untouched; after it, at the new one. Which build's code runs always
  follows the stored version.
- **Builds side by side.** Each browser build lives in a folder of its own,
  `b/<version>/` (its Vite base, so every chunk and the engine worker load
  from there), with a `build.json`: contract 1, its version, every file, its
  two entries `boot` (starts the engine, `frontend/src/engine/boot.js`) and
  `main` (the screens, `frontend/src/browser_main.jsx`), its style
  sheets, and the SHA-256 of every file as written. In the browser each
  build has its own cache, `vy-build-<version>`, filled past the HTTP
  cache; a file whose bytes don't match its hash is fetched once more, and
  if it still doesn't match the download fails, so a build served or
  fetched wrong is never complete and never tried. A `build.json` that
  lacks the hash of any file it lists is no build this starter runs. Each
  download checks the files already in the cache too, and fetches again
  each whose bytes don't match, so a cache refilled from elsewhere (the
  service worker serves a file missing from a build's cache from vau.place,
  unchecked) never holds two builds under one name. A file is fetched with a
  mark in its query (`vy-past-cache`, `pastCache` in `registry.js`) that the
  service worker passes straight to the network, as it answers every other
  request for a build's file from that build's cache first, so the fetch
  reaches vau.place; the file fetched is put over the one held, never after
  deleting it, so a download killed at any point leaves each file as it was
  or as it is to be, never missing. A build's `build.json` that the service
  worker answers from the cache but that can't be read there, or is of
  another version, is fetched the same way (`fetchBuildManifest`), so a
  damaged one reads as missing at no start online. A live build whose cache
  holds its `build.json` but lacks a file it lists, or holds a damaged
  `build.json`, counts as damaged: every look for updates checks it again
  (`holdsEveryFile`), as the service worker fills such a file in from
  vau.place unchecked, keeps it nowhere, and offline the build would not
  start. A download takes each file it lacks from another
  build's cache here, a half download included, that holds a file of the
  same name with the bytes the `build.json` names (most files of two builds
  are the same bytes under the same name), and fetches only the rest. An attempt that may
  migrate the data (an update, `asUpdate` included) runs only from a whole,
  checked cache: the starter puts the build through that download first,
  and tries it only if it ends whole, as offline it does when every file is
  here and checked; a plain open, which migrates nothing, may still take a
  missing file from vau.place. The engine worker's name holds no hash, and
  its built-in version decides what it migrates, so its boot entry tells it
  the version the entry is of, and the worker refuses to open when its own
  differs; the starter likewise refuses an engine whose build is not the
  version it started (`readEngine` in `starter.js`). A file is kept with its
  content type alone of the server's headers, as what is kept is the
  decoded bytes: a gzipped answer's length and encoding would not describe
  them, and some browsers then serve the file cut short or refuse it. The
  service worker keeps the starter's files the same way. It fills its
  starter cache at its install, and again whenever it is asked for a
  starter file that cache lacks, as a browser may clear Cache Storage and
  keep the service worker (Chromium does): it answers that request from the
  network and fetches every missing starter file past the HTTP cache,
  keeping only those whose bytes match the hashes it was released with
  (`refill` in `sw.js`), so the app opens offline again.
  A new build is downloaded beside the old one; nothing is replaced. The
  release tree (`frontend/build/release_layout.js`): the starter at the app
  root, a root `build.json` naming the newest build, and the `b/` folders.
  The build fails when any chunk, the engine worker's included, still
  reads `globalThis.VOLODYSLAV_BUILD`, or when an entry (`boot`, `main`,
  the engine worker) holds no version, so a build whose constant was not
  substituted, whose engine would answer no version, is never released
  (`unsubstitutedBuildConstant` in `release_layout.js`).
- **The starter** belongs to no build and never touches the data: the page
  `index.html` with `starter.js`, `choose.js` (its choices, with no input or
  output of their own), `registry.js` (Cache Storage), `mount.js` (the
  screens and what they learn of the starter), `contract.js` (how an
  entry announces itself; an entry loaded once in a page answers what it
  announced then, as a module runs once per page), `lock.js` (the Web
  Lock) and `page.js` (what the page says), and the service worker
  `sw.js`. The release step lists every other starter file in `sw.js`
  with the SHA-256 of its bytes as written, and
  names its cache by a hash of that list; the worker installs only once
  every file it fetched past the HTTP cache (`cache: "reload"`) matches its
  hash. So a release published halfway, serving files of two starters, is
  never installed: the old worker keeps serving the old starter, and the
  browser tries the new one at a later start. (Chosen over bundling the
  starter into one file: the list also covers `index.html`, the manifest
  and the icons, and it replaced the second file list `sw.js` kept.) Every
  start also asks the browser to look for a new worker. If the starter never
  runs, because a file of it is broken or missing, `index.html` itself shows
  after a script error or eight seconds that Volodyslav did not start, with
  "Try again", asks for a new worker at once, and reloads as soon as one
  takes over, so a fixed starter is taken in the same visit. Until the
  starter shows anything the page says "Starting Volodyslav…", also during
  the lock wait of a reload and in a duplicated tab. It keeps two slots in
  `vy-registry`: `live`, the build the data was last opened with, and `next`, the newest
  complete download. The
  registry is one entry, written with one `put` of the whole, never deleted
  first, so a tab that closes during a write leaves the old entry or the
  new one. If
  the registry is gone, it is made again from the complete build caches
  there, the newest as `live`: its engine opens only its own version or
  answers the stored one, so offline the data's build still opens, and if
  that newest build is a broken one (a former update that failed), the
  other complete builds are tried (retries, below). With no complete build
  either, the newest release on vau.place is tried. A build tried with
  nothing to migrate from that stays away from data at another version is
  tried at once as the update from that version, in the same start, where
  its name proves it newer than that version (step 5), the registry names
  no other `next`, and the retries below allow it (`asUpdate` in
  `choose.js`): so a browser whose registry is lost, or never
  lasts between starts, still updates, and is not left on the old version
  for good. The camera hop's page tries no such update either. (WebKitGTK's
  automation sessions drop every Cache Storage entry of a site once no page
  of it is alive, keeping only the caches' names, while IndexedDB stays; an
  earlier starter also tried the builds those bare names gave, their files
  fetched from vau.place. That was dropped in the review of Dec 30: no real
  browser keeps a cache's name without its files, and a name alone is no
  whole, checked build. Such a session opens the newest release, which
  opens or answers the stored version, and that build is fetched.) A build counts as
  downloaded once its `build.json` is in its cache, put after every file it
  lists.
  1. It takes the Web Lock `volodyslav-engine` before any engine starts and
     holds it for the life of the tab. Another tab shows "Volodyslav is open
     in another tab" with "Use it here", which starts it afresh ("One engine
     per browser profile"). So no tab runs another build during a cutover.
  2. If an update waits and is due (retries, below), it loads `next`'s `boot`
     and asks its engine to open with `migrateFrom: [live]`
     (`openEngine(migrateFrom, signal)`). While it runs the page says
     "Updating Volodyslav…"; after twenty seconds it offers "Skip for now":
     the signal ends the update's download (its fetches, and the wait for
     the start's early download of the same build) and the update's worker,
     and the starter opens the build of
     the version the data is at, in the same page (the update's entry, loaded
     already, is not loaded again). That is safe whenever it happens, as the
     switch is one write, made or not. A skipped update counts as a failure
     (retries, below). The starter sets no time limit of its own, as a long
     but valid migration on a slow phone is no failure. The page the camera
     hop loads in the middle of a photo (its address has
     `request_identifier`) tries no update: it opens the data's build as it
     is. The engine reads
     the stored version (`readStoredVersion`, the root database alone, no
     graph) and opens at its own version or with no database; migrates from
     a listed version that its own version is provably newer than
     (`frontend/src/engine/migrate_from.js`, by the starter's own `isOlder`);
     and otherwise stays away, writes nothing, and answers the stored
     version (`backend/src/browser/engine_open.js`). A start that fails after
     the switch answers `failed`, and the starter mounts no screens on it
     (above). The worker holds its own Web Lock before it opens anything
     ("One engine per browser profile"). Before it
     opened, the worker refuses every request, synchronization and timer, so
     nothing starts a migration by itself (`frontend/src/engine/worker.js`),
     and only once it is to open or migrate does it set up its log in the
     virtual file system all builds share; a log that can't be set up stops
     nothing. Its own version is a constant of its build, so opening the
     data's own build needs no write, whatever an update tried before wrote: it
     clears what an update killed before its switch left and mends what it
     finds, as far as the storage lets it, and skips what the storage
     refuses.
  3. If the engine stays away, its worker dies, or the build's files are
     missing, the starter ends that worker and opens the build of the stored
     version, with nothing to migrate from; a build that stayed away with
     nothing to migrate from, where no other `next` is named and its name
     proves it newer than the stored version, is first tried as the update
     from it (`asUpdate`, above). A build whose `build.json` is
     here or on vau.place but whose entry does not load is a fault of that
     build: it counts as its failure (an update waits a day; the data's own
     build says it could not start, with "Try again"), never as files
     missing. An engine worker that stops as it starts, as a damaged file
     of it does, is said in plain words with the browser's own text only in
     brackets (`openEngine` in `boot.js`); an entry that did not load is
     said in plain words alone, as the browser's own text there is the
     file's whole address. Both say that nothing saved is lost, and, as
     every page that says nothing could start does, that a fixed version is
     looked for on vau.place and tried when "Try again" is pressed
     (`startFailedWords` in `page.js`).
     A join whose link's data is at another version says, while the page
     starts again, that Volodyslav starts again to open the link's diary with
     the version it is at, never that the diary is loaded, as that build may
     not be had (`browser_main.jsx`). The data's own open that runs twenty seconds says that it is
     taking long, with "Try again", which starts afresh; there is nothing
     to skip to, and it may still open. That version is recorded as
     `live` as soon as an engine answers it, whether or not its build then
     opens, so a later update migrates from it. After a crash at any point
     the next start does the same, so code and data always match.
  4. It mounts only the build whose engine opened (`mount` refuses an engine
     of another build), records it as `live`, and only then deletes the
     caches of every build but the one it opened and those the registry
     here names, read as it is here: when the write that names the opened
     build `live` fails (a full storage), the builds the registry still
     names stay, as the next start may try them, and every other build goes
     all the same, as the space it holds is what the storage lacks; where
     the registry can't be read, nothing is deleted. Each look for updates
     (step 5) deletes them likewise whether or not its download works
     (`lookForUpdates` and `pruneAfterLook` in `registry.js`), so a download
     that fails for a full storage, offline or halfway holds back no space
     the old builds take. The newest release's half download stays, also
     on a look that could not read the release, so the next look goes on
     with the files it already has; an older one's goes.
  5. As each start begins, once it holds the lock and before any build
     opens, it starts downloading the newest release, where it may be the
     update, writing no registry (`downloadNewest` in `registry.js`), so a
     device used only in short sessions still gets it. Downloads of one
     build run one after the other in a page (`download`): one that finds
     another of the same build under way waits for it, and where that one
     makes the same `build.json` whole, takes its check as its own, so the
     update's own download of that build never writes its cache at once
     with the early one, and each file is checked once. Each fetch of a
     build's file or of a `build.json` fails, and is ended, once two
     minutes pass with nothing arriving, neither its answer nor any more of
     its body (`STALL_MILLIS` in `registry.js`): one that hangs then fails
     its download, so it holds back no later download of that build, and
     one that keeps receiving, however slowly, as a build's largest file
     over a slow phone connection, takes as long as it needs. A try's own
     download (`tryBuild` in `starter.js`) gives each fetch a signal that
     ends it when either that limit or "Skip for now" does. Once the start is
     done, and hourly while the app is open, it reads the root `build.json`
     (the first time after that early download), downloads a new build into
     its own cache, and records it as `next`. Every look checks all the
     newest release's files against its `build.json`, also when they are all
     here, so a release published again with other bytes is fetched again. A
     newer download takes the place of an older `next`. So with
     several releases waiting only the newest is tried, as one migration
     from `live`. It does the same when the screens of the data's build fail
     to load, or nothing could start (an engine that fails on its data):
     the page says why, in plain words (for screens that did not load: the
     screens of this version did not load, nothing saved is lost, and a fix
     is looked for on vau.place; the browser's own text only as a details
     line), and when the storage is too full for a fix to download, it says
     so on that page. The look such a page starts also checks every file of
     the live build and fetches again what does not match (`recheck`), so a
     file damaged in its cache is mended before "Try again". Any other look
     does so at most once a day (`recheckDue` in `choose.js`; the time of
     the last check that left the live build whole is kept in the registry
     as `checked`, as far as the storage lets it), so a damaged file that
     stops nothing at the start, a style sheet or a chunk loaded later, is
     found and fetched again too. The page comes
     with "Try again", which starts afresh and tries a
     downloaded update whatever its last try said; the page names a
     download as what is tried next only when this start did not try it,
     so a build that just failed is never offered as the fix. Pressed, it
     says that it looks for a new version, starts a fresh look for updates,
     after any that runs (looks run one after the other), and waits for it,
     at most a minute, so a fix being downloaded, or one vau.place has once
     a browser that was offline is back online, is the one tried with one
     press. So a fixed release still
     arrives. A live build that can't be made whole doesn't hold back the
     newest one. It takes as `next` only a version whose name proves it
     newer than `live`, the version the data is at (`mayBeNext` in
     `choose.js`): the order is that of `git describe` names, by the commit
     count after the tag when both names have the same tag, and by the tags'
     numbers when both tags are numbers (`v0.1.0-9009-g…` before
     `v0.2.0-2-g…`; a name with no count is its tag at count 0); other
     pairs are not ordered, and a release of no known order is never taken
     as an update. As the data only moves forward, no version that was live
     here before is newer than `live`, so this holds whatever the registry
     remembers, also once it is lost or made again. Lists of builds (the
     newest whole build a registry made again takes as `live`, the order
     other builds are tried in, the newest half download) are kept newest
     first in one order whatever order the caches are listed in, names of
     no known order last (`newestFirst`).
  6. A browser with no database yet starts the newest build.
- **Retries** (Lemko's picks, Dec 29, simplified after review). Before a
  migration that may need vau.place, because the data holds a dropped
  Journal range or a dropped value, the engine asks vau.place one small
  question with a five-second limit, and none at all when the browser knows
  it is offline, so an offline start doesn't run most of a migration first.
  After a try failed for want of vau.place, the check's or during the
  migration, the update is tried at every start. After any other failure
  (no migration from the stored version, an error, a crash, an entry that
  does not load, a skip, a try the tab or browser ended, which is recorded
  as `interrupted` before the try begins) it is tried once a day. "Try the
  update again" in Settings, or "Try again" on the page that says nothing
  could start, tries it at once. These rules live in the registry, the
  mark that a try was interrupted and the time of the last failure, so a
  registry lost before a start loses them: a broken update whose build is
  still here is then tried again at that start, as a guess tried at once
  as the update (`asUpdate`), and in a browser that loses its registry
  before every start (WebKitGTK's automation sessions, above) at every
  start. Each such try fails before its switch or goes through, so the
  data's build still opens and nothing is lost; the start only takes
  longer. No more is kept for that: only a browser that loses Cache
  Storage is affected. Settings shows plainly that an update
  waits and why it hasn't started (`frontend/src/ConfigPage/UpdateCard.jsx`).
  A start tries the update, the build the registry names, and the build of
  the version the data is at (and, where no other `next` is named, a build
  that stayed away and whose name proves it newer, as the update from that version); whenever that gives up (an engine that
  crashes or does not load, an answer naming a build already tried, the
  data's build missing), it tries each other whole build here once, newest
  first (`completeBuilds` in `registry.js`, `orAnotherBuild` in
  `choose.js`, which gets that list, so every choice is in that one
  module). Only the build the registry names as `live` is ever said to be
  missing; a guess whose files are gone is one more build that did not
  open. Their engines
  open only their own version or answer the stored one, so a guess that
  fails never keeps the data's own build from opening, and nothing opens
  the data at another version. It never opens the same build twice with
  nothing to migrate from.
- **Storage full.** Opening the build of the stored version again needs no
  write (step 2), so with this browser's storage full the data's build
  opens and shows every entry. A write the storage refuses fails with a
  `QuotaExceededError`, often with no message (a `DOMException`, code 22),
  or in Firefox also with the file error `NS_ERROR_FILE_NO_DEVICE_SPACE`.
  Right after an IndexedDB connection's transaction failed so, Firefox
  refuses that connection's next write with an `InvalidStateError`, "A
  mutation operation was attempted on a database that did not allow
  mutations.", and takes writes again after it (a probe on Firefox ESR 128,
  Dec 30: the test round's saves and lists that answered 500 after an
  update under a near-full limit were these); that counts as the same
  refusal. Firefox refuses so also where it lets the site read its
  storage but not write it at all (storage blocked, not full), as at a
  database's open. The engine does not tell the two apart, as that would
  need a second look at the storage's usage at every refusal, so the page
  then says that the storage is full: the wrong cause, but no wrong step,
  as nothing saved is lost either way and freeing space harms nothing
  (review of Dec 30). The engine knows each also as the cause of another error, a
  failed file write, create, copy, append or move included, as each keeps
  what the file system failed with as its cause
  (`backend/src/storage_full.js`, `backend/src/filesystem/`).
  A read that works out a value it would keep (the entry list, an entry,
  its photos, the diary summary) answers all the same when the storage
  refuses to keep it: a top-level pull whose commit, one atomic batch, a
  full storage refuses answers the value it computed, which is kept
  nowhere and computed again at the next pull (`withRecomputableCommit` in
  `incremental_graph/pull.js`). Only the top-level node's commit is let go
  so: a nested pull's value is what its parent's commit names, so a refusal
  there fails the read, which is then answered 507 as below. So with the
  storage full the entry list shows every entry also when it was never
  listed since the last saves (`browser_engine_open_storage_full.test.js`).
  A request that needed such a write, an entry save, delete or restore,
  saving the config or the ontology, or a read whose nested pull could not
  keep its value, is answered
  507 with plain words wherever its route catches the refusal, never a bare
  500 (a first save, delete or restore whose list has no value yet too: a
  merge materializes its node by a pull whose commit must land,
  `internalPullCommitted` in `incremental_graph/pull.js`, so the refusal
  reaches the route as that refusal; `browser_merge_storage_full.test.js`),
  and the entry form and the entry list show them: this browser's storage
  is full, nothing saved before is lost, free some space on this device,
  and don't clear this site's data to make room, as that deletes every
  entry not yet on vau.place. A config, ontology or diary-summary save whose
  failure is such a refusal (`isStorageFullError` in `storage_full.js`),
  while its node's box still holds the value it set, sets the box back to
  the state it has before any save (`writeBoxedNode` in
  `generators/interface/graph_api.js`), in which the node's computor keeps
  what is stored: the last value that committed. So no later read computes
  the node from a value that was never saved, also once there is space
  again and when two refused saves overlap; a box another save filled
  meanwhile is left as that save made it
  (`browser_boxed_save_storage_full.test.js`). A save that fails otherwise,
  as every failure on Node does, leaves its value in the box, which a later
  read computes the node from (`boxed_save_failure.test.js`). Reading the stored version writes nothing:
  the root database is opened to read only (`plainRead` in
  `makeRootDatabase`, `stored_version.js`), with no byte count loaded and
  no pointer, mark or index mended. Opening the data's build mends what it
  finds as far as the storage lets it: the byte count a refused save left
  to be recounted (its recount marker), the index of which blob each stub
  names, and a mirror marker that no longer describes the inactive replica
  are kept right in memory when the full storage refuses their writes, and
  mended at a later open (`recountAsFarAsStored`, `rebuildStubIndex`,
  `_watchFaithfulInactiveReplica`; `browser_engine_open_full_recount.test.js`).
  An engine that could not open for it all the same answers so
  (`frontend/src/engine/boot.js`; a start of the data's own build that
  fails so answers `failed` with the reason `storage-full`, `engine_open.js`): when the data's own build could not
  open, as opening it needed a write, the page says that this browser's storage
  is full and that nothing was lost, what to do, and "Try again". An
  update tried then fails before its switch (the old replica stays active), or goes through;
  either way the build that opens matches the stored version. An update is
  tried only once it is marked `interrupted` (retries, above): when that
  write fails, the update is not tried this start and the data's build
  opens, so an update that ends the tab or fails on the full storage does
  not run again at every start. One that failed for the full storage is
  recorded as `storage-full`, which Settings says plainly, and waits a day like other failures. What the
  starter keeps in `vy-registry` is a hint, and its writes are
  best-effort: when one fails (a full quota), the start goes on, the build
  of the stored version still opens, and a note above the app says plainly
  that this browser's storage is full and what it means. A look for
  updates that fails on the quota says the same. Firefox may refuse even
  to list or read the caches of a site that stores more than its share
  (persistent storage granted, the u7t round of Dec 30), with an exception
  of its own that is no `Error` (`NS_ERROR_FILE_NO_DEVICE_SPACE`, result
  `0x80520010`); then nothing can start, as the builds live in those
  caches, and the page says in plain words that this browser's storage is
  full, that nothing was changed or lost, and what to do, with "Try again"
  (`isQuotaError` in `page.js` knows it by its name, its result or its
  text, also as the cause of another error).
- **A screen that throws.** The screens of a browser build render inside an
  error boundary (`frontend/src/ScreenGuard.jsx`): a screen that throws as
  it renders shows the error in plain words with "Try again", which starts
  the app again and tries a downloaded update whatever its last try said.
- **A lost build** (Lemko's pick, Dec 29). The live build's files stay in
  their cache until a newer build is live. If the stored version's build is
  missing here, the starter fetches `b/<version>/` from vau.place; if it
  can't (its `build.json` is neither here nor could be fetched), it tries
  each other build here, whole ones first, newest first, whose engine opens only its
  own version or answers the stored one, so the data's own build opens if
  it is here under another name than the registry gives (a registry write
  that failed on a full storage can leave the registry naming a build
  already deleted). Only if none is the data's, it says so plainly and
  opens nothing, with "Try again" first; where the build's `build.json` is
  here but can't be read, and could not be fetched again, it says instead
  that the files are here and this browser's copy needs checking against
  vau.place once online (`uncheckedWords` in `page.js`). That page looks for updates as
  every page that says nothing could start does (step 5), checking the
  live build's files again, so the data's build is fetched as soon as
  vau.place has it and a newer release is downloaded meanwhile; its "Try
  again" starts a fresh look, waits for it, and tries a downloaded update
  whatever its last try said. Only then the reset
  steps (a restore link from another owner device), saying plainly that
  clearing this site's data deletes every entry saved in this browser that
  has not reached vau.place yet. It never opens the data with another
  build. The first visit offline and every other page that says nothing
  could start have "Try again" too.
- **A join or a restore link.** A browser with no database opens the newest
  build (step 6), whose screens show the page for a link. The engine answers
  the join only once it loaded what the link brings, the diary a restore
  link continues or a fresh one (`join` in `frontend/src/engine/worker.js`).
  A restore link's data is the old device's, at the version it last
  published, which may not be the build's. Restoring computes the database
  with the build's own merge rules and storage code, so in a browser only
  the build of that version restores it: before the restore reads or writes
  anything, the start reads the version the link's data is at and refuses
  another one (`refuseBrowserRestoreAtOtherVersion` in
  `backend/src/generators/interface/version_gate.js`), and the engine
  answers `restart`, serves nothing more, and the page starts again. The
  open decision of a browser with no database counts the link's data
  version, when vau.place says it within five seconds, as the version stored
  (`engine_open.js`), and marks its answer as the link's (`fromLink`), so
  the starter records nothing as live and opens that version's build,
  fetched from vau.place, which restores the data; a newer build then
  updates it as at any start. Where that version's build is neither here
  nor on vau.place (a lost device that ran Node, a dev build, any version
  never published), no build restores the data, whatever the order of that
  version: `isOlder` gives a real order only for published browser
  releases, as the release step publishes only descendants, so a version
  that is not one is not proven to come before any build, and a migration
  from it could move data to code that does not know what that version
  changed. No engine restores a link's data at another version, whatever
  it is asked to migrate from (`refuseBrowserRestoreAtOtherVersion`), and
  the starter asks none to (`choiceAfter` in `choose.js`). The start stops
  before anything is written, and the page says that the restore link's
  data is at a version this browser can't open, as its app files are
  neither here nor could be fetched from vau.place, that nothing was opened
  or changed and the data stays on vau.place, to press Try again once
  online if this browser is offline or vau.place could not be reached, and
  else that this browser holds no entries yet, so clearing this site's data
  loses nothing, and then to open a plain invitation link (not a restore
  link) made on an owner device (`linkMissingWords` in `page.js`; the
  join's store stays until the site's data is cleared, as a joined browser
  refuses another link). Once that version's build is published, Try again
  restores the data with it. A restore
  that could not finish at the join (vau.place out
  of reach) runs at a later synchronization or request under the same
  rule; the engine then tells the page to start again
  (`leaveIfOtherVersion`), and once the screens are shown the page asks
  first, with "Start again", so nothing typed is lost by a reload the user
  did not expect (`startAgain` in `frontend/src/engine/bridge.js`). A save
  made while it still waits for vau.place, which cannot be reached,
  answers 503, "This needs vau.place, which cannot be reached now.", as
  every failure of a route caused by a call to vau.place that got no
  answer does (`answerNeedsVauPlace` in `backend/src/routes/needs_vau_place.js`),
  and the entry form shows these words and keeps what was typed. A Node
  installation migrates at start, as before.
- **For the release step** (it is not in this repository): release names
  are `git describe` of a commit on the main line whose tag is a numeric
  v-tag (`v0.3.0`, never `v0.3.1-rc2` or `journal-production-ready`), and a
  browser build of a tree with changes not committed is named with
  `--dirty`, so it never takes a clean release's name. The release step
  publishes only a commit that descends from the current release and whose
  name `isOlder` orders after it; vau.place keeps every earlier release's
  `b/<version>/` folder published, and a published `b/<version>/` never
  changes (the release step refuses to publish over an existing folder; a
  browser checks the files it keeps against their hashes at each download
  too, above). The starter takes as an update only a version whose name
  proves it newer than the data's (step 5), so no browser migrates its data
  to a release that goes back, whether or not it ran the newer one and
  whether or not its registry lasted; a release whose name it can't order
  against the data's (a tag that is not numbers, a name that is no `git
  describe` version) is never taken as an update either, and such a browser
  stays on the version it has. As devices sync only within one version, it
  then no longer syncs with devices that updated; Settings says so plainly,
  with what to do (`refusedWords` in
  `frontend/src/ConfigPage/UpdateCard.jsx`): entries saved here since the
  other devices updated can't reach them by sync, so look on a device at
  the new release for the newest entry saved here, and clear nothing if it
  is missing (copy what is missing by hand first); then join this browser
  afresh with an invitation link. A restore link would bring back its data at the old
  version, which this rule keeps there. To undo a release, make a new one.
- **Rules every release keeps**:
  1. A browser migration cuts over once: one cutover per update, even across
     a chain of versions. Every chain today is one edge;
     `migration_runner.js` runs each edge with a cutover of its own, so a
     chain of two edges failing on the second would leave a middle version
     that no build opens. A future chain builds every edge in the inactive
     replica and flips once. `browser_update_cuts_over_once.test.js` checks
     that a browser update moves the replica pointer in one write.
  2. Shared state outside the replica has no version: the settings files,
     the transport store, the cache folder, the `blobs` table and its counts,
     the stored-byte counters, access times, `_meta`, and the photo store
     (the `PhotoStorage` IndexedDB database the camera hop writes and the
     page it returns to reads, which a later build may read too). A release keeps
     reading earlier formats there, and the root database stays openable by
     earlier builds as far as reading the stored version. Before its switch,
     an update writes shared state only in formats the build it migrates
     from reads, and nothing that build must write back before it can open:
     no build keeps its own version in shared state (it is a constant of the
     build), and opening a database writes nothing when nothing needs
     mending (`stub_index.js` marks the index only when it mends it).
     `browser_update_failed_full.test.js` opens with the old build after the
     new one failed halfway through its migration on a full storage.
  3. After the switch there is no local way back: the old replica is cleared.
     If the new build fails after a verified switch, the data is whole at the
     new version and a fixed release opens it.
  4. The starter is the one piece that updates outside this rule (its service
     worker takes over at once). It is safe because it never touches the
     data, keeps understanding every contract of the builds still cached
     (`CONTRACTS` in `registry.js` is a list), and installs only whole, every
     file matching its hash.
- **Assumed**: no browser has the vau.place browser build installed yet (its
  release waits for Lemko's word), so none runs the earlier, workbox-based
  service worker, which replaced the build in place.
- **The Node build is unchanged**: `frontend/src/sw.js` (workbox), the
  `VitePWA` setup and `registerSW` stay for it, and the engine's
  `lifecycle.js`, `migration_runner.js` and the Node branches of
  `migration_checkpoint.js` are untouched, so a Node install migrates at
  start with its Git checkpoint as before. `version.js` reads a browser
  build's constant only where one is set, which no Node install does, and
  the stub index (`stub_index.js`) exists only in browser databases.
- **Tests**: `browser_engine_open.test.js` (offline, and vau.place not
  answering: the new build stays and writes nothing, the old one opens and
  saves entries, also after reopening; online the update keeps every entry;
  the old build never opens data at the new version),
  `stored_version_dropped_value.test.js` (which data holds a dropped value),
  `browser_engine_open_storage_full.test.js` (with the storage full the
  data's build opens, an entry is refused in plain words, an update stays
  away and changes nothing, the entry list shows every entry though it
  can't keep what it computes, and every entry is there once there is space),
  `browser_engine_open_crash.test.js` (a crash at every write of an update:
  the next start opens the stored version's build, every entry kept, and the
  update goes through on its next try; a start failing after the switch
  answers `failed`),
  `browser_update_failed_full.test.js` (the storage fills up halfway through
  an update's migration: what it built is cleared, the old build opens with
  no write, lists every entry, refuses a save in plain words, saves once
  there is space; a build that stays away writes nothing on a full storage),
  `browser_update_cuts_over_once.test.js`,
  `browser_restore_other_version.test.js` (a restore link's data at another
  version is not restored by the build that joined, which writes nothing;
  the open decision answers that version, whose build restores it, and the
  update then migrates it, every entry kept; no other build restores it,
  even one asked to migrate from that version, and it stays on vau.place;
  offline the open goes on and the restore waits),
  `needs_vau_place_route.test.js` (a call to vau.place that got no answer is
  a 503 in plain words),
  `skrynia_join.test.js` (a join offline or killed before its store got its
  name leaves the browser not joined, and the link opens it afterwards),
  `sync_error_words.test.js` (devices at another version in plain words),
  and in the frontend `starter_choose`, `starter_registry`, `starter_sw`,
  `starter_page`, `starter_page_storage`, `engine_migrate_from`,
  `engine_worker_lock`, `UpdateCard`, `ScreenGuard`, `join_failed` and
  `restart_ask`.
  The two-build headless-browser scenarios run outside the repository
  ([skrynia-testing.md](skrynia-testing.md)).
