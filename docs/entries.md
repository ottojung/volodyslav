# Entries – Comprehensive System Overview

This document provides a concept-level map of how "entries" (user events) interact with and traverse the backend system—covering ingestion, processing, storage, retrieval, cross-cutting services, and lifecycle concerns.

## 1. System Entry Points

Entries can originate from multiple interfaces:

- **Command-Line Interface** (`backend/src/index.js`)  
  - `start` command boots the HTTP server
  - `--version` flag prints the current service version
  - Lightweight CLI for local workflows

- **HTTP API** (`backend/src/routes/entries.js`)  
  - `POST /api/entries` for creating entries (with optional file uploads)
  - `GET /api/entries` for listing entries with pagination (`deleted=true` lists deleted entries instead)
  - `DELETE /api/entries?id=` for deleting an entry, and `POST /api/entries/restore?id=` for restoring it
  - File uploads and raw text requests flow through common parsing and storage logic

- **Automated & Batch Processes**  
  - **Scheduled Tasks** (`backend/src/schedule/`) may periodically read or manipulate entries
  - **Webhooks/AI** pipelines (e.g., transcription, analysis) can record or augment entry data asynchronously

## 2. Shared Capabilities & Initialization

A unified **Capabilities** object (built in `capabilities/root.js`) binds together:

- **Environment** (configuration, file paths, ports, feature flags)  
- **Logger** (structured logging, HTTP request logs, entry events, errors, metrics)  
- **Filesystem** interfaces (reader, writer, appender, checker, deleter, copier)  
- **Random/seeding** utilities for IDs (`request_identifier`, `event/id`)  
- **Subprocess & Git** support (`command`, `gitstore` for versioned commits and audit)  
- **Scheduler** for periodic jobs & **Notifier** Service for external alerts  
- **AI transcription** for media attachments (transcription, analysis)  
- **Datetime** helper for consistent timestamping

**Server Startup** (`backend/src/server.js`) ensures all systems (env, storage backends, notifier, scheduler, Git repo) are primed before handling entry traffic. Constructs Express app, mounts all feature routers, ensures environment, Git, notifier, and working repository are ready, and then schedules periodic tasks.

## 3. Ingestion & Validation Workflow

1. **Raw Input**
   - CLI passes free-form text
   - HTTP clients send `rawInput` and optional `date` in JSON
   - Multipart uploads funnel through common middleware

2. **Middleware**
   - JSON and URL-encoded body parsing in Express
   - Multer handles file uploads, mapping to `filesystem.checker` objects

3. **User Input Processing**
   - `processUserInput` applies domain-specific parsing rules to extract:
     - `type` (note, todo, diary, etc.)
     - `description` (main text)
     - `modifiers` (tags, key=value pairs)
   - Parsing errors (`InputParseError`) result in `400 Bad Request` responses
   - Early rejection of malformed data (missing description, invalid date, bad modifiers) with clear client errors

## 4. Core Domain Logic & Specialized Flows

**Entry Data Structure**
```ts
interface EntryData {
  date?: string;
  original: string;
  input: string;
  type: string;
  description: string;
  modifiers?: Record<string, string>;
}
```

**createEntry** (`backend/src/entry.js`)
- Generates a unique `id` via `eventId.make`
- Resolves `date` (from input or current time)
- Validates `description` and `modifiers`
- Constructs an `Event` with `creator`, `assets`, and all fields
- Wraps writes in `transaction` on **event log storage**:
  - `storage.addEntry(event, assets)` appends to log
  - Optionally commits via Git for immutable history
- Logs success with `logger.logInfo`

**Specialized Handlers**  
- Diary entries (`diary.js`) may invoke audio transcription tasks
- Task or reminder types might schedule follow-up jobs  
- Custom types can plug into this factory to extend behavior

**Asset Linking**  
- Uploaded files are converted into `ExistingFile` instances
- `event/asset.make(event, file)` generates metadata linking each file to its event
- Associates uploaded or referenced files with entries, producing immutable asset descriptors

## 5. Durability & Pluggable Storage

**event_log_storage** abstraction supports:
- **Atomic Staging**: entry additions, deletions, config changes, and asset copies are staged inside one transaction callback before the graph is updated
- **Graph-backed Persistence**: entries and config are persisted in incremental-graph nodes rather than separate on-disk data files
- **Merged Entry Changes**: `all_events` and `deleted_entries` have merge rules (§Merging below, and `docs/specs/incremental-graph-journal-types.md` §MergeEvent for what the Journal does with them). A transaction does not rewrite the entry list: it merges only what it changes — an added or edited entry is put into `all_events` by its id, a deleted entry's id is put into `deleted_entries`, a restored entry's id is removed from it. Each change is one merge record in the Journal, so two devices that add entries while offline from each other both keep theirs when they sync. For one entry changed on both devices, the change with the greater authority (normally the later one) wins; changes to different entries are all kept. `all_events` lists entries by date, then by id. Adding an entry whose id is already listed replaces that entry.
- **On Disk Before Acknowledged**: when a transaction returns, a power loss no longer drops what it saved. Each copied asset (written under `.unfinished/` in the assets root and renamed into place once it is synced) and the directories created for it are synced to disk before the graph is updated, and the graph commits the user's own writes (entries, deletions and restorations, config, ontology) with LevelDB's `sync` option. Commits of computed values are not synced one by one: a lost one is computed again
- **Consistent Reads**: transactions can inspect the current graph-backed config while preparing updates

