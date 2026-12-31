# Segments database

How segments are stored on the phone and on the server: personal segments that sync to the
cloud, and verified public segments that only an admin can publish or change. This is the
**planned** design; slices build it piece by piece without further schema changes. What exists
today is in [phone.md](phone.md) and [server.md](server.md).

## The idea

- A rider's **personal segments** belong to them. They sync to the cloud and can be renamed or
  deleted at any time.
- A rider can **submit** a personal segment to go public. An admin reviews it.
- On approval the server makes a **verified copy** with a new id, in its own table. From then on
  the two are independent: the rider's edits never touch the verified one, and only admins can
  change it (its name only; its line never changes).
- Phones download verified segments **by map tile** near their rides and match them with the
  same on-phone matcher as personal segments.

## Phone (Room, version 9)

### `segments`: your own segments only

| Column | Type | Null? | Default | Meaning |
|---|---|---|---|---|
| `id` | TEXT PK | no | | UUID made on the phone |
| `userId` | TEXT | yes | | owner, or null if made while signed out |
| `name` | TEXT | no | | editable |
| `path` | TEXT | no | | encoded line (Google polyline) |
| `distanceMeters` | REAL | no | | as ridden on the creating ride |
| `sport` | TEXT | no | `'ride'` | an activity type, from the ride it was made from: `ride` for now, `run` / `walk` when they're added; fixed once created |
| `status` | TEXT | no | `'PRIVATE'` | `PRIVATE` / `SUBMITTED` / `PUBLIC` / `REJECTED` / `UNPUBLISHED` |
| `submittedAt` | INTEGER | yes | | |
| `decidedAt` | INTEGER | yes | | when approved, rejected or unpublished |
| `reviewNote` | TEXT | yes | | the reason when rejected or unpublished |
| `verifiedSegmentId` | TEXT | yes | | the verified copy it became |
| `createdAt`, `updatedAt` | INTEGER | no | | |
| `deletedAt` | INTEGER | yes | | soft delete |
| `syncState` | TEXT | no | `'LOCAL_ONLY'` | as for rides |

`status`, `submittedAt`, `decidedAt`, `reviewNote` and `verifiedSegmentId` are a read-only copy
of what the server decided; on the phone they change only when the sync brings down the
server's decision, or when Submit and Withdraw save the server's reply.

### `verified_segments`: downloaded public segments

| Column | Type | Null? | Meaning |
|---|---|---|---|
| `id` | TEXT PK | no | the server's verified id |
| `name` | TEXT | no | |
| `path` | TEXT | no | never changes for this id |
| `distanceMeters` | REAL | no | |
| `sport` | TEXT | no | |
| `minLatitude`, `maxLatitude`, `minLongitude`, `maxLongitude` | REAL | no | its box |
| `version` | INTEGER | no | goes up on each name change |
| `verifiedAt` | INTEGER | no | |
| `updatedAt` | INTEGER | no | |
| `cachedAt` | INTEGER | no | when last downloaded |

Its DAO has no edit queries: it only saves what the server sent and removes what the server no
longer lists (clearing out old rows comes with the catalogue). It is never uploaded.

### `segment_efforts`: unchanged

Key `segmentId` + `activityId` + `occurrence`. `segmentId` points at either table (ids are UUIDs,
so they never clash). Efforts are worked out on the phone and never synced.

### `catalog_tiles`

| Column | Type | Null? | Meaning |
|---|---|---|---|
| `tile` | TEXT PK | no | length-4 geohash (about 39 × 20 km) |
| `fetchedAt` | INTEGER | no | when its verified segments were last downloaded |

- A tile is downloaded again when it is more than a day old and a ride or the map needs it.
- After a download, verified rows filed under that tile but not in the reply are removed (each
  row keeps the `tiles` list the server sent with it, so no link table is needed).
- Tiles not fetched for 30 days are dropped, with verified rows not refreshed for 30 days.

### Rules

- Matching a ride uses segments of the ride's `sport` from both tables, not deleted.
- A personal segment whose `verifiedSegmentId` is present in `verified_segments` is hidden from
  lists and matching: the verified one replaces it on the creator's phone.
- Lists show both tables together, with a Verified badge on verified ones. Only your own
  segments have the rename, delete and submit menu.

## Server (DynamoDB)

All tables: on-demand, point-in-time recovery, deletion protection, retained if the stack is
removed (as `Activities`).

### `Segments`: personal segments and their reviews

Key: `userId` (partition) + `sk` (sort). Two item types per segment, split by who may write them.

