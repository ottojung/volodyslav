# 03. Grants, devices, joining and leaving

Status: normative for branch `next-waterfall-skrynia`, 2026-12-23; the
cache folder grant (`G_cache`) added 2026-12-26 for spec 12 and revised
after its second review the same day, built the same day except for raising
a cap (section "What the code does"). Picks used are listed in [skrynia-README.md](skrynia-README.md).

## Plain summary

You make one Volodyslav grant once, with the setup command, and open an
owner link on your first device. Each further device joins through a
one-time link made on a device you trust. Each device can write only its
own folder (and, for a browser, its own cache folder), can add photos and
audio, and can read everything. Revoking a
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
│       ├── G_cache  R/c/<dev>/*  create delete list    (browsers only, spec 12)
│       └── G_read   R/*          list
└── G_invite   vy-join/*         create delete         (owner devices only)
```

(`G_invite` sits beside `G_app`, not under it, because invitations live
outside `R`; see "Invitation objects".)

Why small grants per device instead of one: a grant has one scope, and
this way the server itself enforces "only this device writes its own
folder". With Git that was only a convention (each host pushes only its own
branch). A bug that writes into another device's folder fails with
`location_not_authorized` instead of silently corrupting a peer. Every
device has the five of decision D4; a browser has a sixth, `G_cache`, which
came with spec 12. A Node install has none, because a Node database stores
everything locally (spec 12, "Only browser databases do this"). Cost: 2048
bytes of quota per grant, plus 128 bytes for every user token of a grant
after its first (`skrynia/memory_store_model.js:216`), so each grant gets
exactly one user token.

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
  An owner device is also an ordinary device with its own grants, and only
  device management uses the owner token (emptying a restored device's cache
  folder is device management);
- re-issuing or restoring an owner device also rotates the owner token
  (`revokeToken` the old one, `issueToken` a new one).

### Where issuer tokens live

Issuer tokens are needed to revoke or re-issue. Losing them all means the
only way to cut off one device is to revoke `G_app`, which cuts off every
device. So:

- `G_app`'s own issuer token stays with you, outside any browser, in a
  private file next to the grant operator key, written by the setup
  command.
- Each device's issuer tokens are written by the inviting owner device
  into `R/admin/<dev>` (created once, through the owner token). Spec 12
  adds four changes to it, each a `modify` with `ifSha256`, so two
  owner devices can't overwrite each other: adding the `cache` entry,
  replacing it when the cap is raised, marking the device `removed`
  (disconnected) or clearing that mark, and marking it `emptied` once a
  restore revoked its access (see "Limits", "Browsers that joined before the
  cache folder" and "Disconnecting a device"). The `cache` entry differs from the others: it holds
  the grant id, the issuer token and the cap (`maxBytes`, `maxObjects`), and
  no user id, because the owner issues no user token for it (below). Any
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
        + Σ cache maxBytes                (one per browser, below)
        + grants × 2048                   (the device grants themselves)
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
which is why `G_app`'s limits gain the sum of every browser's cache cap
above: a full cache then stops only that browser's drops (spec 12, "When
things go wrong"), never a publish. Default cache cap per browser:

| Limit | Default | Why |
| --- | --- | --- |
| `maxBytes` | 1 GiB | five times the default local limit of 200 MB. For roughly ten thousand entries a browser drops tens of MB of Journal rows and values (photos and audio never go to the cache), so this leaves room for years of growth and for the garbage a migration leaves until the next cleanup |
| `maxObjects` | 100,000 | every cache object is at least 4 KiB or a range of up to about 1 MiB, so 1 GiB holds at most about 230,000 of the smallest; values that size are a minority |

**`G_app` must have room for every cap at once.** The grant service doesn't
stop a parent from delegating more than it holds: `delegate` checks only that
the parent has room for the child grant itself
(`skrynia/memory_store.js:195`), and every write is checked against every
ancestor (`memory_store_model.js:227-235`). So `G_app` can be overcommitted,
and then a full set of cache folders would make publishing fail. Before an
owner device delegates a `G_cache` or raises a cap, it checks, and refuses
with a message naming the numbers when the check fails:

```
G_app's current use (inspect, owner token; this already counts every
                     object in every cache folder, disconnected devices'
                     folders included)
+ Σ the cap of every live cache grant (from each R/admin/<dev> not marked
                     removed (disconnected), the new or raised cap in place
                     of the old)
+ one extra full copy of the largest device folder (the margin above)
≤ G_app's maxBytes, and the same for objects
```

This counts what is already in live cache folders twice (once in the use,
once in the cap), which errs toward refusing; a precise count would need a
`head` of every cache key, because `list` returns keys only
(`skrynia/client.js:189-201`). A disconnected device's folder stays in the use;
a restored one's until it is emptied ("Disconnecting a device"). Two owner devices acting at the
same moment could still overcommit; the Devices page runs the same sum each
time it opens and warns when it doesn't fit, naming which caps to lower.
As built: on an owner device the listing runs the sum for the caps as they
are (`cacheRoomShortfall`, `skrynia/cache_grant.js`, called from
`ownerViewOfCaches` in `skrynia_sync/device_admin.js`) and answers
`cacheRoom` with the numbers and the browsers that have a cache folder,
largest cap first; the page and `volodyslav devices` say in plain words
that the cache folders no longer fit at once and name those browsers to
disconnect. The sum lists every device folder (the margin above), a few
requests per device, which only an opening of the page pays. When it
can't be run, the listing carries no warning and logs why.

**`G_app`'s own limits are fixed.** They are set once by `skrynia-setup`
(`setupInstallation`, `skrynia/devices.js:231`), and a grant's limits can't
be changed. An installation set up before the cache term was in the sizing
above needs a new `G_app` with larger limits, delegated from the root token,
and then every device re-issued under it (the cost decision D4 names). No
such installation exists on the real vau.place for this branch, which hasn't
been released; test installations are simply set up again.

**Raising one browser's cap**, from the Devices page on an owner device (the
grant operations can't change a grant's limits):

1. Run the room check with the new cap in place of the old one.
2. `delegate` a new `G_cache` for that device with the larger limits. Issue
   no user token for it.
3. `modify` `R/admin/<dev>` (with `ifSha256`) so that its `cache` entry
   names the new grant, with `replaces` naming the old grant id and issuer.
4. `revokeGrant` the old grant, then `modify` `R/admin/<dev>` again to drop
   `replaces`. An owner device that finds a `replaces` left by an
   interrupted raise finishes step 4 (`grant_not_found` counts as done).

The device's token for the old grant is then refused. It reads
`R/admin/<dev>`, finds a `cache` entry whose grant id differs from the one
it holds, and issues itself one token from that issuer (once per grant id,
so the quota pays for no spare tokens). If the entry names the same grant
id it holds, or the device is marked `removed`, it issues nothing and stops
dropping: its grant was revoked on purpose. Its objects stay, because they
belong to the folder, not to the grant.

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
continue (see "Restoring"). The invitation carries no cache token: a
browser issues its own from `R/admin/<dev>` (step 2 below and "Browsers that
joined before the cache folder").

## Joining a device

On an owner device, "Add a device":

1. Ask whether the new installation is a browser (the default) or a
   computer running Node (`volodyslav join`), and pick a fresh `<dev>` (16
   random letters; retry if `R/dev/<dev>` exists).
2. For a browser, first run the room check ("Limits"); it only reads, so
   when it can't reach vau.place nothing has been made yet and "Add a
   device" fails as a whole. Then `delegate` the five device grants from the
   owner token with `G_app`'s limits, and `issueToken` on each. For a
   browser whose room check passed, `delegate` `G_cache` with the cache
   cap, issuing no user token. Write the issuer tokens, and for a browser
   the `cache` entry, to `R/admin/<dev>`; once the five grants exist this
   object is always written. If the room check refuses, or `G_cache` can't
   be delegated, the browser joins without a cache folder, the Devices page
   says why, and "Add cache folder" can give it one later.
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
   by another installation, so stop and say so. A browser then reads
   `R/admin/<dev>`; if it has a `cache` entry, the browser calls
   `issueToken` on it once and keeps the grant id and the user token in its
   transport settings. A Node install skips this.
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
   anywhere, can no longer write. Its folder is now frozen. Its `G_cache`
   is revoked whole (`revokeGrant`), not only its token: the issuer token
   is in `R/admin/<old>`, which the old installation can read, and a
   browser re-issues itself a cache token when its own is refused
   ("Limits"), so a revoked token alone would not stop it. Before that,
   `R/admin/<old>` is marked `removed` (`modify` with `ifSha256`).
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
   folder `R/c/<new>/`. It restores from the old folder's published
   records, never from `R/c/<old>/`, so the old cache folder is named by no
   stub anywhere; the owner device empties it right after making the link,
   as in "Disconnecting a device", including what happens when that is
   interrupted.

This is continuation-safe in the sense of `docs/specs/database-lifecycle.md`
§4.1: the old folder's state never moved backwards, it is frozen, and the
writer continues in exactly one place.

A restore that stops after step 1 (a dropped connection while the new
device's grants are made) leaves the old device marked `removed` and frozen
with no link. Making the link again from the Devices page is safe: step 1
takes a device already marked and frozen as it is (`grant_not_found` and
`user_not_found` count as done), so "Continues" lists removed devices too.
What must not happen is a second restore of a device whose first link was
opened, which would make two copies of one writer: "Add a device" refuses a
restore of a device that a device which joined later already continues (its
registration names the same writer; `continuedBy` in
`skrynia_sync/device_admin.js`). A first link that was made and never opened
can't be seen this way; it is never shown when the answer was lost, so
nobody opens it.

The link is always made on another owner device: a device can't make a
restore link for itself (`inviteDevice` refuses it), so a folder whose only
owner device is the one to restore first adds a second owner device. A
browser that restores into itself, as Settings advises when cache items are
lost (spec 12, "When things go wrong"), first clears the site's data, since
joining refuses an installation that has already joined; anything it saved
after the link was made is lost with the frozen folder.

## Disconnecting a device

On an owner device, **Disconnect** is one `modify` of `R/admin/<dev>` (with
`ifSha256`) that adds the `removed` mark. Every device reads that mark and
leaves the device out of synchronization and reset, whatever version its
folder is on (spec 02, "A disconnected device is no peer"). Nothing else
changes: its folder, its grants and its cache folder stay, the entries it
sent to vau.place stay there, and other devices keep what they imported
from it. A disconnected device that finds its own mark does not
synchronize and says it is disconnected. **Reconnect** clears the mark, and
the device syncs again as any other, under the same version rule. It runs
the room check first for a browser with a cache folder, since a
disconnected device's cap is not counted ("Limits"); it refuses a device
whose access was revoked (`emptied`, a later device continuing it, or its
grants gone), which only a new link brings back.

Because its grants live, a disconnected installation that is still running
can still write where they reach: its own folder and cache folder (which
nobody reads, but which count against `G_app`'s quota), new media objects
(create only, at keys no entry of another device names), and job leases
(`R/jobs/`), so a lost device on an older build can take an hour's lease
and the others skip that hour. It cannot change another device's folder,
any admin object, the registrations or the invitations. A device lost for
good is restored ("Restoring a device"), which revokes its access.

A restore's old device is marked `removed` the same way, then frozen, and
its cache folder is emptied after the link exists (`head` each key and
`delete` it with `ifSha256` set to the hash `head` reported, with the owner
token, deleting only keys `layout.cacheObjectOfKey` names as that folder's;
spec 12, "Cleaning up"), and then it is marked `emptied`. If the emptying
is interrupted, an owner device's Devices page finishes it once the new
device has registered (`finishRemovedDevices` for the devices a later
device continues).

Revoking stops writes only. `get` is public by key, so a restored or
disconnected installation that still has `R` can keep reading every state, segment and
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

On an owner device, the Devices page lists every device whose
`R/admin/<dev>` has no `cache` entry and is not marked `removed`, with
**Add cache folder**. The page can't tell a browser from a Node install
(neither the registration nor `R/admin/<dev>` says), so the owner picks the
browsers by their labels; a Node install given one never uses it, which
costs the grant's 2048 bytes and its cap in the room check until the
device is disconnected (the page has no action that removes a cache folder
alone; "Node installs" below). For each one it:

1. runs the room check ("Limits") with the new cap, and stops with its
   message if it fails;
2. `delegate`s `G_cache` for that device from the owner token, with the
   cache cap, and issues **no** user token (an owner-issued token would
   never reach the device, and every token after a grant's first costs
   128 bytes of quota);
3. adds the `cache` entry (grant id, issuer token, cap) to `R/admin/<dev>`
   with `modify` and `ifSha256`. If `R/admin/<dev>` has meanwhile gained a
   `cache` entry (another owner device was quicker), it revokes the grant
   it just made and uses that one.

If this stops between steps 2 and 3, a grant exists that nothing names; it
costs 2048 bytes and its cap is not counted by the room check. The page
keeps the grant ids it delegated in its local store until step 3 is done,
and revokes any it finds left over the next time it opens.

The device itself, at its next synchronization, reads `R/admin/<dev>` (any
holder of `R` can, see "Where issuer tokens live"), finds the `cache`
entry, calls `issueToken` on it once, and keeps the grant id and the user
token in its transport settings. No new link is needed. The owner device
does the same for its own folder. A device that never synchronizes again
never gets one, which costs only the unused grant.

## What the code does (stage 3 of spec 12, built)

- `R/admin/<dev>` is read and written by `skrynia/device_admin_object.js`:
  `readDeviceAdmin` returns the five issued roles (and throws when one is
  missing), the optional `cache` entry (grant id, issuer token, cap; no
  user id), any `replaces`, and two marks, `removed` and `emptied`;
  objects without the optional parts stay valid. Every change after the
  `create` is a `modify` with `ifSha256` that reads again and decides again
  when another owner device changed the object first. `removed` is the
  disconnected mark; `emptied` marks a device whose access was revoked and
  cache folder emptied (a restore's old device).
- `issueDevice` takes whether the device is a browser. For a browser it
  runs the room check before making any grant, then after the five grants
  delegates `G_cache` with the default cap and no user token
  (`skrynia/cache_grant.js`), and writes the `cache` entry into the admin
  object it creates. A refused room check, or any error from delegating
  `G_cache`, is returned beside the link (`cacheRefused`), and the browser
  joins without a cache folder. "Add
  a device" asks for it: the devices route takes `browser` (true unless it
  is `false`), and `volodyslav add-device` and `restore-device`, which run on
  a computer, make a computer's link unless given `--browser`; they print
  `cacheRefused` when a browser's link comes without a cache folder.
- The room check sums `G_app`'s use (`inspect`), the caps of every admin
  object not marked `removed` (with the new cap in place of the device's
  own), the default cap for every admin object that does not parse, the
  2048 bytes of a new grant and of each grant made with it (a new device's
  five), and the largest device folder (`skrynia/device_folder_size.js`).
  A folder is measured by listing `R/d/*` once and reading its newest state
  and that state's pages, which name every segment with its size; only an
  object they don't name (a big record's chunks and manifest, an object an
  older state left) gets a `head`, and a folder whose state or pages don't
  read gets a `head` of every key. It compares bytes and objects separately
  with `G_app`'s limits.
- `freezeDevice` (restore) revokes the user tokens of the five roles and
  `revokeGrant`s `G_cache` and any grant it `replaces`. Restore marks the
  old device `removed` first and empties its cache folder after the link
  exists. "Disconnect" is `markDeviceRemoved` and "Reconnect" is
  `reconnectDevice` (`skrynia/cache_folder_admin.js`; routes `POST
  /devices/:name/disconnect` and `/reconnect`, commands `volodyslav
  disconnect-device` and `reconnect-device`). `finishRemovedDevices`, run
  when an owner device lists the devices, finishes an interrupted restore
  of a device a later device continues.
- "Add cache folder" is `addCacheFolder` (route `POST /devices/:name/cache`,
  command `volodyslav add-cache-folder <device>`). It refuses a device
  marked `removed`, and one whose grants are revoked without the mark
  (`deviceGrantsRevoked`: a `revokeToken` of the `own` grant for a user no
  credential has, which changes nothing on a live grant and is refused with
  `grant_not_found` on a revoked one). It keeps the grant ids it
  delegated in the owner device's transport store until the admin object
  names them, and revokes leftovers the next time it runs.
- The Devices page (`frontend/src/DevicesPage/`) shows, on an owner device,
  each device's status under its name (no cache folder, cache folder,
  disconnected, disconnected for good when its access was revoked, and "it
  can no longer reach vau.place" for a device whose grants are revoked with
  no `removed` mark), "Add cache folder" beside every device that has none
  and is not disconnected, "Disconnect" beside every other device not
  disconnected, and "Reconnect" beside a disconnected device whose access
  was not revoked. A device that a device which joined later continues (an
  older build's restore revoked its tokens and left its grants, so the
  probe reads it as live) reads as revoked, gets no "Add cache folder" and
  no "Reconnect", and `addCacheFolder` refuses it. A restore an older build made
  whose new device never joined can't be told from a live device, so it
  still reads as live. A probe that fails (busy, unanswered) shows that
  device's cache status as not known right now instead of failing the whole
  page. "Add a device" asks
  whether the new device is a browser (the default) or a computer, and
  whether it continues a device whose data was lost ("Continues", which
  lists every other device, disconnected ones too, see "Restoring a device");
  with a device chosen it makes a restore link ("Restore device"). It shows
  `cacheRefused` beside the link. A device can't restore itself
  (`inviteDevice` refuses a `restoreFrom` naming the device that makes the
  link).
- The browser's own cache token is `TransportSettings.cache` (grant id and
  token), beside `tokens`, not inside them, so the five tokens an
  invitation carries keep their shape. It is written only when present, so
  the settings of a device without one are stored as before. At each
  synchronization a browser database (never a Node one) reads its admin
  object and issues itself a token when the `cache` entry names a grant it
  holds none for (`skrynia_sync/cache_token.js`); a disconnected device
  issues nothing. A crash between `issueToken` and writing the
  settings costs one more token (128 bytes) at the next synchronization.
- `skrynia/layout.js` has the cache keys (`cacheScope`, `cacheObjectKey`,
  `cacheObjectOfKey`). `skrynia-setup` takes `G_app`'s limits from the
  operator, who sizes them with the cache term ("Limits").
- Not built yet: raising a cap (the steps in "Limits"; the device side
  already takes up a new grant id), and the Devices page's warning when the
  sum stops fitting.

## Node installs (bridge period, spec 07)

A Node install joins from the same invitation with `volodyslav join
<link>`, which does the browser steps and keeps the transport settings in
a private Level database at `<working directory>/skrynia-transport`. The
presence of that database selects the Skrynia transport for synchronize
and reset; without it the installation stays on Git. The first Node device
can instead be set up directly by `volodyslav skrynia-setup`.

A Node install gets the five grants and no `G_cache`: a Node database
stores everything locally (spec 12, "Only browser databases do this"), so
"Add a device" makes a computer's link without one.

**A Node install that opens a browser's link** keeps the `G_cache` the
link's device was given, and never uses it: nothing gives it back, so it
costs the grant's 2048 bytes and its cap in every room check until the
device is disconnected. Nothing tells the two apart afterwards (neither the
registration nor `R/admin/<dev>` says what kind of installation joined),
so the Devices page lists it as a device with a cache folder. "Add a
device" says so beside a browser's link: open it in a browser, and make a
computer's link for a computer (`AddDeviceCard.jsx`). The same holds for a
Node install given a cache folder by "Add cache folder"; the page has no
action that removes a cache folder alone.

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
