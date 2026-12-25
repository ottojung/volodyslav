# Gitstore

Gitstore is the persistence backbone of Volodyslav. It uses a local Git repository as an atomic, versioned data store. All writes to event logs and runtime state go through gitstore, giving every mutation a commit, a history, and built-in conflict resolution.

Gitstore exposes two write primitives:

| Primitive | One-liner |
|---|---|
| **`transaction`** | Clone → transform in temp dir → commit → push back. Retries on conflict. |
| **`checkpoint`** | Stage all changes in the working copy and commit directly. No remote involved. |

---

## Core Idea

Instead of writing files directly, callers hand gitstore a *transformation* function. Gitstore:

1. Prepares a fresh, writable directory containing the current state of the data.
2. Calls the transformation with that directory.
3. Commits any changes the transformation made.
4. Pushes the new commit back to the authoritative store.

If the push fails (because another concurrent writer already advanced the head), the entire cycle repeats from the beginning: re-fetch, re-apply, re-push. This makes every transaction *optimistic* – conflicts are resolved by retrying, not by locking the remote.

---

## Repository Roles

There are three distinct repository objects involved in any operation.

### The Authoritative Store (Remote)

The source of truth. It can be:

- A `RemoteLocation` – any URL or local filesystem path that Git can address.
- The string `"empty"` – no remote exists; the system creates a fresh local-only repository the first time.

### The Local Working Copy

A persistent clone of the authoritative store, kept on disk inside `environment.workingDirectory()` under the name given to `workingPath`. The working copy has `receive.denyCurrentBranch = ignore` so that other repositories can push into it directly.

`workingRepository.getRepository(capabilities, workingPath, initial_state)` is the gatekeeper:

- If the local copy does not yet exist (no `HEAD` file), it is created:
  - For a `RemoteLocation` which holds this host's branch: cloned from the remote URL, then made pushable.
  - For a `RemoteLocation` which answers that it holds no such branch (a new host): a new repo is initialised as for `"empty"` and connected to the remote. Nothing is pushed yet; the first `synchronize` after a commit creates the branch. A remote that cannot be reached is an error, never taken for one without the branch.
  - For `"empty"`: a new repo is initialised, made pushable, and seeded with one empty commit so the branch exists.
- If the local copy already exists, the call returns immediately without touching the remote.

The return value is the path to the `.git` directory of the working copy.

### The Temporary Work Tree

Created fresh for every transaction attempt. It is a `--depth=1` clone of the local working copy's `.git` directory. The transformation function receives a `GitStore` handle that exposes this directory via `store.getWorkTree()` and offers a `store.commit(message)` method.

The temp tree is always deleted in the `finally` block, whether the transaction succeeded or failed.

---

## Checkpoints

A checkpoint is a lightweight alternative to a full transaction. It runs:

```
git add --all
git commit -m "$MESSAGE"
```

directly on the persistent local working copy – no clone, no temp directory, no push to a remote. If the working tree is already clean (no changes since the last commit), the checkpoint is a no-op: no new commit is created.

```javascript
await checkpoint(capabilities, workingPath, initial_state, message);
// returns void; creates a new commit only when there are changes to commit
```

### `checkpointSession` — multi-commit access

When you need to render files into the work tree and then commit, or when you need
more than one commit within a single mutex scope, use `checkpointSession`:

```javascript
await checkpointSession(capabilities, workingPath, initial_state, async ({ workDir, commit }) => {
    // render files into workDir, then commit
    await commit("pre-migration snapshot");
    // … run migration …
    await commit("post-migration snapshot");
});
```

`checkpointSession` acquires the same per-path mutex as `checkpoint` and provides:

- `workDir` — absolute path to the local working copy's work tree
- `commit(message)` — stages all changes and commits (no-op when clean)

**Before invoking the callback**, `checkpointSession` always performs these steps automatically:

