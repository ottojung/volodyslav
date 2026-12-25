# 11. Full Journal on vau.place, only the recent Journal in the browser

Status: design for a later stage, 2026-12-23. Not built on branch
`next-waterfall-skrynia`: there every installation keeps its full Journal
(decision D21, first step). Picks are listed in [skrynia-README.md](skrynia-README.md).

This follows Lemko's direction of Dec 22: no new concepts; "a record from
another device arriving means that we are doing sync. So why just not
reconcile the tips of the journals?" It also follows his Dec 20 rule for
sync: derive what differs from the two Journals, reading only the records
between their positions after the shared prefix, never rescanning.

## Plain summary

A browser keeps the graph and the recent end of its Journal: the records
that not every device has seen yet. Sync compares the two Journals' recent
ends, starting from the point both have seen, and that is all it needs.
The graph's existing data plus those records are enough to pick every
winner. The one case where older records matter is a device coming back
after being away longer than the browser's recent records reach. Then the
receiver reads the records it is missing from vau.place during that same
sync, by writer and number. No summaries, and no new data per node.

## 1. Why fully remote fails

A save commits its Journal records and its graph rows in one local batch
(`docs/specs/incremental-graph-journal-emission.md` §Atomicity). With the
Journal only on vau.place, every save would wait for a network write, and
saving offline would stop. The grant store has no multi-object
transactions to make that atomic either. So the recent Journal must be
local.

## 2. Why the tips are enough

Two facts from the Journal specs do the work:

1. **Later always wins over earlier.** A node's current value is its
   `value`/`delete` record with the greatest conflict authority
   (`-journal-replay.md` §Semantic value/absence head), and a semantic
   event causally after another has greater conflict authority
   (`-journal-types.md`: `happenedBefore(E,F) ⇒ authorityCompare(E,F) < 0`).
2. **A record's context says what its author had seen.** Every semantic
   record carries its writer's full frontier at the time it was written.

Take an incoming record r for node N, and N's current head h:

- If r's author had seen h (h is inside r's context), r wins outright.
- If not, r and h are concurrent, and replay compares their authority.
  Then h is a record the receiver holds that r's author had **not** seen.

So the only local records sync ever needs are **the receiver's records
that the incoming records' authors had not seen**: the receiver's tip,
measured from the point the two sides share. The same holds for validity.

What must still be shown formally: that every rule in the replay and
validity specs (including proof-scoped invalidations, sync's phase-2
normalization records, and reset's deletion rule) only ever looks at
records concurrent with the incoming ones. A rule that looks further back
is handled by the fetch in section 4.

## 3. What a browser keeps

- **The graph** (the projection), as now.
- **Its recent Journal:** every record, of any author, that at least one
  known device hasn't yet seen, as shown by that device's last published
  state.
- Writer state and the publish outbox.

A record leaves local storage only when this device's own published state
is confirmed to cover it and every known device's published state covers
it too. The point also never stays more than 30 days back (decision D22).

## 4. The one case that needs older records

When an incoming record's context is further back than the receiver's
recent Journal reaches for some writer w, the receiver reads w's missing
records from vau.place during that sync, from the segments its own
published state names (spec 02), and drops them again afterwards.

## 5. Atomicity and correctness

- **Saving:** one local batch with records and graph rows.
- **Sync:** staged into the inactive replica and switched by pointer.
- **Graph matches history**, at every committed state:
  `local graph = project(published history ∪ local recent Journal)`.
- **Checked, not only argued:** every Journal test runs twice, with the
  full local Journal and with the trimmed one, comparing graphs after each
  step; `rebuild-database` can replay the published history plus the
  local recent Journal into a scratch database and compare.

## 6. Dropping records after a crash

| Crash point | What happens |
| --- | --- |
| before the state swap | nothing was published; nothing is dropped |
| after the swap, before recording success | restart reads the state; it equals the outbox's `N` → confirmed |
| after confirming, before dropping | dropping is repeated on start; it is idempotent |
| unknown outcome of the swap | nothing is dropped until a read settles it |

## 7. A new browser

Superseded: graph rows are not published (`skrynia-store-layout.md`, "What
is not published", decision D2). A new browser projects from records.

Each device publishes its graph rows as content-addressed pages; a new
browser downloads one device's published graph and its recent records.
Its folder's state refers to sealed history already in other devices'
folders. Reset then uses the target's published graph.

## 8. Rebuild and migration

- **Rebuild** streams the published history plus the local recent Journal
  through replay. Bounded memory; needs a connection.
- **Migration** keeps "exactly one live persisted format"
  (`$id-6029400544354023`): the local part migrates locally; the published
  history is rewritten once, by the first device on the new version.

## 9. Rules that change

| Rule | Change |
| --- | --- |
| `$id-6408459523082482` "Journals are local to one database" | needs @ottojung's rewording: the older part of the stream is kept only on vau.place |
| Sync spec | gains section 2 as a law: sync reads only records concurrent with the imported ones |
| Reset spec §Source target | reads the target's published graph |

The trade-off: with the full Journal in every installation, losing
vau.place loses nothing. With the recent Journal only, vau.place and its
backups hold the only full copy.
