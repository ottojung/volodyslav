# 07. Moving existing data and devices

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23. Picks used are listed in [skrynia-README.md](skrynia-README.md).

## Plain summary

Your data doesn't need converting. The Journal stays in the same format;
it only gets a new place to be shared. The existing Termux install learns
to publish to vau.place first and uploads your history and media there.
Then browsers join as new devices and download everything. Git and the
rsync folder are kept, frozen, until you're sure.

## Why the Node install goes first

A browser can't read the phone's LevelDB directory or its media folder. So
the existing Node install has to be the bridge: it gets the Skrynia
transport (the same core code the browser will use; it only needs `fetch`),
publishes its Journal as a device folder, and uploads its media. After that
the browser needs nothing from the old install.

## Before starting

1. **Measure** (spec 10): Journal size in bytes and records, records
   added per new event, `all_events` record size, media count and bytes,
   longest event ID and any event-ID characters outside `[A-Za-z0-9_-]`.
   `scripts/skrynia-volume` is a read-only script that prints all of
   these for one working directory.
2. **Every live device is on Journal 3.** Pre-Journal databases are not
   supported by this transport (D3); a device that isn't on Journal 3 is
   updated first, through Git.
3. **Grants exist** (spec 03, "First installation"), sized from step 1.

## Shadow run

Git stays the source of truth. A Node device can join a test root
`R_test` from a second working directory copy and publish there, only to
compare: after a Git sync, a check confirms that what it imports from
`R_test` equals what it imported from Git (same frontiers, same records).
Nothing depends on it, so stopping it is harmless. The test root is never
used for restore or reset.

## Cutover

1. Pause capturing on every device for a few minutes.
2. Run Git syncs on every live device until every device's frontier is
   equal (each one's incorporated check passes for every other).
3. On each Node device, join with `volodyslav join <link>` (spec 03). The
   transport database it creates switches synchronize and reset from Git
   to Skrynia. Its first publish uploads its whole Journal as its folder.
   One device (the phone) also runs the media uploader over the whole
   assets directory; other devices' uploads of the same files find them
   there already (`object_exists` with the same SHA-256).
4. Verify on each device: its published state's frontier equals its local
   one, and a sync from every other device reports "already incorporated".
5. Set the Git remote and the rsync directory read-only. Keep them
   (decision D12).
6. Resume capturing. The Node installs now sync through vau.place.

Rollback is possible only before capturing resumes (step 6): move the
transport database away and the installation is back on Git; nothing was
lost, since Git was untouched. After step 6 the switch is one-way.

Why: while two transports both carry a writer's records, a restore that
reads only one of them could return an older head than peers hold through
the other, and the writer would reuse sequence numbers. So:

- in the shadow run, the test root is never used for restore or reset;
- from step 3 on, restore and reset use only vau.place;
- Git stays frozen and read-only, as an archive, not a live transport.

## Browsers join

1. Open the owner link on your first browser. It becomes a new device
   with a new writer, and downloads every device's records.
2. Add more browsers from it with "Add a device".
3. Use them side by side with the Termux install for as long as you like.
   They're all just devices.

## Retiring Termux

1. On the Termux install: publish one last time, then stop it.
2. Revoke its five grants. Its folder stays: its writer's records remain
   readable for every device.
3. Remove the Termux install. Remove the Git and rsync code from the
   repository (`gitstore/*`, the Git-bound modules in
   `incremental_graph/database/`, `assets/synchronize.js`, `routes/sync.js`
   hostname listing, startup's `git`/`rsync`/Termux checks). That removal
   is a separate change after you have lived on Skrynia for a while; this
   branch keeps Git working.

The old writer stays in every record's W-wide context forever (Journal
history is never compacted). That is about 30 bytes per record per writer.
It is fixed for a retired device, but every "join as new" adds one more
for good, which is why restore is preferred where possible (D6).

## What is one-time and where it lives

- The media bulk upload is the normal uploader pointed at an existing
  directory, so it isn't throwaway code.
- The grant setup is `volodyslav skrynia-setup` (spec 03).
- No data conversion script exists, because nothing is converted.