1. **Reset and clean**: deletes lock files (`index.lock` and the like) which a killed git process left more than five minutes ago, aborts any in-progress `merge`/`rebase`/`cherry-pick`/`revert`, then makes the repository clean. On a repository that already has commits, this includes `git reset --hard HEAD` and `git clean -fd`. On an unborn repository (no commits yet), gitstore still runs this cleanup path and may first create an `"Initial empty commit"` so the work tree can be reset into a deterministic clean state. This **discards all uncommitted changes and untracked files** in the work tree.
2. **Ensure hostname branch**: checks out the `<hostname>-main` branch with `git checkout -B`, creating or resetting that branch as needed, including after unborn-repository initialization.

Do not call `checkpointSession` if the working copy may contain uncommitted state you want to preserve. Use the lower-level gitstore APIs directly in that case.

### When to use a checkpoint vs. a transaction

| Situation | Use |
|---|---|
| You are the only writer (local-only `"empty"` repo), single commit | `checkpoint` |
| You are the only writer and need multiple commits or custom pre-commit work | `checkpointSession` |
| You need changes to survive a concurrent remote push | `transaction` |
| You want a cheap point-in-time snapshot before later synchronisation | `checkpoint` |
| You need to apply a read-modify-write against the latest remote state | `transaction` |

### Important: work-tree scope

A checkpoint commits the files that are physically present in the local working copy's work tree directory. It does **not** automatically include files committed by a preceding transaction.

A `transaction` pushes new commits into the working copy's `.git` directory but does **not** update the work tree on disk. A checkpoint that follows will commit the current work tree state, which may be missing those files. For this reason, avoid mixing transactions and checkpoints on the same `workingPath` unless you fully control what is in the work tree.

The typical safe pattern is:

- Use `transaction` for repositories that stage related changes before one final update.
- Use `checkpoint` / `checkpointSession` for local-only "empty" repositories (`runtime_state_storage` pattern) where the work tree is the single source of truth.

### No-op safety

When the working tree is clean (no changes since the last commit), `checkpoint` is a no-op: it runs `git add --all` and detects that there is nothing staged, so it skips the `git commit` call entirely. The function returns `void` without creating a commit.

### Mutex

Like `transaction`, `checkpoint` and `checkpointSession` acquire the per-`workingPath` mutex before doing any work. It is therefore safe to interleave checkpoints and transactions on the same `workingPath` from the same process without risking a partial commit.

---

## Transaction Lifecycle

```
transaction(capabilities, workingPath, initial_state, transformation)
  │
  ├─ acquire in-process mutex for workingPath
  │
  └─ transactionWithRetry
        │
        ├─ attempt N (up to maxAttempts):
        │    │
        │    ├─ workingRepository.getRepository  →  ensure local working copy exists
        │    ├─ makeTemporaryWorkTree             →  create temp directory
        │    ├─ clone(localGitDir, tempDir)       →  shallow clone into temp
        │    ├─ transformation(store)             →  caller modifies files, calls store.commit()
        │    ├─ push(tempDir → localGitDir)       →  push new commits into working copy
        │    └─ deleteDirectory(tempDir)          →  always runs, success or failure
        │
        └─ on PushError: wait delayMs, retry from top of attempt loop
           on any other error: rethrow immediately (no retry)
```

The mutex (`capabilities.sleeper.withMutex`) ensures that within the same process only one transaction for a given `workingPath` runs at a time. Cross-process or cross-machine conflicts are handled by the push-and-retry loop.

---

## Retry Semantics

Only `PushError` (thrown by `wrappers.push`) triggers a retry. Every other error propagates immediately to the caller.

The default retry configuration is 5 attempts with 0 ms delay. Callers can supply a `RetryOptions` object:

```javascript
/**
 * @typedef {object} RetryOptions
 * @property {number} maxAttempts
 * @property {number} delayMs
 */
```

A retry is a full restart: the temp tree is discarded, the working copy is re-examined, a new temp tree is cloned, and the transformation is executed again from scratch. Callers must therefore treat the transformation as *pure* – it should derive all state from the work tree provided by `store.getWorkTree()`, not from external mutable state accumulated across calls.

---

## Synchronise vs. Transaction vs. Checkpoint

Three independent operations that work on the same local copy for different purposes.

