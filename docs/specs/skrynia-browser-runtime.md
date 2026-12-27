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
- Call `navigator.storage.persist()` at first start, and show a warning in
  settings when the browser refuses.
- Losing the local data is recoverable (re-join, spec 03), but unpublished
  captures would be lost, which is why publish runs after every commit.

`browser-level` iterators read in chunks and may not give a snapshot while
other writes run. The engine's own lock serialises maintenance; any place
that iterates while writing in the same operation must be checked.

## One engine per browser profile

Two tabs must not both open the database: Level's LOCK file doesn't exist
in IndexedDB.

- The engine runs in a dedicated Web Worker started by the tab that holds
  the Web Lock `volodyslav-engine` (`navigator.locks.request`, exclusive).
- Any other tab shows "Volodyslav is open in another tab" with a "Use
  here" button, which asks the first tab to close its engine and waits
  for the lock to be released (decision D14). It never takes the lock
  while the old engine may still be writing.
- A browser without Web Locks (`navigator.locks`) gets no engine at all:
  the tab says the browser cannot make sure Volodyslav runs in one tab only
  and names current browsers (`startEngine`, `frontend/src/engine/bridge.js`).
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
- **Page** (`frontend/src/engine/bridge.js`): takes the Web Lock
  `volodyslav-engine`, starts the worker and wraps `fetch` so calls under
  `/api/` go to the worker. A second tab is told the engine runs in
  another tab. `frontend/src/sw.js` answers element requests (photos,
  recordings) through the same tab.
- **Joining**: opening an invitation link (`#k=...`) joins this browser,
  and the fragment is removed from the address bar.
- **Version**: the build writes `VERSION` into the virtual file system from
  `git describe` at build time.

Known gaps on this branch: the AI keys are read from `localStorage`
(`volodyslav-openai-key`, `volodyslav-gemini-key`) with no settings
screen yet; audio recording sessions and transcription were not tried in
a browser.

## Installing and updating the app

- Built with base `/a/volodyslav/` (the existing `VOLODYSLAV_BASEURL`
  build setting supports a sub-path).
- Released like Kawun: a release command uploads the build under
  `apps/volodyslav/releases/<id>/`, publishes each file, then switches
  `apps/volodyslav/active.json`. The program ID the app uses for
  `/_skrynia/` comes from the invitation link.
- The service worker keeps precaching the app shell, so the app opens
  offline.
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
  failed or interrupted update leaves the old replica in use, and the next
  start runs it again. After the switch a browser clears the old version's
  replica (`cutOverMigration`, and at the next start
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
  vau.place once: offline, the migration fails before its switch, the app
  answers "needs vau.place" and the old replica stays in use, and the first
  request once online runs the update again
  ([skrynia-local-storage-limit.md](skrynia-local-storage-limit.md),
  "Migrations, rebuild and reset").