### Merging

Both entry nodes are **keyed sets** (`backend/src/generators/individual/keyed_set`): a value holds elements, one per key, in a fixed order, and a change is `{put, remove}`, putting elements and removing keys. Per key, the change with the greatest stamp wins: a put makes its element current, a remove makes the key absent. Because the Journal stamps every restatement below every ordinary change, a device which upgrades after another device has edited, deleted or restored an entry restates its old data below that change instead of undoing it.

| Node | Element | Key | Value order |
| --- | --- | --- | --- |
| `all_events` | a serialized entry | the entry id | entry date as an instant, then the id (one instant spelled with different offsets is one date; an unreadable date sorts last) |
| `deleted_entries` | an entry id | the id itself | ascending id |

**The entry list.** The list the user sees is read from `all_events` and `deleted_entries` each time it is asked for (`getSortedEvents` in `backend/src/generators/interface/domain_queries.js`), and no node stores it. The Journal keeps every value a node computes, so a node holding the list would add a copy of the whole list to the Journal each time the list changed and was shown. The same goes for any other value which grows with the number of entries: a change should add to the Journal about what changed. The list is ordered by the text of the entry dates, that is by the clock time each entry shows in the time zone it was made in, then as `all_events` holds the entries, so entries of one second are ordered by id. The two orders differ only for entries made in different time zones within hours of each other.

**Entries of older releases.** An entry is checked in full when it is added (`tryValidateEvent`). A stored entry needs only a text `id` and a text `date`, and whatever else it has is kept as it is: the releases of March 2026 wrote creators without a `hostname`, and entries with `type`, `description` and `modifiers`.

A change as a merge record carries it is canonical: it names at least one key, `put` is ordered by key, `remove` ascending, and no key appears twice across both, so one change has one persisted spelling. A whole list written before merges existed may hold one key twice; restating it keeps the later of the two elements.

**Retrieval Interface**  
- **getEntries** (`backend/src/entry.js`) validates `page` and `limit` parameters, reads full event list inside a transaction, slices results for the requested page, and returns `{ results, total, hasMore, page, limit }`
- **HTTP GET /api/entries** maps `getEntries` result to JSON with `results` (serialized) and `next` URL
- Unified query layer provides pagination, filtering, and cursor-based navigation for large datasets

## 6. Asset Lifecycle Management

- **Creation**  upon entry ingestion.  
- **Immutability**  a file at its final path is complete and never changes: it is written and synced under `<assets-root>/.unfinished/` first, then renamed. What a crash leaves there is deleted at the next start.  
- **Synchronization**  (`backend/src/assets/synchronize.js`) pulls from and pushes to the assets repository with rsync. It only adds missing files: one which exists on both sides is never overwritten, so a damaged copy cannot replace a good one (nor is it repaired: delete the damaged copy, and the next sync of a device with a good one puts it back). `.unfinished/` is left out. The push runs even when the pull failed, and the pull's error is still reported.  
- **Retention & Cleanup**  policies determine when assets become orphaned or are archived.  
- **Deletion**  cascades or manual pruning remove assets from storage and log.

## 7. Cross-Cutting Integrations

- **Version Control**: every change to the log can be committed via `gitstore`, enabling history, rollbacks, and diff-driven workflows
- **Scheduler Hooks**: periodic jobs may consume entries to trigger reminders, cleanups, or summaries and may update entry state
- **Notifications & Alerts**: new entries can trigger alerts (email, push, etc.) via the `Notifier` interface or escalate via external channels
- **AI/Transcription Pipelines**: media attachments may be transcribed and linked to entries; can feed AI services to auto-generate transcripts or enrich metadata
- **Logging & Observability**: entry lifecycle emits structured logs and metrics, enabling tracing and health monitoring
- **Error Handling**: centralized error middleware differentiates client faults (validation) from system failures (storage, dependencies), with structured alerts

## 8. Security & Access Control

- **Authentication & Authorization**  
  Gate entry creation and retrieval based on user roles and scopes.
- **Input Sanitization**  
  Prevent injection attacks by validating and escaping entry content and file metadata.
