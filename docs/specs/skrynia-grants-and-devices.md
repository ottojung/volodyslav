# 03. Grants, devices, joining and leaving

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23. Picks used are listed in [skrynia-README.md](skrynia-README.md).

## Plain summary

You make one Volodyslav grant once, with the setup command, and open an
owner link on your first device. Each further device joins through a
one-time link made on a device you trust. Each device can write only its
own folder, can add photos and audio, and can read everything. Revoking a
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
│       └── G_read   R/*          list
└── G_invite   vy-join/*         create delete         (owner devices only)
```

(`G_invite` sits beside `G_app`, not under it, because invitations live
outside `R`; see "Invitation objects".)

Why five small grants per device instead of one: a grant has one scope, and
this way the server itself enforces "only this device writes its own
folder". With Git that was only a convention (each host pushes only its own
branch). A bug that writes into another device's folder fails with
`location_not_authorized` instead of silently corrupting a peer. Cost:
5 × 2048 bytes of quota per device. (Decision D4.)

`G_app`'s own user token is the **owner token**. It can delegate and write
anywhere under `R`, so:

- it is kept only on devices you mark as owner devices (decision D5);
- the engine never publishes or uploads with it, even on an owner device.
  An owner device is also an ordinary device with its own five grants, and
  only device management uses the owner token;
- re-issuing or removing an owner device also rotates the owner token
  (`revokeToken` the old one, `issueToken` a new one).

### Where issuer tokens live

Issuer tokens are needed to revoke or re-issue. Losing them all means the
only way to cut off one device is to revoke `G_app`, which cuts off every
device. So:

- `G_app`'s own issuer token stays with you, outside any browser, in a
  private file next to the grant operator key, written by the setup
  command.
- Each device's five issuer tokens are written by the inviting owner
  device into `R/admin/<dev>` (create-once, through the owner token). Any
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
objects ≈ devices × (journal bytes / 1 MiB + segments in flight)
        + media files × (1 + chunks)
```

Only the writing grant and its ancestors are checked on a write, and each
is charged for everything its scope matches. So device grants get the
same limits as `G_app`: `G_own` and `G_media` then fail exactly when
`G_app` would, which keeps the error in one place. The limits also need
room for one extra full copy of a device's folder for 7 days after a
migration that changes record bytes (spec 04, garbage collection).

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
 "tokens":{"own":"...","reg":"...","media":"...","jobs":"...","read":"..."},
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
2. `delegate` the five device grants from the owner token; `issueToken` on
   each; write the five issuer tokens to `R/admin/<dev>`.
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

1. Revoke every user token of the old device's five grants (issuer tokens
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
   publishes from then on in `R/d/<new>/`.

This is continuation-safe in the sense of `docs/specs/database-lifecycle.md`
§4.1: the old folder's state never moved backwards, it is frozen, and the
writer continues in exactly one place.

## Removing a device

`revokeGrant` on its five grants (owner device). Its folder stays, so its
records remain available to every device.

Revoking stops writes only. `get` is public by key, so a removed
installation that still has `R` can keep reading every state, segment and
media file, including new ones. If a device was lost or stolen rather than
retired, the remedy is a **new root**: make `R2`, have one device republish
its whole Journal and media there, re-join every other device, then delete
the old root's objects. That is a large operation, which is why D1
matters.

## Node installs (bridge period, spec 07)

A Node install joins from the same invitation with `volodyslav join
<link>`, which does the browser steps and keeps the transport settings in
a private Level database at `<working directory>/skrynia-transport`. The
presence of that database selects the Skrynia transport for synchronize
and reset; without it the installation stays on Git. The first Node device
can instead be set up directly by `volodyslav skrynia-setup`.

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
