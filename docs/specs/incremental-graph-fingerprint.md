# IncrementalGraph database fingerprint

## Purpose

The database fingerprint is the local allocation fingerprint of the live
database. It serves as the namespace suffix in node identifiers
(`<base36-index>-<fingerprint>`), making them globally unique across hosts
even when the same local index values are allocated.

Each host obtains a distinct fingerprint through a supported lifecycle
transition (fresh creation). The fingerprint is stored in replica-global
metadata and is generated once during first database initialization. It never
changes during the lifetime of a live database.

## Storage location

```
rendered/r/global/fingerprint
```

In the LevelDB live database, this lives at the active replica's global
sublevel under the key `"fingerprint"`.

Storing the fingerprint in `r/global` rather than `_meta` means
restore/import/reset paths only need to scan `rendered/r/` and do not
require a special `rendered/_meta/` scan path for this feature.

## Generation

The fingerprint is generated with `random.basicString(capabilities)` using
the project's seeded PRNG. It is generated exactly once:

1. **Fresh first boot**: No `r/global/fingerprint` exists and no `r/`
   snapshot data is available. A new fingerprint is generated.

2. **First-boot restore from snapshot**: No live database exists. The
   snapshot's `r/global/fingerprint` becomes the live database fingerprint —
   it is imported alongside the rest of the replica data via the standard
   scan-from-filesystem path.

   This path exists for a host recovering its **own** previously-synchronized
   state (see `database-lifecycle.md` §4.2). The fingerprint is preserved
   because the host is resuming its own allocation namespace.

3. **Reset/import into an existing live database**: The live database already
   has a local fingerprint. The pre-import local fingerprint is explicitly
   written back into the target replica's global sublevel before the replica
   pointer switch, so the live database preserves its local identity.

### Cross-host snapshot cloning is unsupported

Taking a rendered snapshot from one host and using it to bootstrap a second,
concurrently-writing host is outside the supported lifecycle model (see
`database-lifecycle.md` §10). If performed anyway, the two hosts would share
a fingerprint and could allocate colliding identifiers. Sync merge would
detect this as an `IdentifierLookupConflictError` (the same identifier
mapped to different semantic keys) and fail cleanly for the affected host
without corrupting either side.

New hosts obtain a distinct fingerprint through the fresh-creation path
(`database-lifecycle.md` §4.3). There is no supported "clone this database
onto a new concurrently-writing host" transition.

## Format

The fingerprint is a lowercase ASCII string of at least 9 characters and is
runtime validated against the full-string pattern `/^[a-z]{9,}$/`. Any
persisted fingerprint loaded from active replica metadata, replica-switch
target metadata, a rendered snapshot used for restore/reset, or the standalone
snapshot migration path must satisfy this pattern. Missing or malformed values
fail hard instead of being silently accepted or replaced.

## Lifecycle

- Created once on first initialization of the active replica.
- Persisted in the active replica's global sublevel under key `"fingerprint"`.
- Loaded into `RootDatabase._computed.fingerprint` on every database open
  (from the currently active replica).
- Available to all identifier allocation code paths through `_computed`.
- Replaced once by a newly generated one when a pre-Journal database is bootstrapped into
  the Journal (`incremental-graph-journal-migrations.md` §5).
- Never overwritten by sync, reset, or import once a live DB exists.
- On first boot from a downloaded/restored snapshot, the snapshot's
  `r/global/fingerprint` becomes the local allocation fingerprint.
- On non-first-boot reset, the pre-import local fingerprint is written back
  to the target replica's global sublevel before the replica switch.
  This rule is stated in `incremental-graph-volatile-consistency.md` §P10 — Replica cutover preserves local fingerprint during reset/import. A completely absent receiver is no exception: a reset first gives it its own new fingerprint and then preserves that one (`incremental-graph-journal-reset.md` §Preconditions, `database-lifecycle.md` §10). Only absent-state restoration at startup continues an existing writer (`database-lifecycle.md` §4).

## Render and scan

- `rendered/r/global/fingerprint` is included in rendered filesystem snapshots
  alongside other global metadata (version, identifiers_keys_map,
  last_node_index).
- `scanFromFilesystem` imports the fingerprint as part of the replica's
  global sublevel.

## Relationship to sync and reset

The fingerprint is included in rendered snapshots and may be staged from
remote hosts during sync/reset. However:

- **Normal synchronization**: A host's held source snapshot may contain a
  different fingerprint. The local active replica keeps its own fingerprint;
  the remote host fingerprint is not adopted. Synchronization does not
  modify the local fingerprint.

- **Reset/import into existing live DB**: The snapshot may contain a remote
  fingerprint. After import, the live database preserves its pre-import
  local fingerprint by explicitly writing it back to the target replica
  before the replica pointer switch.

- **First-boot restore**: There is no existing local fingerprint. The
  snapshot's `r/global/fingerprint` becomes the local allocation fingerprint.
  This is the supported path for a host recovering its own prior synchronized
  state. Cross-host snapshot cloning is unsupported (see Generation above).

Through the supported lifecycle transitions, each independently-created host
obtains a distinct fingerprint. This is what makes node identifiers globally
unique across hosts even when the same local index values are allocated.