**Segment item**, `sk = SEG#<id>`, written only by the rider's upload route:

| Attribute | Type | Rules |
|---|---|---|
| name | S | 1–60 characters, trimmed |
| path | S | at most 50 KB |
| distanceMeters | N | 100 m – 100 km |
| sport | S | an activity type: the same list as rides (`ACTIVITY_TYPES` in `backend/lambda/shared.ts`); fixed once created |
| createdAt, updatedAt | N | phone time, saved no later than `syncedAt`; `updatedAt` decides which copy is newer |
| deletedAt | N? | soft delete |
| syncedAt | N | server time, stamped on every write |

**Review item**, `sk = SEG#<id>#REVIEW`, exists once submitted; written only by the submit,
withdraw and admin routes:

| Attribute | Type | Notes |
|---|---|---|
| status | S | `SUBMITTED` / `PUBLIC` / `REJECTED` / `PRIVATE` / `UNPUBLISHED` |
| submittedAt | N | |
| decidedAt, decidedBy | N?, S? | |
| reviewNote | S? | |
| verifiedSegmentId | S? | set on approval |
| possibleDuplicateOf | S? | a verified id it looks like, from the submit check |
| queue | S? | `"SUBMITTED"` only while waiting |
| syncedAt | N | |

Indexes:

| Index | Key | Used by |
|---|---|---|
| `bySyncedAt` | `userId` + `syncedAt` | the phone's download cursor; returns both item types |
| `reviewQueue` | `queue` + `submittedAt` | the admin queue, oldest first (sparse) |

### `VerifiedSegments`

Key: `segmentId`, a new UUID made on approval.

