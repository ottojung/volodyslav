# 08. Failure, offline and recovery behaviour

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23. Picks used are listed in [skrynia-README.md](skrynia-README.md).

## Plain summary

Everything works offline, and captures are saved on the device first.
Sharing waits until the connection is back. When an answer from vau.place
gets lost, the device looks again before it retries, so nothing happens
twice. A few rare states stop sharing on purpose and explain why, because
guessing would risk your history.

## Principles

1. **Local first.** Every capture commits to the local database before
   anything touches the network. The network is only for sharing.
2. **No blind retries of writes.** A `create`/`modify`/`delete` whose
   outcome is unknown (timeout, dropped connection, malformed reply) is
   followed by a read that settles what happened. This is also the shared
   grant client's own rule. A complete `busy` reply is a definite "did not
   happen", and the client retries it with backoff.
3. **Stop rather than guess** in the states that could break the
   Journal's guarantees, with a clear message.
4. **Per-peer failures don't stop the sync.** As with Git
   (`SyncMergeAggregateError`), each peer's problem is recorded and the
   others continue.

## Table of situations

| Situation | Detected by | Behaviour |
| --- | --- | --- |
| Offline | fetch fails, `navigator.onLine` | capture and browse normally; publish queue waits; retry on `online` |
| vau.place down | any non-200 | as offline; per-peer failure recorded |
| `busy` | complete error frame | client retries with backoff (25 ms to 500 ms, 30 s budget), then treated as "try later" |
| Lost acknowledgement on `create` (segment, chunk, registration) | unknown outcome | `head` the key; same SHA-256 → done; absent → retry; different → integrity error |
| Lost acknowledgement on the state `modify` | unknown outcome | read state, then as for `content_mismatch` (spec 04 step 9) |
| `content_mismatch` on own state | read state | it equals what we sent → done; it equals the previous state → retry the swap; anything else → `FolderTakenError` |
| Own folder changed by anyone else | swap finds a state that is neither ours nor the previous one | `FolderTakenError`: stop publishing; message "This device's folder is used by another installation"; offer to join as a new device |
| Registration names another writer or installation | first publish | `FolderTakenError`, as above |
| Local database behind its own published state | publish step 2 | `PublishRegressError`: stop publishing; this means local data went back (restored an old backup); offer re-join |
| Local copy of the last published record missing or different | publish step 3 | `LocalRollbackError`: the local database lost committed data after it was published (for example a crash with relaxed durability); stop publishing; offer re-join |
| Peer's state has the same counter as before but different bytes | read step 2 | `PeerRegressError` (fork evidence); skip that peer |
| Peer's snapshot misses its own head record | held path | `StoreIntegrityError` for that peer, with the reason |
| Peer's counter lower than last seen | read step 2 | `PeerRegressError` for that peer; skip it; warn: the store or that device went back in time |
| Own state's counter lower than our local record of it | publish, after reading state | `StoreRegressError`: stop publishing; vau.place may have been restored from an older backup; needs your decision before continuing (the "remote rolled back" case that is outside the Journal's model) |
| Segment missing (`object_not_found`) while importing | read | re-read that peer's state once and restart its import; if still missing → integrity error for that peer |
| Object bytes don't match their name or header | read checks | `StoreIntegrityError` for that peer; never imported |
| `grant_quota_exceeded` | write | stop publishing and uploading; local work continues; message to raise the limits |
| Token revoked (`invalid_grant_user_token`) | any write | stop; message "This device was removed"; offer re-join |
| Version mismatch with a peer | read step 3 | per-peer failure as with Git (`JournalVersionCompatibilityError`); clears when both updated |
| Browser refused persistent storage | `persist()` false | warning in settings |
| Browser evicted the local data | transport settings missing at start | start as a fresh browser: offer re-join (spec 03) |
| Another tab holds the engine | Web Lock | "Open in another tab" with "Use it here", which starts the tab afresh; it waits for no lock |
| AI request fails | SDK error | the node stays not computed, retried on next pull |

## Re-joining after a stop

"Re-join" means this installation's local database is set aside and
replaced. Before that, the app offers an export of every entry that was
never published (the records beyond `P` and their media), so they can be
re-entered on the new device. Nothing is deleted until you confirm.

## Why some states stop for good

Two live installations writing as the same Journal writer would fork that
writer's stream, which the Journal forbids (Laws 8/8a). The ways that can
happen here are: the same invitation opened twice, a re-issued device
whose old installation is still running, or an installation restored from
an old copy of its storage. Each one shows up as a folder whose state
contains records this installation didn't write, a registration with
another installation nonce, or a local database that is behind its own
published state. Stopping keeps the published history clean; joining
again as a new device is always safe.

## Store going back in time

If Gunter's grant store were restored from an older backup, device states
would move backwards. That breaks continuation safety (the same is true
for Git: `database-lifecycle.md` §4.1 says a silently rolled-back remote
is outside the model). Each device keeps the counter and SHA-256 of its
last published state and the last counter seen from each peer, so it
notices instead of quietly continuing. What to do then is your decision at
the time; the safest default is that every device publishes again from its
local copy, after you confirm.
