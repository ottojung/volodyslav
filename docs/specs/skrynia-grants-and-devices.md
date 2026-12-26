# 03. Grants, devices, joining and leaving

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23; the
cache folder grant (`G_cache`) added 2026-12-26 for spec 12, not built yet. Picks used are listed in [skrynia-README.md](skrynia-README.md).

## Plain summary

You make one Volodyslav grant once, with the setup command, and open an
owner link on your first device. Each further device joins through a
one-time link made on a device you trust. Each device can write only its
own folder and its own cache folder, can add photos and audio, and can read
everything. Revoking a
lost device stops it writing, but not reading: anything that has the secret
root can keep reading until the root is changed.

## Facts about grants this relies on (as implemented)

- One grant has one scope string and one set of operations, from
  `create, modify, delete, list, delegate, subscribe, publish`.
- `delegate` makes a child with a narrower scope and operations and
  explicit `maxBytes`/`maxObjects`; it returns an issuer token.
  `issueToken` (issuer token) returns user tokens; `revokeToken` and
  `revokeGrant` cut access; `revokeGrant` cascades and never deletes
  objects.
- Every grant is charged for every object its scope matches, whoever wrote
  it, and every ancestor's limit is checked.

## Grant tree

```
root (operator)
├── G_app      scope R/*         create modify delete list delegate subscribe
│   └── per device <dev>:
│       ├── G_own    R/d/<dev>/*  create modify delete
│       ├── G_reg    R/dev/<dev>  create
│       ├── G_media  R/a/*        create
│       ├── G_jobs   R/jobs/*     create modify
│       ├── G_cache  R/c/<dev>/*  create delete list    (spec 12)
│       └── G_read   R/*          list
└── G_invite   vy-join/*         create delete         (owner devices only)
```

(`G_invite` sits beside `G_app`, not under it, because invitations live
outside `R`; see "Invitation objects".)

Why six small grants per device instead of one: a grant has one scope, and
this way the server itself enforces "only this device writes its own
folder". With Git that was only a convention (each host pushes only its own
branch). A bug that writes into another device's folder fails with
`location_not_authorized` instead of silently corrupting a peer. Cost:
6 × 2048 bytes of quota per device. (Decision D4, which had five; the sixth,
`G_cache`, came with spec 12.)

