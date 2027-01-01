# 04. Journal over grants: the sync protocol

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23. Picks used are listed in [skrynia-README.md](skrynia-README.md). This replaces the Git transport only. The
Journal's own rules (`docs/specs/incremental-graph-journal-sync.md`,
`-theorems.md`, `database-lifecycle.md`) are unchanged except where
section "Spec changes" says so.

## Plain summary

To share its work, a device uploads its new Journal records as files that
never change, then replaces its one small state file, but only if nobody
changed it in between. To learn from others, a device reads each other
device's state file and downloads only the records it doesn't have. That
is the same as the Git transport's "held" fast path, without Git, and
without its 4,096-record limit.

## What the Journal needs from a transport, and how each is met

| Journal requirement | Source | Met by |
| --- | --- | --- |
| One stable snapshot of a peer (one cut) | sync spec, Law 11 | the peer's `state` bytes + content-addressed segments it names |
| Version and schema from that same snapshot | `journal_sync/compatibility.js` | `state.databaseVersion`, `state.graphScheme` |
| A device's published state never moves back | lifecycle §4.1, Law 10 | `modify ifSha256` chain + `counter` + client refuses regress |
| Own records published before reading others | lifecycle §4.1 | publish step runs before the read step |
| "Definitely absent" vs "couldn't tell" | `journal_git_recovery.js` | `object_not_found` vs any other outcome |
| List the peers | `ls-remote *-main` with Git | `list R/dev/*` |
| No transport IDs in persisted state | `$id-4373538486707762` | device name and `R` live in transport settings, not the database |
| Stream records, never whole history in RAM | `$id-4924739474925738` | segments fetched one at a time, ≤ about 1 MiB each |

Not needed: history, ancestry, merges, remote locks. Canonical bootstrap
is not offered over this transport (decision D3): a pre-Journal database
is refused with `JournalRequiredError`.

## Code seams used

The Journal already reads peers through transport-neutral interfaces. The
Skrynia transport implements them; the Journal code doesn't change:

- `HeldKeyReader.readValues([{sublevel, key}])`
  (`journal_publish/held_sync_source.js`), answered from a pinned state:
  - `global/fingerprint`, `global/version`, `global/graph_scheme`,
    `global/last_node_index`, `journal/state` → fields of `state`.
  - `journal/record|<A>|<coord>` → the record line from the segment that
    covers it (fetched on demand, cached by SHA-256).
  - Any record beyond `authors[A].end` → `undefined` (not in the snapshot).
- `HeldSourceSummary` (`journal_publish/incorporated_source.js`):
  `fingerprint`, `version`, `graphScheme`, `committedState` from `state`;
  `holdsJournalKeys(keys)` true when every key falls inside the covered
  ranges; `lacksJournalKey(key)` true when it is beyond them.
- `InstallationRecoverySource` (`journal_recovery_source.js`):
  `queryInstallationRecovery()` reads `R/d/<old>/state`; absent →
  `null` (definitely absent); present → a `ContinuationSafeSnapshot`
  built from all its records, projected from records.

