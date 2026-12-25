# 10. Data volume

Status: analysis for branch `next-waterfall-skrynia`, 2026-12-23. On Dec 22
the requirement of a constant Journal cost per entry was withdrawn
("probably fine then"); this stays measure-first. Numbers below are
estimates from the test fixtures and the performance spec, not from real
data. `volodyslav skrynia-volume` replaces them with measured ones.

## Plain summary

Each new entry currently adds Journal data that grows with the number of
entries you already have. The Journal keeps all of it. On a phone's disk
with Git that has been tolerable; downloading it into a phone browser,
and storing it once per device on vau.place, may not be. This needs
measuring before the browser stages.

## Where the growth comes from

Two facts from master `160de323`:

1. **`all_events` is one value holding the whole event list.** Its value
   record carries every event (the populated fixture's record is 7.7 KB for
   26 events, about 300 bytes per event). Each new event writes a new
   `all_events` value record, so that record alone is about
   300 × (events so far) bytes.
2. **Event fan-out.** The performance spec's known gaps say that in the
   production graph one new event changes and imports about one node and
   one record per existing event, because every event's context depends on
   the whole event list. In `default_graph.js` both `event(e)` and
   `basic_context(e)` take `all_events` as input, so it is about two nodes,
   and two records of about 300 bytes, per existing event.

So one new event costs roughly **900 × n bytes** of new Journal records,
where n is the number of events, and the retained Journal after n events is
roughly **450 × n² bytes**, because history is never compacted.

| Events so far (n) | Per new event | Journal size (all history since the Journal started) |
| --- | --- | --- |
| 1,000 | 0.9 MB | 0.45 GB |
| 3,000 | 2.7 MB | 4 GB |
| 10,000 | 9 MB | 45 GB |

The real numbers will be lower if the Journal started recently (history
counts only from its bootstrap), if validations of unchanged nodes are
cheaper than estimated, or if entries arrive in batches. They will be
higher because every receiving device authors its own invalidation
records during sync, each device's folder republishes everything, each
record carries a context entry per writer, and each local database holds
two replicas.

## What it means for this design

- **Per publish:** a device uploads its new records, about 900·n bytes per
  new event.
- **Per new browser:** the first sync downloads the whole retained
  Journal, and the browser stores it (D21).
- **On vau.place:** about devices × Journal size, plus media.
- **Objects:** about one segment per MiB per device, which matters for
  `maxObjects`.

## Measuring

`volodyslav skrynia-volume` reads the live database of one working
directory, read-only, and prints:

- retained records and bytes, per author;
- the number of writers;
- records and bytes added per event, over the last 50 events;
- the size of the newest `all_events` value record;
- media files and bytes, and the longest event ID, with any event-ID
  characters outside `[A-Za-z0-9_-]`.

## Options (decision D13)

- **(a) Measure first, then decide** (this branch).
- **(b) Make the per-event cost independent of n inside the engine,**
  without changing the graph's shape (in line with the #1607 note that
  graph shape shouldn't matter). This is engine work in the Journal
  format, so it needs a migration.
- **(c) Change the graph's shape:** per-event input nodes instead of one
  `all_events` list. Set aside on Dec 21.
- **(d) Accept it** if the measured numbers are small.