`G_cache` is the device's **cache folder**: the browser uploads the exact
bytes of a Journal row or value there, named by their SHA-256, before it
drops its local copy, and reads them back by key (spec 12, "The cache
folder"). It has `list` and `delete` so the device can clean up objects no
local stub names any more, and no `modify`, because an object there is
never changed. It holds only data that is also in the published Journal, so
deleting it loses nothing. Its scope is the device's own, unlike
`G_media`'s, so one browser's cleanup can never delete another's objects.

`G_app`'s own user token is the **owner token**. It can delegate and write
anywhere under `R`, so:

- it is kept only on devices you mark as owner devices (decision D5);
- the engine never publishes or uploads with it, even on an owner device.
  An owner device is also an ordinary device with its own six grants, and
  only device management uses the owner token (deleting a removed device's
  cache folder is device management);
- re-issuing or removing an owner device also rotates the owner token
  (`revokeToken` the old one, `issueToken` a new one).

### Where issuer tokens live

Issuer tokens are needed to revoke or re-issue. Losing them all means the
only way to cut off one device is to revoke `G_app`, which cuts off every
device. So:

- `G_app`'s own issuer token stays with you, outside any browser, in a
  private file next to the grant operator key, written by the setup
  command.
- Each device's six issuer tokens are written by the inviting owner
  device into `R/admin/<dev>` (create-once, through the owner token; the
  cache folder adds one planned change, see "Browsers that joined before
  the cache folder"). Any
  owner device can then manage any device. This object is readable by
  anything that holds `R`; that is consistent with D1, where `R` already
  means full read access, and the per-device grants exist to stop
  accidental writes, not a device you no longer trust (that case needs a
  new `R`, see below).

Publishing the frontend uses a separate release grant with `publish` on
`apps/volodyslav/*`, used by a release command, exactly as `kawun-deploy`
does. Devices never hold `publish`.

## Limits

`G_app` gets `maxBytes` and `maxObjects` sized from the volume
measurements (spec 10):

```
bytes   ≈ devices × journal bytes × 1.2   (republication + garbage margin)
        + media bytes × 1.05              (chunk overhead)
        + Σ cache maxBytes                (one per device, below)
        + devices × 6 × 2048              (the device grants themselves)
objects ≈ devices × (journal bytes / 1 MiB + segments in flight)
        + media files × (1 + chunks)
        + Σ cache maxObjects
```

Only the writing grant and its ancestors are checked on a write, and each
is charged for everything its scope matches. So device grants other than
`G_cache` get the same limits as `G_app` (`skrynia/devices.js:93-103`):
`G_own` and `G_media` then fail exactly when `G_app` would, which keeps the
error in one place. The limits also need room for one extra full copy of a
device's folder for 7 days after a migration that changes record bytes
(spec 04, garbage collection).

**`G_cache` gets limits of its own**, the cache cap, so that a browser's
cache can fill up without touching what publishing needs. Every cache
object is also charged to `G_app`, because `G_app`'s scope `R/*` matches it,
which is why `G_app`'s limits gain the sum of every device's cache cap
above: a full cache then stops only that browser's drops (spec 12, "When
things go wrong"), never a publish. Default cache cap per device:

| Limit | Default | Why |
| --- | --- | --- |
| `maxBytes` | 1 GiB | five times the default local limit of 200 MB. For roughly ten thousand entries a browser drops tens of MB of Journal rows and values (photos and audio never go to the cache), so this leaves room for years of growth and for the garbage a migration leaves until the next cleanup |
| `maxObjects` | 100,000 | every cache object is at least 4 KiB or a range of up to about 1 MiB, so 1 GiB holds at most about 230,000 of the smallest; values that size are a minority |

An owner device can raise one device's cap from the Devices page by
delegating a new `G_cache` with the larger limits and revoking the old one
(the grant operations can't change a grant's limits) and replacing the
`cache` issuer in `R/admin/<dev>` as in "Browsers that joined before the
cache folder". When the device's old cache token is refused, it reads
`R/admin/<dev>` again and issues itself a token from the new issuer. Its
objects stay, because they belong to the folder, not to the grant. `G_app`
must have room for the new cap first.

## First installation (once)

`volodyslav skrynia-setup`, from your root user token:

1. Generate `R` (256 random bits).
2. `delegate` `G_app` from your root user token: scope `R/*`, the
   operations above, limits.
3. `issueToken` on `G_app`: the owner token.
4. `delegate` `G_invite` from your root user token (scope `vy-join/*`,
   create and delete).
5. Write a one-time invitation object `vy-join/<sha256(k)>` (see below)
   carrying `R`, the owner token, the invite token and a fresh device,
   and print the owner link `https://vau.place/a/volodyslav/#k=<k>&p=<program>`.

The command only calls ordinary grant operations; nothing is added to
vau.place.

## Invitation objects: `vy-join/<sha256(k)>`

`k` is 256 random bits, carried only in the link's `#fragment`, which
browsers never send to servers. The object key is `vy-join/` plus the hex
SHA-256 of `k`, so a log line with the key doesn't reveal `k`. Reading
an invitation needs no token (reads are public by key); only its 256-bit
unguessable name protects it, until it expires.

The invitation must carry `R`, so it can't live under `R` (the joining
browser doesn't know `R` yet). Its key alone is enough to read it, so the
body is **encrypted** with AES-GCM under a key derived from `k` (HKDF,
WebCrypto). A leaked object key then reveals nothing. This is the only
cryptography in the design (decision D18). Decrypted content (JSON):

```json
{"format":1,"root":"vy/<64 hex>","device":"<16 letters>","label":"Laptop",
 "tokens":{"own":"...","reg":"...","media":"...","jobs":"...","cache":"...","read":"..."},
 "owner":null,
 "restoreFrom":null,
 "expires":"2027-01-06T10:00:00Z"}
```

`owner` holds the owner token (and its grant id and the invite token) only
in an owner link. `restoreFrom` (optional) names an old device folder to
continue (see "Restoring").

## Joining a device

On an owner device, "Add a device":

1. Pick a fresh `<dev>` (16 random letters; retry if `R/dev/<dev>` exists).
2. `delegate` the six device grants from the owner token (`G_cache` with
   the cache cap, the others with `G_app`'s limits); `issueToken` on each;
   write the six issuer tokens to `R/admin/<dev>`.
3. `create` the invitation object and show the link (and a QR code).

On the new installation, opening the link:

1. Read `k` from the fragment and strip it from the address bar at once.
2. `get` the invitation; check `expires`. An installation that has already
   joined a folder refuses a second link.
3. Save `R`, `<dev>`, the tokens and a fresh random installation nonce in
   local transport settings.
4. Create the local database as a fresh installation: new fingerprint,
   empty Journal (spec 06), or restore it (see "Restoring").
5. At the first synchronization, `create R/dev/<dev>` with its fingerprint
   as `writer` and its nonce as `installation`. If it fails with
   `object_exists`: read it; if either differs, this link was already used
   by another installation, so stop and say so.
6. The invitation is deleted by an owner device once it sees `R/dev/<dev>`
   registered, or once it has expired. The new device holds no invite
   token, so it can't delete it itself. Only the device that wrote the
   invitation knows which key names which device (the content is sealed),
   so `add-device` keeps `{key, device, expires}` in its local store and
   each synchronization of that device deletes what is due
   (`skrynia_sync/invitations.js`). An owner link is remembered by the
   device that opens it, which holds the invite token, so the first
   owner link from `skrynia-setup` is deleted too.
7. The first synchronization reads every device's state and imports
   (spec 04).

## Restoring a device whose installation lost its data

Browsers can clear storage. Two ways back (decision D6):

- **Restore** (when the old folder has published anything): the new
  installation continues the old Journal writer, so the number of writers,
  which every record's context carries, doesn't grow.
- **Join as new**: the new installation is a new writer and syncs
  everything. Always safe, but each one adds a writer for good.

Either way, records the lost installation never published are gone, the
same as losing a phone today.

Restore, done from an owner device ("Restore device"):

1. Revoke every user token of the old device's grants (issuer tokens
   from `R/admin/<old>`). The old installation, if it is still alive
   anywhere, can no longer write. Its folder is now frozen.
2. Make a **new** device `<new>` exactly as in "Joining", with
   `restoreFrom: <old>` in the invitation.
3. The new installation reads `R/d/<old>/state`. If absent (the old device
   never published), it continues as a plain new device. If present, it
   first creates `R/dev/<new>` with `writer = <old state's fingerprint>`
   and its own installation nonce. That `create` succeeds for exactly one
   installation, so opening the link twice can't produce two copies of one
   writer.
4. The winner restores from the old folder (spec 04, "Absent restore") and
   publishes from then on in `R/d/<new>/`. It starts with an empty cache
   folder `R/c/<new>/`. The old cache folder `R/c/<old>/` is named by no
   stub anywhere, so the owner device deletes it, as in "Removing a device".

This is continuation-safe in the sense of `docs/specs/database-lifecycle.md`
§4.1: the old folder's state never moved backwards, it is frozen, and the
writer continues in exactly one place.

## Removing a device

`revokeGrant` on its grants (owner device). Its folder stays, so its
records remain available to every device.

Its cache folder stays too, because `revokeGrant` never deletes objects
(`skrynia/devices.js:183-191`). It holds only data that is also in the
published Journal, so the owner device then deletes it with the owner
token: `list R/c/<dev>/*`, then `delete` each key with `ifSha256`. If that
stops halfway (closed tab, offline), the Devices page shows the device as
"removed, cache not yet emptied" and finishes the next time it is open on an
owner device. Nothing is lost if it never finishes; it only costs quota.

Revoking stops writes only. `get` is public by key, so a removed
installation that still has `R` can keep reading every state, segment and
media file, including new ones. If a device was lost or stolen rather than
retired, the remedy is a **new root**: make `R2`, have one device republish
its whole Journal and media there, re-join every other device, then delete
the old root's objects. That is a large operation, which is why D1
matters.

## Browsers that joined before the cache folder

Browsers that joined on this branch before `G_cache` existed have five
grants and no cache folder. They keep working; they just never drop
anything, so past the limit they go over it and Settings says why ("this
browser has no space on vau.place yet; an owner device can add it on the
Devices page"). Transport settings without a `cache` token stay valid.

On an owner device, the Devices page lists such devices with **Add cache
folder**. For each one it:

1. `delegate`s `G_cache` for that device from the owner token, with the
   cache cap; `issueToken` on it;
2. adds the new issuer token to `R/admin/<dev>` with `modify` and `ifSha256`
   (the object was created once; this is its one planned change, and the
   hash check stops two owner devices from overwriting each other). If
   `R/admin/<dev>` already names a `cache` issuer, it stops and uses that
   one.

The device itself, at its next synchronization, reads `R/admin/<dev>` (any
holder of `R` can, see "Where issuer tokens live"), finds the `cache`
issuer, calls `issueToken` on it, and keeps the user token in its transport
settings. No new link is needed. The owner device does the same for its own
folder. A device that never synchronizes again never gets one, which costs
only the unused grant.

## Node installs (bridge period, spec 07)

A Node install joins from the same invitation with `volodyslav join
<link>`, which does the browser steps and keeps the transport settings in
a private Level database at `<working directory>/skrynia-transport`. The
presence of that database selects the Skrynia transport for synchronize
and reset; without it the installation stays on Git. The first Node device
can instead be set up directly by `volodyslav skrynia-setup`.

A Node install gets the same six grants and never uses `G_cache`: a Node
database stores everything locally (spec 12, "Only browser databases do
this").

## Identity summary

| Thing | What it is | Where it lives |
| --- | --- | --- |
| Journal writer | the database fingerprint, as today | in the database |
| Device name `<dev>` | transport name of a folder | transport settings |
| Device ↔ writer binding | `R/dev/<dev>.writer` and `.installation` | store, written once |
| Label ("Phone") | human name | `R/dev/<dev>`, invitation |
| Hostname | not used for Skrynia sync | — |

On the Skrynia transport, `reset` names its target by device name or
label. The analyzer-host setting (`VOLODYSLAV_ANALYZER_HOSTNAME`) is
replaced by job leases (spec 06).

## Note on fingerprint size

Today's fingerprint is 16 letters, but it comes from a 32-bit random seed
(`backend/src/random/seed.js`), so there are only about 4 billion
possible writers. With a handful of devices the chance of two colliding is
about one in a billion, so this is not a blocker. Browsers make new
writers more often than Termux installs did. The format is frozen by
intent until issue #1606 has an assignee, so this is only noted here.
