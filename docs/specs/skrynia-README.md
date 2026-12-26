# Volodyslav on Skrynia

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23.

These specifications move Volodyslav onto the Skrynia shared grant service at
vau.place. On this branch the specifications lead: code follows them, and a
difference between the two is a bug in the code unless the specification
says otherwise.

## Specifications

The specifications refer to one another by number ("spec 04").

| Number | File | What it covers |
| --- | --- | --- |
| 01 | [skrynia-architecture.md](skrynia-architecture.md) | the picture, what stays, what goes |
| 02 | [skrynia-store-layout.md](skrynia-store-layout.md) | every key in the store and its contents |
| 03 | [skrynia-grants-and-devices.md](skrynia-grants-and-devices.md) | grant tree, joining, restoring, removing devices |
| 04 | [skrynia-journal-sync.md](skrynia-journal-sync.md) | the publish and read protocol |
| 05 | [skrynia-media.md](skrynia-media.md) | photos and audio |
| 06 | [skrynia-browser-runtime.md](skrynia-browser-runtime.md) | storage, tabs, UI adapter, AI, scheduled jobs, releases |
| 07 | [skrynia-migration.md](skrynia-migration.md) | moving existing data and devices |
| 08 | [skrynia-failure-and-offline.md](skrynia-failure-and-offline.md) | what happens when things go wrong |
| 09 | [skrynia-testing.md](skrynia-testing.md) | how it is tested |
| 10 | [skrynia-volume.md](skrynia-volume.md) | Journal growth per event |
| 11 | [skrynia-remote-journal.md](skrynia-remote-journal.md) | the full Journal on vau.place, the recent Journal in the browser (later stage) |
| 12 | [skrynia-local-storage-limit.md](skrynia-local-storage-limit.md) | a storage limit for the browser, with a cache folder of its own on vau.place behind it (proposal, partly built) |

## Settled by @ottojung

- **End state:** a full Skrynia app, like Kawun (Dec 22, "i like option 2
  most").
- **Grants only:** "i want the whole app to be based on the Skrynia grants
  interface, no custom modules" (Dec 22).
- **Browser only:** no background client on the server (Dec 22, "Browser
  only"). Nothing runs while every device is closed.
- **No new concepts in sync:** "I don't like any additional concepts being
  added." Sync reconciles the tips of the Journals (Dec 22).

## Picks this branch uses

The choices below were proposed as picks and were not answered one by one;
on Dec 23 the implementation was asked for, and this branch goes with every
pick except D19. Each can still be changed; the cost of changing it is
noted.

| # | Choice | This branch | Cost to change later |
| --- | --- | --- | --- |
| D1 | Privacy of stored data | Secret 256-bit root, plaintext on vau.place | High: moving to encryption means a new root and a full republish. A revoked device can still read. |
| D2 | Reset to another device | Rebuild the target from its records | Low |
| D3 | Pre-Journal databases | Not supported by this transport; update through Git first | Low |
| D4 | Device write limits | Five narrow grants per device, and a sixth for a browser's cache folder (`G_cache`, spec 12; spec 03) | Medium: re-issuing every device |
| D5 | Who can add devices | Only owner devices hold the delegating token | Low |
| D6 | An installation that lost its data | Restore its old writer into a new folder when the old folder has published | Low |
| D7 | AI keys | Entered on each device, kept only there | Low |
| D8 | Waking other devices | Poll peers' states every 60 s while the app is visible | Low |
| D9 | Media before records | Upload a device's files before publishing its events | Low |
| D10 | The 2 AM program | Not part of this branch; waits for a description of what it does | — |
| D11 | The recordings folder | Record inside Volodyslav | Low |
| D12 | Old Git remote and rsync folder | Kept; this branch deletes nothing and keeps Git working | — |
| D13 | Journal growth per event | Measure first (`volodyslav skrynia-volume`), engine change only on the numbers | — |
| D14 | Several tabs | One tab runs the engine; others offer "Use here" | Low |
| D15 | Replaced segments | Deleted after 7 days | Low |
| D16 | Media chunk size | 4 MiB | Low |
| D17 | Language | JavaScript | — |
| D18 | Invitation links | One secret in the link; encrypted invitation under `vy-join/` | Low |
| D19 | How an event knows its files | Not taken: the node keeps scanning the local media library; the pick changes the stored form of every existing event, so it waits for a separate decision | Medium: a Journal migration |
| D20 | Where issuer tokens live | The app grant's next to the operator key; each device's in `R/admin/<dev>` | Low |
| D21 | Where the full Journal lives | Every installation keeps the full Journal for now; spec 11 waits for the volume numbers | Low |
| D22 | How far back the recent Journal reaches | Not yet used (see D21) | Low |

## Added during implementation

- **Installation nonce.** A registration names the writer fingerprint and a
  random installation nonce. An installation publishes into a folder only
  when both match, so one restore link opened in two installations cannot
  fork a writer (spec 03, spec 08).