The orchestrator is `generators/incremental_graph/skrynia_sync/synchronize.js`;
the Git orchestrator `database/synchronize.js` is unchanged. Which one runs
is chosen by `generators/interface/transport_selection.js` (spec 03, "Node
installs").

## Publish

Publishing has two phases: a **local phase**, which decides exactly what
to publish and writes it to a local outbox, and a **network phase**, which
uploads the outbox. The split keeps the slow network out of the engine's
maintenance lock in the browser, and makes sure a publish never reads a
replica that a concurrent sync cutover, reset, migration or rebuild is
changing. On Node the caller holds the lock for both phases.

Input: the device's last published state `P` (bytes + SHA-256), cached
locally and re-read from the store when missing or after any unknown
outcome.

### Local phase

1. **Read the committed cut** of the **active** replica, in one local
   read: writer state, version, graph scheme, fingerprint, last node index.
   For every author `A`, `L[A]` is the committed frontier entry
   (`writerState.committedFrontier`). Never "records retained", never the
   inactive replica.
2. **Refuse to go backwards.** For every `A`: `L[A] ≥ P.authors[A].end`
   (`PublishRegressError`), and `P.fingerprint` equals the local
   fingerprint (`WriterMismatchError`).
3. **Refuse a local rollback.** For every `A` in `P`: the local record
   `A:P.authors[A].end` must hash to `P.authors[A].endSha`. If not, local
   storage lost committed data that was already published (possible in a
   browser after a crash). Stop with `LocalRollbackError` (spec 08). Never
   publish over it: the device must join again as a new writer.
4. **Nothing new?** If every `L[A]` equals `P`'s end and version, scheme
   and writer state are equal, stop.
5. **Plan segments.** For every `A` with `L[A] > P.authors[A].end`, cut
   records `P.end+1 .. L[A]` into new tail segments of at most 1 MiB each
   (spec 02, "Size limits"). Apply the merge rules. On a version change (a
   migration ran), re-plan every author from local records along `P`'s
   boundaries, so unchanged segments keep their SHA-256.
6. **Write the outbox** in the local transport store (one batch): the
   planned segment and page bytes, and the new state `N` with
   `counter = P.counter + 1`, `previous = sha(P)`, and for every author its
   `end` and `endSha`.

### Network phase

7. **Media first.** Upload every queued media file of this device before
   the state that publishes its events (spec 05, D9).
8. **Upload** every outbox segment and page: `create R/d/<dev>/s/<sha>`.
   `object_exists` → `head`; same SHA-256 → fine; different →
   `StoreIntegrityError`.
9. **Swap:** `modify R/d/<dev>/state ifSha256=sha(P)`, or `create` it if
   `P` is absent.
   - Success → `P := N`; drop the outbox.
   - Unknown outcome → `get` the state, then decide as below. Never repeat
     the `modify` blindly.
   - `content_mismatch` / `object_exists`, or after an unknown outcome:
     read the current state `C`:
     - `C = N` (our swap did commit) → success;
     - `C = P` (it did not commit) → retry the swap;
     - `C` older than `P`, or absent while `P` exists → `StoreRegressError`:
       the store went back in time; publishing waits for your decision
       (spec 08);
     - anything else → `FolderTakenError`: something other than this
       installation wrote this folder. Stop publishing for good (spec 08).

Publishing is the only time this device writes into its folder, and the
outbox survives a restart: an interrupted publish resumes at step 7 with
the same `N`.

### Garbage collection (own folder only)

Runs in the network phase of a publish, never in parallel with one:

- Candidates: segments and pages this device created that its current
  state doesn't name. The device keeps that list locally, with the time
  each stopped being named.
- A candidate is deleted once it has been unnamed for 7 days (D15).
- Before deleting, re-read the current state and skip anything it names.
- Budget: a migration that changes record bytes makes a full second copy
  of the folder for 7 days. The grant limits need room for that (spec 03).

A peer still reading an old state that hits `object_not_found` re-reads
that state and restarts its import once.

## Read peers and import

Runs after publish. For each peer `D` from `list R/dev/*` (skipping self):

1. **Pin.** `get R/d/<D>/state` → `S`. Absent → skip (`D` hasn't
   published yet). Unknown → record a per-host failure, go to the next peer.
2. **Check format.** Parse; verify `S.device = D` and `S.fingerprint =
   R/dev/<D>.writer` (read once and cached). Compare with the last
   `(counter, sha)` seen from `D`, kept locally: a lower counter, or the
   same counter with different bytes, means the store or `D` went back or
   forked. Record `PeerRegressError` for `D` and skip it (spec 08). Also
   check every `authors[A].end` equals `S`'s committed frontier entry for
   `A`.
3. **Already incorporated?** Run `isSourceSnapshotIncorporated` with the
   `HeldSourceSummary` from `S`. True → skip. This costs one GET.
4. **Import.** Run `syncJournalReceiverFromHeld` with the `HeldKeyReader`
   from `S` and no import bound. It reads only the records the receiver is
   missing, `FR[A]+1 .. S.authors[A].end`, which the reader serves by
   fetching the segments that cover them (via pages when needed) and
   verifying:
   - the object's SHA-256 equals its name;
   - the header's author, start and end match the reference;
   - every line's record `id` is `A:<seq>` with the expected sequence.
   Any mismatch → `StoreIntegrityError` for this peer.
5. **Stage and switch.** Unchanged: the receiver stages into the inactive
   replica and flips the pointer (sync spec §Staged publication).

One failing peer does not stop the others; every failure is reported at
the end in one `SyncMergeAggregateError`, as with Git.

**A disconnected device is no peer** (`listPeers` in `skrynia_sync/peers.js`).
A device whose `R/admin/<D>` carries the `removed` mark, which every device
can read, is left out of the peers of a synchronization and of a reset,
whatever version its folder is on (a mark that can't be read just now counts
as connected for that pass). Its folder stays on vau.place, and what
other devices imported from it before stays theirs. A device still
connected on another version fails the synchronization as above. A device
that finds its own `removed` mark publishes and imports nothing: its
synchronization fails at once with one failure whose plain words say it is
disconnected. Reconnecting clears the mark (spec 03, "Disconnecting a
device"), and the device syncs again as any other.

**A browser publishes again after it imported** (built after the test round
of Dec 27, `republishImported` in `skrynia_sync/synchronize.js`). When some
import changed its active replica, a browser runs the publish once more at
the end of the same synchronization, so the records it got from peers are in
its own folder now and not only after its next synchronization. Its storage
limit counts a Journal row or a value as synced only when this device's own
published state covers it (spec 12, "What may be dropped"), so a browser that
had just joined and synced 4,017 entries of another device could drop none of
them. The publish is the one the next synchronization would make first, so
what vau.place ends up holding is the same; a failure to reach vau.place there
is logged and resumed from the outbox at the next synchronization, and any
other failure fails the synchronization. A Node install publishes only first,
as before.

**Removed limit.** `HELD_IMPORT_BOUND = 4096` exists only because Git
scanned a directory per key. Here every key is a direct read, so the held
path handles any import size.

**No ordinary fallback.** When the held path answers `undefined`, there
is no whole-tree path to fall back to:

| Held path answers `undefined` because | Outcome |
| --- | --- |
| peer's snapshot doesn't hold its own committed state | `StoreIntegrityError` for that peer |
| pre-Journal peer or receiver | `JournalRequiredError` (D3) |

### Cost of one sync

With W writers and P peers:

- "nothing new" anywhere: 1 `list` + P `get` (states).
- new records: + one `get` per segment covering them, about 1 per MiB
  per author.
- publishing: one `create` per new segment (usually one per changed
  author) + one `modify`.

## Absent restore (re-issued device only)

When an installation has no database and its invitation says
`restoreFrom: <old>` (spec 03):

1. `pin` the old device's state: `get R/d/<old>/state`.
2. `object_not_found` → definitely absent → create fresh.
3. Any other failure → indeterminate → refuse to start.
4. Present → register the new folder to `S.fingerprint` (spec 03), then
   build the `ContinuationSafeSnapshot` from the state and every record it
   names, project from records, install. The writer is `S.fingerprint`.

Continuation safety holds because (a) peers obtain this writer's records
only from published states, (b) the old folder's state never moved
backwards and is now frozen (its tokens were revoked before the restore),
and (c) the restored writer continues in exactly one new folder.
That is the argument `database-lifecycle.md` §4.1 makes for Git
("successfully published branch history is not silently rewound").

## Reset to another device

The Git reset reads the source's graph rows directly. Those are not
published here.

**Spec change (decision D2):** reset takes `PS := project(S.records)`
instead, exactly as absent restore re-projects. The receiver keeps its own
identity and publishes the outcome in its own folder, so the Git-era
hazard (our own branch briefly holding the target's tree and writer)
cannot happen. The target is named by device name or label.

## Triggers (browser runtime, spec 06)

Publish then read, every time:

- after app start and after the device's persistent storage opens;
- after each local commit, debounced by 20 seconds;
- every 60 seconds while the app is visible, and on becoming visible;
- when the network comes back (`online` event);
- the Sync button.

## Known gaps on this branch

- Absent restore and reset build their snapshot as one in-memory list of
  all records, as `journal_git_recovery.js` does. At the sizes in spec 10
  that can't work in a phone browser, so they need a streaming projector
  before large histories move to browsers.
- A receiver whose own retained replay summary is missing gets the held
  path's error, not a local repair and retry.
