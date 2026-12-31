# 09. Tests

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23. Picks used are listed in [skrynia-README.md](skrynia-README.md).

## Plain summary

The existing tests stay the main safety net. New tests cover the grant
protocol's failure cases, several devices syncing through a fake store,
the browser's own storage and tabs, and runs against a local copy of
vau.place.

## Layers

1. **Fake grant store (in-memory, Node).** `backend/src/skrynia/memory_store.js`
   is a faithful model of the operations Volodyslav uses: `get`, `head`,
   `create`, `modify` and `delete` with `ifSha256`, `list` with
   `limit`/`after`, `delegate`, `issueToken`, `revokeToken`, `revokeGrant`,
   the key grammar, path conflicts, quotas and the exact error strings.
   Fault injection:
   - lost acknowledgements after commit and before commit;
   - `busy` replies;
   - `content_mismatch` races between two writers;
   - an object deleted between `state` and segment reads;
   - a store, or one folder, rolled back to an earlier copy.

   It should be checked against the real grant service's qualification
   suite, so the fake doesn't drift.
2. **Existing Journal and graph suites.** They keep running on Git. The
   3-device convergence test runs again over the fake store
   (`skrynia_sync_convergence.test.js`).
3. **Protocol properties.** Over random schedules of N devices
   publishing, syncing, crashing and losing acknowledgements:
   - every device converges once publishing stops (Law 42; settles within
     2(H−1) syncs, Law 43);
   - no device's published state ever regresses;
   - every pinned read is a consistent cut;
   - garbage collection never removes something a live state names;
   - a second installation on one device folder is always caught;
   - a restore link opened in two installations yields exactly one
     restored writer;
   - a local database that lost its last published records is caught
     before it publishes again (`LocalRollbackError`);
   - a publish interrupted at any point resumes from its outbox with the
     same state and never publishes a staged, uncommitted record;
   - no segment or other object exceeds its size cap, even for a
     cutover-sized first publish and a multi-MiB record;
   - two devices that each add entries while offline both keep both
     entries in `all_events` after they sync.
4. **Browser storage.** The engine over `browser-level` with
   `fake-indexeddb` in Node: pointer-flip restore, reopen after reset, and
   iteration while writing (spec 06).
5. **Real browsers (a few tests).** IndexedDB durability across reloads,
   the Web Lock between two tabs, the offline start, and one full
   capture → publish → other browser sees it, against the local copy.
6. **Local copy of vau.place.** A grant service on a local port, serving
   the built app at `/a/volodyslav/` and grant frames at `/_skrynia/`:
   join with an invitation, publish, sync two browsers, upload a large
   recording, and revoke a device. Never production.
7. **Volume.** `volodyslav skrynia-volume` on real data (spec 10). These
   numbers decide decision D13.

## Browser checks on this branch

- Jest: `browser_virtual_fs`, `browser_engine_host` (two browser hosts on
  one memory store share records; restore through a staged directory) and
  `browser_routes` (the real routers on the express shim).
- Playwright against a local stand-in for vau.place (static app plus a
  memory grant store, outside the repository): two Chromium profiles join
  by invitation links; an entry added in one shows in the other and stays
  after a reload; a photo added in one loads in the other through an
  `<img>` element; a second tab is turned away; reset targets list the
  other device.
- Updates (Dec 29, [skrynia-browser-runtime.md](skrynia-browser-runtime.md),
  "An update is one switch"). Jest: `browser_engine_open` and
  `browser_engine_open_crash` (two releases over one browser's stored
  state: offline and not-answering tries that write nothing, a crash at
  every write of an update), and the starter's `starter_choose`,
  `starter_registry`, `starter_sw` and `starter_page`. Two-build Playwright
  scenarios, outside the repository like the others: two builds of one
  checkout served by the local stand-in, which can stop answering or refuse
  writes; build A joins, saves entries and drops Journal ranges, build B is
  published; offline and with vau.place not answering B stays and A saves
  entries, after reopening too; the browser is killed at many moments of
  B's try, and each reopen runs the data's version with every entry; two
  tabs during the cutover; a build whose files are gone, here and on the
  stand-in.

## What gets deleted

Tests of Git specifics (`gitstore/*`, rendered trees, the 4,096 bound, the
worktree fallback) go when the Git transport goes. Until then both
transports are tested.