| Attribute | Notes |
|---|---|
| name | the only field admins can change |
| path, distanceMeters, sport | frozen at approval |
| tiles | the tiles it is filed under ([Tiles](#tiles)) |
| version | goes up on each name change |
| verifiedAt, verifiedBy, updatedAt | |
| unpublishedAt | set when taken down; the row is kept |
| replacedBy | set when a corrected line is published as a new verified segment |
| sourceUserId, sourceSegmentId | never sent to phones |

### `PublicSegmentTiles`: the search index

Key: `tile` (length-4 geohash) + `segmentId`. Each row carries name, path, distanceMeters, sport,
tiles, version and updatedAt. Written only from `VerifiedSegments` (approve, rename,
replace, unpublish); one row per tile the segment is filed under, worked out as in
[Tiles](#tiles). No user ids.

## Status changes

| From | To | Who | Route |
|---|---|---|---|
| none / `PRIVATE` / `REJECTED` / `UNPUBLISHED` | `SUBMITTED` | rider | submit |
| `SUBMITTED` | `PRIVATE` | rider | withdraw |
| `SUBMITTED` | `PUBLIC` | admin | approve |
| `SUBMITTED` | `REJECTED` | admin | reject |
| `PUBLIC` | `UNPUBLISHED` | admin | unpublish |

Resubmitting after `UNPUBLISHED` makes a new verified segment if approved.

## Routes

**Built so far:** `PUT /segments/{id}`, `GET /segments`, and submit and withdraw (without the
duplicate check yet; see [server.md](server.md)). The phone syncs personal segments and their
review results, and Settings → Public segments submits and withdraws (saving the reply's review
at once, then asking for a sync). `GET /admin/reviews` lists the queue for admins, and approve
and reject decide a review, from the admin site's queue page. The rest come with the admin and
catalogue slices.

| Route | Who | Work |
|---|---|---|
| `PUT /segments/{id}` | rider | Put `SEG#id` if new or not older than stored; else 409 with the stored copy. Times ahead of the server are stored as its own. Each save counts towards the daily edit limit (429 past it) |
| `GET /segments?since=T` | rider | Query `bySyncedAt`, `syncedAt > T` (the phone asks from 5 minutes before its cursor) |
| `POST /segments/{id}/submit` | rider | Transaction: check `SEG#id` exists and isn't deleted; review → `SUBMITTED` with `queue`; run the duplicate check (later) |
| `POST /segments/{id}/withdraw` | rider | Review `SUBMITTED` → `PRIVATE`, remove `queue` |
| `GET /admin/reviews` | admin | Query `reviewQueue`, then fetch the `SEG#` items (consistent reads), 25 a page |
| `POST /admin/reviews/{userId}/{id}/approve` | admin | Body `{ submittedAt, updatedAt, name, distanceMeters }` as the queue showed them (`name` cleaned, see Names). Transaction: review → `PUBLIC` with `verifiedSegmentId`, remove `queue`; only if still `SUBMITTED` with the same `submittedAt`, and the segment not deleted with the same `updatedAt`, `name` (as read; its cleaned form must equal the body's) and `distanceMeters`; Put `VerifiedSegments` (new id, version 1, cleaned name); Put tile rows |
| `POST /admin/reviews/{userId}/{id}/reject` | admin | Body `{ submittedAt, note }`. Review → `REJECTED` with `reviewNote`, remove `queue`; only if still `SUBMITTED` with the same `submittedAt` |
| `PATCH /admin/verified/{id}` | admin | Name only: bump `version`, rewrite tile rows |
| `POST /admin/verified/{id}/replace` | admin | Publish a corrected line as a new verified segment; set `replacedBy`; unpublish the old |
| `POST /admin/verified/{id}/unpublish` | admin | Set `unpublishedAt`, delete tile rows, source review → `UNPUBLISHED` with a note |
| `GET /verified?tiles=a,b,c` | rider | Query `PublicSegmentTiles` per tile, at most 9 tiles |

**Approve and reject replies.** Both decide with `backend/lambda/review.ts` from the items as
read, in this order, so a stale page never decides something the admin didn't see:

- Approve: review missing → 410 `review_missing`; `submittedAt` differs → 409
  `submission_changed`; review already `PUBLIC` → 200 (a retry); not `SUBMITTED` → 409
  `review_not_waiting`; segment missing → 410 `segment_missing`; deleted → 409
  `segment_deleted`; `updatedAt` or `distanceMeters` differs, the stored name cleaned
  differs from the body's `name` or is empty (or it has no `sport`) → 409 `segment_changed`
  (a rider's save with the same `updatedAt` is accepted, so the time alone isn't enough);
  otherwise approve.
- Reject: review missing → 410; `submittedAt` differs → 409; `SUBMITTED` → reject (the
  segment isn't read); already `REJECTED` with the same note → 200 (a retry); otherwise 409
  `review_not_waiting`. Reject doesn't check `updatedAt`. The note is compared as the route
  cleaned and stored it.

Approve reads first and writes in a transaction conditioned on what was read; reject only
writes, conditioned on the review. When a condition fails, the route decides again with the
same rules from the item DynamoDB returns with the failure (none returned: the item is gone).

A refusal's body is `{ error, reason }`, `error` being a fixed message for each reason. A 409
also carries `current`: the queue item's fields only, never `path`, `syncedAt`, the note,
`decidedBy` or `queue`. For a review refusal it is `{ reviewStatus, submittedAt }`; for
`segment_deleted` and `segment_changed` it is the segment's `name`, `distanceMeters`, `sport`,
`createdAt`, `updatedAt` and `deletedAt`. A 410 echoes nothing. A line approve can't file
replies 422 `{ error, reason }`, the reason being `path_too_long`, `path_malformed`,
`path_truncated`, `path_out_of_range`, `path_too_short` (see [the line](#tiles)),
`path_crosses_antimeridian` or `too_many_tiles` (`backend/lambda/filing.ts`). Its `error` is
written for the rider; the admin site offers it as the reject note.

Duplicate check on submit: for each verified segment in the submission's tiles, test that the
starts are within 25 m, the ends within 25 m, and at least 90% of the submission's points lie
within 25 m of its line. The first match is stored as `possibleDuplicateOf`; it is a hint for
the admin, not a block.

Admin routes use their own API authorizer, which accepts only tokens from the admin
pool's `AdminWeb` client: a rider token fails its issuer check, so the gateway refuses it with
401 before any Lambda runs. Admin accounts live in that separate pool, so an admin's user id is
never a rider's and can't select a rider's rows by accident. Admin routes never answer 403 and
use 404 only for "no such route" (the admin site's CloudFront replaces both with its error page;
see [server.md](server.md#the-admin-review-queue)).

## Permissions (CDK)

| Lambda | `Segments` | `VerifiedSegments` | `PublicSegmentTiles` |
|---|---|---|---|
| put segment | put and get an item | — | — |
| list segments | query `bySyncedAt` only | — | — |
| submit, withdraw | update an item and condition-check one | — | — |
| list verified (tiles) | — | — | read |
| admin list, approve, reject (`AdminReviews`, built) | query `reviewQueue`, get, update and condition-check an item | put only | put only |
| the verified routes (later; also `AdminReviews`) | read and write | read and write | read and write |

No rider-facing Lambda can write a verified segment: AWS refuses the write.

## Shared rules

- Ids are UUIDs everywhere; a verified segment never reuses a personal segment's id.
- Geohash: Kotlin on the phone, TypeScript on the server (`backend/lambda/geohash.ts`), both
  checked against the `points` in `testdata/geo.json`; its lines test the server's filing
  rule only.
- Admin: any account in the separate admin user pool (no sign-up, TOTP required).

### Names

A rider's stored name is kept as typed (only trimmed, 1-60 characters). Where it leaves for the
admin queue or the public catalogue it is cleaned first, by `cleanName` in
`backend/lambda/segment.ts`:

1. Tabs, line breaks and the line and paragraph separators become one space.
2. Control and format characters (direction overrides and isolates, zero-width characters,
   the zero-width non-joiner) and lone surrogates are dropped, except the zero-width joiner,
   which emoji such as 🚴‍♂️ are built with.
3. A run of more than three combining marks (joiners counted in the run) is cut to three.
4. Trimmed.

So the queue (`GET /admin/reviews`, and a 409's `current`) shows the cleaned name, approve sends
that name back, and the verified row and its tile rows carry it: what the admin saw is what is
published. A name with nothing left is sent as `''`; the admin site lists it as "(unreadable
name)" and offers only Reject (approve refuses an empty name with 400). The admin site's
`cleanText` uses the same rules for display, and `testdata/names.json` holds the cases both must
pass. The site offers Approve only when its own cleaning leaves the server's name unchanged.

## Tiles

The phone and the server must agree exactly on which tile a point is in, or a segment silently
goes missing from the catalogue. That cell rule is the only part the phone copies.

**Cell.** A tile is a 4-character geohash: 10 bits of longitude and 10 of latitude, so
0.3515625° wide and 0.17578125° tall. For each axis, halve the range (−180…180 for longitude,
−90…90 for latitude) 10 times; a value at or above the middle (`>=`) takes the upper half and
bit 1, otherwise the lower half and bit 0. So a cell holds its lower edge but not its upper
one, and 90 and 180 fall in the last cell. The middles are exact in floating point. The name
interleaves the bits, longitude first, most significant first, 5 bits a character from
`0123456789bcdefghjkmnpqrstuvwxyz` (standard geohash).

Don't use a geohash library: common ones (ngeohash, for one) test `>` and put a point on a
cell's lower edge in the cell below. In Kotlin compare plain `Double`s: a boxed `Double?` or a
`Comparable` compares by total order, where −0.0 < 0.0; here −0.0 counts as 0.

**A ride's tiles** (the phone, to ask for the catalogue): the tile of each kept fix, each tile
once, asked for at most 9 a request. That is all the phone works out; it uses only the cell
rule above.

**A segment's tiles** (only the server works them out): for each point of the segment's
decoded line, the tiles of the four corners of a small square round it, each tile once, sorted
(`tilesOfPoints`). The square reaches 0.0005° of latitude and
0.0005° ÷ cos(|latitude| + 0.0005°) of longitude each way, the cosine at least 0.01, clamped to
±90 / ±180: over 55 m everywhere.
It is far smaller than a tile, so its corners' tiles are every tile it touches. A ride only
matches a segment by passing within 25 m of its points, so the tile of such a fix is always
among these, even when the fix is across a tile edge from the segment. Tiles a straight stretch
only crosses between two points aren't included; a matching ride passes near the points
anyway. Capped at 20 tiles: approve replies 422 `too_many_tiles` above that.

The tile list is stored on the segment's `VerifiedSegments` row and sent with each tile row, so
the phone never works it out: after downloading a tile it removes rows whose `tiles` include
that tile but that weren't in the reply. The later duplicate check on submit can use the same
`tilesOfPoints` on the submission's line.

**Not supported:** lines across ±180° longitude. The phone's line maths doesn't wrap, so approve
refuses a segment with a step of more than 180° of longitude between two points (422
`path_crosses_antimeridian`).

**The line.** `backend/lambda/polyline.ts` reads a segment's `path` as the phone writes it, but
stricter: at most 50,000 characters, at least 2 points, every point within ±90 / ±180, and no
number longer than 6 characters. A line that fails gives a fixed reason (`path_too_long`,
`path_malformed`, `path_truncated`, `path_out_of_range`, `path_too_short`), never an error.

## Left out on purpose

Review history, S3 tile files and leaderboard tables. Each would be a new table or file later,
with nothing above changing.