- **File Validation**  
  Enforce upload size, type restrictions, and virus scanning for attachments.

## 9. Performance & Scalability

- **Pagination Strategies**  
  Avoid large in-memory scans by employing cursors or indexed queries.
- **Storage Sharding**  
  Distribute event logs across partitions or services for high throughput.
- **Caching**  
  Layer results or metadata to reduce repeated storage reads.

## 10. Testing & Quality Assurance

- **Unit Tests**: cover parsing rules, core factory logic, storage interactions, route handlers, and end-to-end flows (`backend/src/tests`)
- **Integration Tests**: validate end-to-end flows through API, storage, and auxiliary services (scheduler, notifier)  
- **Mock Repositories**: simulate versioned storage to test transactional guarantees
- **Fault Injection**: verify resilience by simulating errors in dependencies (filesystem, Git, AI services)
- **Error Scenarios**: tested invalid dates, missing fields, storage faults
- **CI Integration**: scripts (`run-tests`, `Makefile`) integrate coverage checks

## 11. Configuration & Environment

- **Feature Flags**  
  Toggle new entry types or pipelines without redeploying code.  
- **Storage Settings**  
  Configure backend type, retention policies, and path locations.  
- **Security Settings**  
  Define authentication providers, rate limits, and access control rules.

## 12. Lifecycle & Cleanup

- **Entry Deletion**  
  Deleting an entry is not permanent. The entry stays in the `all_events` node, and its id is added to the `deleted_entries` node, which holds only ids. The entry list and the nodes that count or repeat entries (`events_count`, `meta_events`) leave out the ids in `deleted_entries`, and `basic_context(e)` leaves out the other deleted entries from an entry's context. `getEntryById` returns nothing for a deleted id, and the entry's page, assets and additional properties answer 404. Restoring an entry takes its id out of `deleted_entries`. The Search page has a "Deleted entries" view with a Restore button on each entry. Deleting and restoring are merges into `deleted_entries`, so when two devices delete or restore before they sync, each id takes the newer change, and changes to different ids are all kept. A database written before merges existed is upgraded by its migration, which records every entry and every deleted id it holds as one merge, so an upgraded device keeps all its entries and deletions, and so does every other device it later syncs with. That merge only restates old data (it is recorded like a bootstrap's), so it ranks below every ordinary change: when one device upgrades, then edits, deletes or restores an entry, and another device upgrades later, the later upgrade does not undo those changes. An old list that holds one id twice keeps the later of the two entries.  

  Known limits:
  - When two devices edited the same entry before either of them upgraded, the device that upgrades later decides that entry, as the whole-list rule of the old release would have. A delete made on a device still on the release before merges is kept only if the first device to upgrade had it already: that release takes a deleted entry out of the list and says nothing about it, so a device that upgrades later gets the entry back from what the first one shared. Synchronize all devices before upgrading them, and delete nothing until all have upgraded.
  - A future migration that rewrites entries (none exists yet) has to run on every device before any device edits those entries again: an edit made on a device that already ran it is undone when a device that runs it later syncs (`docs/specs/incremental-graph-journal-migrations.md` §15a).
  - A device still on the release before merges cannot read merge records, and a device on the first release with merges cannot read every record a later release writes (a reset that only fixes a time writes a record it refuses), so upgrade every device before it syncs with an upgraded one.
  - A merge rewrites the stored entry list and the retained state's record of it, so one entry change still costs time and disk writes in the number of entries, though the Journal grows only by the change (`docs/specs/incremental-graph-journal-performance.md` §Known gaps).
  - A device that restores a snapshot taken before merges existed can keep old proofs on readers whose only difference is the order of entries with the same date; the next entry change fixes them.  
  - A reset makes this device's entries exactly the source's. When the source is behind, entries this device had received from a third device and the source has not seen yet are removed by the reset, and since the reset's change wins, they are then removed on every device that syncs with this one, the third device included. Reset only to a source that has seen everything you want to keep.
- **Audit Trails**  
  Maintain immutable logs of create/update/delete actions for governance.  
- **Data Retention**  
  Automated purge based on age or policy, impacting both entries and assets.

## 13. Extension & Customization

- **Parser Plugins**: add or override parsing rules for new entry types and modifiers; extend `processUserInput` and adjust downstream handlers
- **Storage Adapters**: extend the transaction layer if you need different staging semantics around graph updates or asset copying
- **Lifecycle Hooks**: insert custom logic at key points (pre-create, post-retrieve, on-delete) for auditing or replication; add hooks in `transaction` callbacks for auditing, replication, or real-time streaming

---

*This overview integrates all entry-related touchpoints—from concrete implementation details to high-level architectural concerns—guiding developers and architects through the complete entry ecosystem.*
