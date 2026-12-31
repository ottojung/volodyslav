# 01. Architecture

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23. Picks used are listed in [skrynia-README.md](skrynia-README.md).

## Rules this design follows (Lemko's words)

- "I like option 2 most": Volodyslav becomes a Skrynia app, like Kawun.
- "I want the whole app to be based on the Skrynia grants interface, no
  custom modules."
- "Browser only": no background client on Gunter. Nothing runs while every
  device is closed.

What these rules mean in practice (my reading, derived, not Lemko's words):

- Volodyslav adds **no WASM program, no FFI provider and no new grant
  operation** to vau.place. It is an ordinary client of the shared grant
  service, the same as Kawun. This matches the skrynia-apps intent "Shared
  grant interface for all applications" and the kernel's "no application
  protocols" rule.
- The only server is vau.place as it is today: nginx, the generic kernel,
  Program 0 and the shared grant service.
- All Volodyslav logic runs in the browser: the incremental graph, the
  Journal, AI calls, scheduled jobs, media handling.

## The picture

```
 Phone browser          Laptop browser          (any other browser)
 ┌──────────────┐       ┌──────────────┐
 │ Volodyslav   │       │ Volodyslav   │        each browser profile =
 │ PWA          │       │ PWA          │        one device = one Journal
 │  UI (React)  │       │  UI (React)  │        writer
 │  core worker │       │  core worker │
 │  IndexedDB   │       │  IndexedDB   │
 └──────┬───────┘       └──────┬───────┘
        │ same-origin POST /_skrynia/ (grant frames)
        ▼                      ▼
 ┌───────────────────────────────────────────────┐
 │ vau.place (unchanged)                         │
 │  nginx ── /a/volodyslav/  published frontend  │
 │        └─ /_skrynia/      kernel → Program 0  │
 │                            → shared grant svc │
 │  grant store: one secret Volodyslav root      │
 │    devices' Journal publications + media      │
 └───────────────────────────────────────────────┘
        │
        ▼ direct from the browser
   OpenAI / Gemini APIs
```

## What stays and what goes

Stays, essentially unchanged:

- The Journal and incremental graph (about 48k lines), their specs, laws
  and tests. The browser runs the same engine.
- The domain logic: events, entries, config, ontology, diary, AI prompts.
- The frontend screens.
- The scheduler logic, which already says that after downtime a task runs
  once on resume and missed runs are not made up (`docs/specs/scheduler.md`).

Replaced:

- **Git sync** → the Journal-over-grants protocol (spec 04).
- **rsync media sync** → media objects in the store (spec 05).
- **Express server and its 40 routes** → direct calls from the UI into the
  core worker (spec 06).
- **LevelDB on disk** → the same Level API over IndexedDB (`browser-level`).
- **Termux binaries** (`termux-notification`, `termux-wifi-connectioninfo`)
  → the Notification API, or nothing.

Gone, with no replacement under "browser only" (decisions in
`skrynia-README.md`):

- `volodyslav-daily-tasks`, the external program run at 2 AM.
- Watching the phone's recordings folder.
- Any work while every device is closed.

## Components

| Component | Where | Spec |
| --- | --- | --- |
| Store layout under one secret root | grant store | 02 |
| Grants, device identity, joining and leaving | grant store + browser | 03 |
| Journal publication and reading peers | core worker | 04 |
| Media upload, download and cache | core worker | 05 |
| Browser host: storage, worker, tabs, AI, jobs, UI adapter | browser | 06 |
| Moving existing data and devices | Node + browser | 07 |
| Failure, offline and recovery behaviour | everywhere | 08 |
| Tests | CI | 09 |

## The one idea to keep in mind

Git gave Volodyslav two things: **immutable content-addressed pieces**
(blobs, trees) and **one moving pointer per host** (the branch). The grant
store offers exactly the tools to rebuild that:

- `create` gives write-once objects, and naming them by their SHA-256
  makes them content-addressed.
- `modify` with `ifSha256` gives one compare-and-swap pointer per device.

So the design is a very small Git made of grant objects: each device's
`state` object is its commit, and it names immutable record segments the
way a commit names blobs. That keeps every property the Journal relied on
from Git (one consistent snapshot per peer, publication that never moves
backwards, a clear "definitely absent") without any server code.

## Same-origin requirement

The kernel adds no CORS headers and answers only `POST /`. Browsers send
grant frames as `application/octet-stream`, which needs a CORS preflight
from any other origin. So the app must be served from vau.place itself,
at `https://vau.place/a/volodyslav/`, talking to `/_skrynia/` (Kawun does
the same). A separate origin would need nginx changes on Gunter.