| | `workingRepository.synchronize` | `gitstore.transaction` | `gitstore.checkpoint` |
|---|---|---|---|
| **Purpose** | Bi-directional sync with real remote | Atomically mutate files via temp work tree | Directly commit current working copy state |
| **Direction** | pull this host's branch from remote, then push it | clone → transform → push to working copy | `add --all` + `commit` on working copy |
| **Temp dir** | No | Yes (cleaned up always) | No |
| **Push to remote** | Yes | No (writes to local working copy only) | No |
| **Retries** | Up to 100 attempts | Up to `maxAttempts` (default 5) on `PushError` | None |
| **Nothing-to-commit** | N/A | N/A | No-op (skips commit) |
| **Mutex** | No | Yes | Yes |

`synchronize` is never called inside `transaction` or `checkpoint`, except to set up a working copy which does not exist yet. They operate independently: transactions and checkpoints write to the local working copy; synchronisation propagates those writes to the real remote and pulls in changes made elsewhere.

### How `synchronize` pulls and pushes

The local branch is fast-forwarded to `origin/<hostname>-main` and pushed with an ordinary push: gitstore never force-pushes and never deletes a remote branch. A local branch that has diverged from the remote one is an error.

One kind of local branch has no history in common with the remote one without having diverged from it: a working copy created as `"empty"` and connected to the remote later, for example because a migration made a checkpoint while the working copy was missing. Its latest commit is a snapshot of this host's current state, so `synchronize` places it on top of the remote branch (`git merge --strategy=ours --allow-unrelated-histories`), keeping its files and both histories, and pushes the result. When such a working copy holds no files, it takes over the remote branch instead.

`synchronize` succeeds for an existing working copy only after its push succeeded.

---

## Shallow Clones and Branch Convention

All clone operations use:

```
git clone --depth=1 --no-single-branch --branch=<hostname>-main
```

The clone stays shallow because of `--depth=1`, so only the branch tips are
fetched one commit deep. The active branch is derived from
`VOLODYSLAV_HOSTNAME` as `<hostname>-main`, and the hostname must match
`[0-9a-zA-Z_-]+`. Using `--no-single-branch` keeps all remote hostname branches
discoverable locally without pulling their full history.

### Synchronising the generators database

A host's branch holds checkpoints of that host's own database and nothing else. A
synchronisation:

1. renders the live database into the working copy, commits it, and pushes this
   host's branch;
2. fetches every other `origin/<hostname>-main` branch and merges its database
   into the live one, collecting failures per hostname so that one failing host does
   not stop the others; and
3. when a merge changed the live database, renders, commits and pushes again, so that
   this host's branch holds what it just received.

Step 3 also runs when some of the hosts failed to merge. If its push fails, the
synchronisation fails; when hosts failed to merge as well, the report lists that
failure next to theirs, under this host's name. Without a change there is no commit
and nothing to push, so hosts which have everything stop producing commits.

### Sync reset targets (`Reset to Host`)

The sync API supports one reset payload form:

- `{"reset_to_hostname": "<hostname>"}` — reset to the specific hostname branch (`<hostname>-main`).

When `reset_to_hostname` is provided, the live database is reset to the snapshot
that `origin/<hostname>-main` holds:

1. the source branch is fetched and the commit it is at is noted; a host without a
   branch is refused here;
2. this host's own database is committed and pushed to its own branch, so entries
   which were not synchronised yet are in its Git history;
3. the source snapshot is read from the noted commit and the live database is reset to
   it; and
4. the resulting database is committed and pushed to this host's own branch.

The source snapshot is never written to this host's branch, which therefore keeps this
host's identity throughout. A reset that is refused or fails leaves the live database
as it was, and the branch holding it. Resetting to this host's own name returns to what
its branch held on the remote when the reset began.
This is what powers the frontend **Reset to Host** mode.

To power the **Reset to Host** UI, the backend also exposes a hostname discovery
endpoint:

- `GET /api/sync/hostnames` — returns a JSON object with a `hostnames` array of
  available hostnames that can be used as `<hostname>` values in the
  `reset_to_hostname` payload.

Example response:

```json
{
  "hostnames": [
    "laptop",
    "desktop",
    "workstation"
  ]
}
```

---

## Module Map

| File | Responsibility |
|---|---|
| `index.js` | Public API: re-exports `transaction`, `checkpoint`, `checkpointSession`, `workingRepository`, `ensureCurrentBranch`, and other gitstore helpers exposed from the package entry point |
| `transaction.js` | Acquires per-`workingPath` mutex, then delegates to retry layer |
| `transaction_retry.js` | Retry loop; distinguishes push vs. non-push errors |
| `transaction_attempt.js` | Single attempt: temp tree lifecycle, clone, transform, push |
| `checkpoint.js` | Checkpoint: `add --all` + `commit` directly on local working copy; no-op when clean (nothing to commit). Also exposes `checkpointSession` for multi-commit operations within one mutex scope. |
| `working_repository.js` | Persistent local copy: create, synchronize, expose `.git` path |
| `wrappers.js` | Thin wrappers over raw `git` calls: `clone`, `pull`, `push`, `commit`, `init`, `makePushable` |
| `transaction_logging.js` | Structured log messages for every stage of the retry lifecycle |
| `default_branch.js` | Derives the active branch name as `<hostname>-main` |

---

## Error Types

| Error class | Thrown by | Meaning |
|---|---|---|
| `PushError` | `wrappers.push` | The `git push` command failed; triggers retry in the transaction loop |
| `WorkingRepositoryError` | `working_repository.synchronize`, `initializeEmptyRepository`, `getRepository` | Could not establish a usable local copy of the repository |
| `GitUnavailable` | `wrappers.ensureGitAvailable` | The `git` executable is not on `$PATH` |

All three follow the project's error-as-value convention: use the corresponding `is*` type guard rather than `instanceof` at call sites.

---

## Known Callers

| Caller | `workingPath` | `initial_state` | Usage |
|---|---|---|---|
| `runtime_state_storage/transaction.js` | `"runtime-state-repository"` | `"empty"` | Writes transient runtime state; local-only, never pushed to a remote |
| `runtime_state_storage/synchronize.js` | `"runtime-state-repository"` | `"empty"` | Ensures the local-only runtime state repo exists |
| `generators/incremental_graph/database/gitstore.js` (`checkpointDatabase`) | `"generators-database"` | `"empty"` or a `RemoteLocation` | Records a single rendered snapshot commit of the live incremental-graph database |
| `generators/incremental_graph/database/gitstore.js` (`checkpointMigration`) | `"generators-database"` | `"empty"` | Runs a migration recording pre/post rendered snapshot commits; uses `checkpointSession` (no temp clone or push) |

---

## Incremental-Graph Checkpoint Policy

`checkpointMigration` (in `generators/incremental_graph/database/gitstore.js`)
wraps each `runMigration` call in a single `checkpointSession` and records two
commits — one before the migration callback runs and one after it completes
successfully. Normal incremental-graph writes do **not** trigger migration snapshots.

This is intentional.  LevelDB produces many small internal files at high frequency
during ordinary operation, and checkpointing every write would create an unbounded
stream of near-identical commits with little historical value.  Migration boundaries
represent discrete, application-level schema transitions that are worth preserving
as durable snapshots.

`checkpointMigration` always writes to a local-only (`"empty"`) repository, so it
uses `checkpointSession` rather than `transaction`. `checkpointDatabase` also uses
`checkpointSession`, but it is not limited to local-only repositories: some call
sites initialise it from a `RemoteLocation`. In those remote-backed cases, the
checkpoint still commits directly in the persistent working copy for its target
branch rather than cloning and pushing via `transaction`; this is acceptable
because the checkpoint branch is scoped to this writer (for example by hostname),
while the per-path mutex still serialises concurrent in-process callers.

If the migration callback fails, the pre-migration commit is already visible in
the checkpoint repository.  This is intentional: it provides a useful diagnostic
snapshot of the database state immediately before the failed migration attempt.
(This differs from the previous transaction-based approach, where atomicity would
suppress the pre-migration commit on failure — leaving no checkpoint record of
the attempt at all.)
