# Cloud storage (AWS)

What the backend stores, and how phones read and write it. Everything is defined in CDK in
`backend/lib/activity-stats-stack.ts`, in region us-east-2. The phone's own database is in
[phone.md](phone.md); the full segments design, including the routes still to come, is in
[segments.md](segments.md#server-dynamodb).

Source of truth for this page: the stack file above and the Lambdas in `backend/lambda/`
(`summary.ts` and `segment.ts` for the stored fields, `shared.ts` for limits and the track key). Update this page
in the same change as either.

## At a glance

| Store | Holds | Written by | Read by |
|---|---|---|---|
| DynamoDB `Activities` | one item per ride: its summary | `PutActivity` | `ListActivities` |
| S3 `Tracks` bucket | one file per ride: every GPS fix | `PutTrack`, after checking what the phone sends | the phone, through `GetTrack` (counted per day) |
| DynamoDB `Segments` | personal segments and their reviews | `PutSegment` (segments), `ReviewSegment` and `AdminReviews` (reviews) | `ListSegments`; `AdminReviews` (the review queue, admins only) |
| DynamoDB `VerifiedSegments` | verified public segments | `AdminReviews` (approve) | nothing yet |
| DynamoDB `PublicSegmentTiles` | the catalogue, by map tile | `AdminReviews` (approve) | nothing yet (the catalogue route later) |
| DynamoDB `Usage` | per-account counts: new rides a week; downloads, edits and submits a day | `PutTrack`, `PutActivity`, `GetTrack`, `PutSegment`, `ReviewSegment` | the same (a condition on the update) |

All requests go through one HTTP API with a Cognito sign-in check. Each rider Lambda takes the
user from the verified token, never from the request, so a phone can only ever touch its own
account's data. Admin routes (`/admin/...`) have their own check that accepts only the admin
site's tokens from the separate admin pool; a rider token is refused there, and an admin token
on the rider routes. The API is throttled (20 requests a second, bursts of 40) so a bug can't run up
a bill.

## DynamoDB `Activities`

On-demand billing, point-in-time recovery, deletion protection, and kept if the stack is ever
removed.

**Key:** `userId` (partition, string: the Cognito user id) + `activityId` (sort, string: the
ride's UUID from the phone).

| Attribute | Type | Null? | Meaning |
|---|---|---|---|
| `userId` | S | no | owner; from the token, never from the body |
| `activityId` | S | no | the phone's ride id |
| `type` | S | no | `ride` / `run` / `walk` |
| `startedAt` | N | no | epoch ms |
| `endedAt` | N | yes | |
| `distanceMeters` | N | no | |
| `movingTimeMs` | N | no | |
| `elapsedTimeMs` | N | no | |
| `avgSpeedMps` | N | no | |
| `maxSpeedMps` | N | no | |
| `elevationGainMeters` | N | yes | |
| `title` | S | no | 1–200 characters (the app itself caps at 60) |
| `updatedAt` | N | no | the phone's edit time, saved no later than `syncedAt`; decides which copy is newer |
| `deletedAt` | N | yes | soft delete, so deletions reach every device; saved no later than `syncedAt` |
| `syncedAt` | N | no | the server's time, stamped on every save |

Not stored: `syncState` and `trackUploaded` (phone-only bookkeeping) and the box (worked out on
each phone).

**Index `bySyncedAt`:** `userId` + `syncedAt`, all attributes projected. This is how a phone asks
"what changed since I last looked?": `syncedAt` comes from the server's clock, so it doesn't
depend on any phone's clock being right.

### Rules

- **Saving (`PUT /activities/{id}`):** the item is written only if there's no stored copy, or the
  stored copy's `updatedAt` isn't newer. Otherwise nothing changes and the reply is 409 with the
  stored copy, which the phone then takes. Sending the same copy twice is harmless,
  unless its time is ahead of the server's (next point).
- **Times ahead of the server:** an `updatedAt` or `deletedAt` later than the server's clock (the
  phone's was ahead) is stored as `syncedAt`, so it can't beat every later edit. The 200 reply,
  `{ "applied": true, "syncedAt": …, "updatedAt": … }`, says which edit time was stored, and the
  phone takes it. If that reply is lost, the edit is sent again and counts as made then,
  so it can replace another phone's edit made in between.
  `startedAt` and `endedAt` are stored as sent.
- **Copies saved before that rule** can have an `updatedAt` later than their `syncedAt`. Their edit
  time counts as `syncedAt`, both when a save is compared with them and when they are sent to a
  phone.
- **Only known fields are stored:** `parseSummary` checks each field and drops anything else, so
  nothing like another user's id can be slipped in.
- **Listing (`GET /activities?since=…`):** a query on `bySyncedAt` for `syncedAt > since`, in pages
  of 100 with a `nextCursor` while more remain. Deleted rides are included, so deletions spread.
  Phones read back over the last 5 minutes before their saved cursor, in case a save landed just
  as they listed. A phone doesn't move its saved cursor past a ride it has to read again (see
  [README.md](README.md#how-sync-fits-the-two-together)).

## S3 `Tracks` bucket

Private (all public access blocked), encrypted at rest, HTTPS only, kept if the stack is removed.
Unfinished multipart uploads are cleaned up after a day.

**Key:** `tracks/<userId>/<activityId>.json.gz`, one object per ride.

**Format:** gzipped JSON, written by `TrackFile` on the phone. Uploaded with content type
`application/gzip`.

```json
{
  "version": 2,
  "fixes": [
    { "seq": 1, "t": 1793000000000, "lat": 43.65, "lon": -79.38,
      "alt": 112.0, "acc": 4.5, "spd": 7.2, "status": "Kept", "stretch": 0 }
  ]
}
```

| Field | Meaning (matches `track_points`) |
|---|---|
| `version` | format version: 2 now. 1 used the key `segment` for `stretch`; it still reads, without pauses. |
| `seq`, `t`, `lat`, `lon` | order, time (epoch ms), position |
| `alt`, `acc`, `spd` | altitude, accuracy, speed; left out when unknown |
| `status` | the noise filter's decision; every fix is kept, dropped ones included |
| `stretch` | the part between pauses; a new one starts on Resume, and on Continue after a cut-off |

Names are short because a long ride has tens of thousands of fixes. `lat` and `lon` are fixed:
old app versions read these files, so they are never renamed, though the phone's own names are
`latitude` and `longitude`. GPX stays an export format only: it carries just the kept points,
without accuracy or status.

**Uploads and downloads:** the phone sends the track to `PUT /activities/{id}/track` as the
request body. The Lambda checks it before anything is stored: at most 1 MB gzipped (about
7 hours of recording), it must unzip within 8 MB (so a "zip bomb" is refused), and it must
be this format with every fix sane (position in range, a time no more than a day ahead, a
known status, at most 40,000 fixes). It then stores a fresh copy built from those fields
alone, so nothing else can reach the bucket. Downloads use `GET /activities/{id}/track`,
which returns the file itself through the API (not a link to S3), so each download can be
counted towards the daily download limit (see `Usage`). A ride's track is uploaded once,
before its summary, since a
finished ride's points never change; a phone that downloads a ride without its track yet carries
on with the others and tries that one again later. Once the track has been missing for an hour,
the phone moves past the ride.

## DynamoDB `Segments`

On-demand, point-in-time recovery, deletion protection, kept if the stack is removed.

**Key:** `userId` (partition) + `sk` (sort). Each segment has a **segment item**,
`sk = SEG#<id>`, written only by `PutSegment`; once submitted, its **review item**,
`sk = SEG#<id>#REVIEW`, is written only by the review routes (`ReviewSegment`, and `AdminReviews` for approve and
reject). The two are split by who may write them, so syncing a
rename can never overwrite a review decision.

Segment item:

| Attribute | Type | Rules (`segment.ts`) |
|---|---|---|
| `userId`, `sk` | S | from the token and the path; never the body |
| `name` | S | 1–60 characters, trimmed |
| `path` | S | encoded polyline (characters `?`–`~` only), at most 50,000 characters |
| `distanceMeters` | N | 100 m – 100 km |
| `sport` | S | an activity type, the same list as rides: `ride` / `run` / `walk` |
| `createdAt`, `updatedAt` | N | phone time, saved no later than `syncedAt`; `updatedAt` decides which copy is newer |
| `deletedAt` | N | null unless deleted; saved no later than `syncedAt` |
| `syncedAt` | N | server time, stamped on every save |

Indexes:

| Index | Key | Used by |
|---|---|---|
| `bySyncedAt` | `userId` + `syncedAt` | `ListSegments`: "what changed since" (both item types) |
| `reviewQueue` | `queue` + `submittedAt` | the admin queue (read by `AdminReviews`, see below); sparse: only reviews waiting carry `queue` |

### Rules

- **Saving (`PUT /segments/{id}`):** written only if there's no stored copy, or the stored one's
  `updatedAt` isn't newer **and** its `path` and `sport` are the same: a segment's line and sport
  never change. A newer stored copy comes back with a 409; a change of line or sport is refused
  with a 400. Both carry the stored copy (labelled, as below, and read up to date), so the phone
  can take it. A newer copy with no `deletedAt` brings a deleted segment back: that's how Undo
  syncs, as for rides. Every save, creating one included, first counts towards the daily edit
  limit (see `Usage`): past it, `429` and nothing is stored.
- **Times ahead of the server** are stored as `syncedAt`, `createdAt` included. An older copy's
  `updatedAt` is read the same way, as for rides. The 200 reply is the same too. The admin routes use the stored
  `updatedAt` as it is.
- **Only the rider's fields are stored:** `parseSegment` drops everything else, including any
  `status`, `verifiedSegmentId` or `queue`, so a phone can never set its own review state.
- **Listing (`GET /segments?since=…`):** a query on `bySyncedAt` for `syncedAt > since`, in pages
  of 100 with `nextCursor`, deleted ones included. Each item is labelled:
  `{ "kind": "segment", "id": …, …fields }` or `{ "kind": "review", "segmentId": …, …fields }`.
  Only listed fields are sent (an allow-list in `segment.ts`), so `userId`, `sk`, `queue` and
  admin-only fields like `decidedBy` never are; an item with any other key shape is skipped.

Review item (fields in [segments.md](segments.md#server-dynamodb)): `status`, `submittedAt`,
`queue` while waiting, `syncedAt`, and the admin's decision fields once there is one.

- **Submitting (`POST /segments/{id}/submit`, no body):** one transaction that checks the
  segment item exists and isn't deleted (`404` otherwise) and sets the review to `SUBMITTED`
  with `submittedAt`, `queue = "SUBMITTED"` and `syncedAt`, clearing the last decision
  (`decidedAt`, `decidedBy`, `reviewNote`, `verifiedSegmentId`, `possibleDuplicateOf`). Only
  from no review, `PRIVATE`, `REJECTED` or `UNPUBLISHED`; otherwise `409` with the stored review
  as `current`. Counts towards the daily submit limit first (see `Usage`).
- **Withdrawing (`POST /segments/{id}/withdraw`, no body):** only from `SUBMITTED`, to
  `PRIVATE`, removing `queue`; otherwise `409` with `current` (null when there's no review).
  Counts towards the daily edit limit.
- If a submit races another write (a double tap, or a rename syncing at that moment), DynamoDB
  cancels it and the reply is `503`: try again. The submit still counted.
- Both reply `200` with the review as the listing labels it (`kind: "review"`), so the phone
  can show it before its next sync.
- **Safe to retry:** if the review is already in the state asked for (`SUBMITTED` for submit,
  `PRIVATE` for withdraw), for example after a lost reply, the reply is `200` with the stored
  review and nothing is written. The retry still counts towards the limit.
- A segment deleted while it waits stays in the queue; approve refuses it, reject still works.

### The admin review queue

The admin site calls these routes on its own address (its CloudFront passes `/admin/*` to the
API), so there is no CORS; the API's own address works too.

`GET /admin/reviews?cursor=<cursor>` (`AdminReviews`, admin tokens only) lists the reviews
waiting for a decision across all riders, oldest submission first, 25 a page. It queries the
`reviewQueue` index, drops entries that are visibly no longer waiting (the index lags the table
a little), then reads each segment item fresh (a consistent read), so `updatedAt` is current.

- Each item: `userId, segmentId, name, distanceMeters, sport, createdAt, updatedAt, deletedAt,
  submittedAt`, and `possibleDuplicateOf` when set. `name` is cleaned as it would be published
  (see [segments.md](segments.md#names)), and `''` when nothing is left; the rider's stored
  name is unchanged. Nothing else: no table keys, `queue`,
  `status`, `syncedAt` or `decidedBy`, and no `path` (a review checks the name and possible
  duplicates, and a path can be 50 KB).
- `userId` (the rider's `sub`) is there so an approve or reject can name the segment. It
  appears only in admin replies, never in rider replies or tile rows.
- A segment deleted while waiting is listed with `deletedAt` set; a review whose segment item is
  gone is skipped.
- A page can be short, or even empty, while `nextCursor` is non-null: follow it until null. The
  cursor is checked field by field (`400` otherwise) and isn't tied to the caller.
- Replies carry `cache-control: no-store`.
- The admin site follows `nextCursor` up to 20 pages (500 reviews), then says more are waiting.
  It shows name, sport, distance, submitted time (UTC) and flags, never `userId`.

`POST /admin/reviews/{userId}/{id}/approve` and `/reject` (`AdminReviews`) decide one review.
`{userId}` is the rider whose review it is, never the caller; `decidedBy` comes from the admin's
token. The rules, in order, are in [segments.md](segments.md#routes); here is the wire format.

- Approve body: `{ submittedAt, updatedAt, name, distanceMeters }` exactly as the queue showed
  them (the admin site sends the values it was given, never its display text). `name` and
  `distanceMeters` are there because a rider's save with the same `updatedAt` is still
  accepted, so the time alone can't prove the segment is unchanged. `name` is the cleaned name,
  which is what the verified row and tile rows get.
  Times must be whole numbers above 0, `name` 1-60 characters, `distanceMeters` above 0;
  otherwise `400`.
- Reject body: `{ submittedAt, note }`. The note is cleaned first: tabs and line breaks become
  spaces, other control and format characters (zero-width and direction marks, emoji joiners)
  are dropped, then it is trimmed; it must then be 1-500 characters (`400` otherwise). The
  cleaned note is what is stored, shown to the rider in the app, and compared on a retry.
- `200`: approve `{ status, submittedAt, decidedAt, verifiedSegmentId }`, reject `{ status,
  submittedAt, decidedAt, reviewNote }`. A retry finding the work done (or a second admin's
  approve that lost the race) gets the same body, built from the stored review.
- `409 { error, reason, current }`, `410 { error, reason }`. For a review refusal
  (`submission_changed`, `review_not_waiting`), `current.reviewStatus` is the page's only
  signal: `SUBMITTED` (a newer submission is waiting), `PUBLIC`, `REJECTED`, `PRIVATE` or
  `UNPUBLISHED`. `current` never holds `path`.
- `422 { error, reason }` when approve can't file the line (reasons in
  [segments.md](segments.md#routes)). `error` is written for the rider: the site offers it as the
  reject note. Nothing is written.
- `503` when DynamoDB cancelled the write for a moment: try again.
- Approve writes in one transaction: the review becomes `PUBLIC` (out of the queue,
  `syncedAt` bumped so the rider's phone sees it), the segment is checked unchanged, and the
  `VerifiedSegments` row and one `PublicSegmentTiles` row per tile are put. Reject is one
  conditional update of the review item and never reads the segment.
- No per-account limit: only admins reach these, and the API throttle still applies.

**Admin status codes.** The admin site's CloudFront replaces every `403` and `404` with its own
error page, so admin routes use `401`, `400`, `409`, `410` and `422` for outcomes, `404` only for
"no such route", and never `403`.

## DynamoDB `VerifiedSegments` and `PublicSegmentTiles`

Same backups and protection as `Segments`. `VerifiedSegments` is keyed by `segmentId`;
`PublicSegmentTiles` by `tile` + `segmentId`. Their fields are in
[segments.md](segments.md#server-dynamodb). **Only `AdminReviews` can write them, and only put**
(on approve); nothing reads them yet. `sourceUserId` is only on the `VerifiedSegments` row,
never on a tile row or in a reply.

## DynamoDB `Usage`

On-demand. Only counts, so it isn't backed up or kept if the stack is removed.

| Key | Type | Meaning |
|---|---|---|
| `userId` (partition) | S | the account (`sub`) |
| `period` (sort) | S | the week, `RIDES#2026-W48` (an ISO week, Monday to Sunday UTC), or the day, `DOWNLOADS#2026-11-26`, `EDITS#2026-11-26` or `SUBMITS#2026-11-26` (UTC) |

| Attribute | Type | Meaning |
|---|---|---|
| `rides` | SS | on a week's row: the ids of the new rides counted that week |
| `downloads` | N | on a `DOWNLOADS` row: the track downloads that day |
| `edits` | N | on an `EDITS` row: the edits saved that day |
| `submits` | N | on a `SUBMITS` row: the segments submitted for review that day |
| `expiresAt` | N | two weeks after the week or day ends, **in seconds**: DynamoDB deletes the row itself then |

**The weekly ride limit:** a new ride is counted the first time its track (`PutTrack`) or its
summary (`PutActivity`, only when no copy is stored yet) arrives. Counting is one conditional
update: add the ride's id to the week's set if the set holds fewer than `MAX_RIDES_PER_WEEK`
(10 for now, in `lambda/usage.ts`) ids or already holds this one. So a retry never counts
twice, two uploads at once can't both take the last place, and renames and deletes of stored
rides never count here (they are edits). A restore of a ride stored as deleted counts again.
Past the limit the reply is `429` with
`{"error":"Weekly ride limit reached","kind":"rides","limit":10,"resetsAt":<next Monday 00:00 UTC, ms>}`,
and nothing is stored. Every limit reply carries `limit`, which tells it apart from API
Gateway's own rate-limit `429`, and `kind` (`rides`, `downloads`, `edits` or `submits`), which tells the
limits apart: a ride summary can reach either the ride or the edit limit.
A ride deleted before it synced is an edit, not a ride. Known limits, to settle before raising the limit:
a backlog claimed at sign-in goes up 10 a week, oldest first; and a ride whose track and
summary first arrive in different weeks counts in both.

**The daily download limit:** each track download (`GetTrack`) adds one to the day's
`downloads`, in one conditional update that only succeeds while it is under
`MAX_DOWNLOADS_PER_DAY` (500 for now). A file not uploaded yet (`404`) isn't counted; the same
track downloaded twice counts twice. The count comes before the file is read, so a download
past the limit costs no file read. Past the limit the reply is `429` with
`{"error":"Daily download limit reached","kind":"downloads","limit":500,"resetsAt":<next 00:00 UTC, ms>}`. The
phone stops downloading until then and books a sync for just after it; the rides it hasn't
fetched stay in the listing, so the next run picks them up.

**The daily edit limit:** `MAX_EDITS_PER_DAY` (200 for now) edits per account per UTC day, in
the day's `edits`, counted the same way as downloads. An edit is any ride summary that doesn't
make a new live ride (a rename or delete of a stored ride, or a ride deleted before it synced),
and every segment save, creating one included. It is counted before the save, so a retry or a
save that loses to a newer copy (`409`) counts too; input refused as invalid (`400`) doesn't.
Past the limit the reply is `429` with `"kind":"edits"` and nothing is stored. The phone keeps
the edit waiting and books a sync for just after the reset. Withdrawing a segment from review
counts as an edit too.

**The daily submit limit:** `MAX_SUBMITS_PER_DAY` (10 for now) segment submissions per account
per UTC day, in the day's `submits`, counted the same way, before the submit. Each one costs an
admin's time, hence a separate, lower limit. Past it the reply is `429` with `"kind":"submits"`.

## Who may touch what

| Lambda | Route | `Activities` | `Tracks` | `Segments` | `Usage` |
|---|---|---|---|---|---|
| `PutActivity` | `PUT /activities/{id}` | read, write | — | — | update only |
| `ListActivities` | `GET /activities` | read | — | — | — |
| `PutTrack` | `PUT /activities/{id}/track` | — | put, under `tracks/*` | — | update only |
| `GetTrack` | `GET /activities/{id}/track` | — | read, under `tracks/*` | — | update only |
| `PutSegment` | `PUT /segments/{id}` | — | — | put and get an item only | update only |
| `ListSegments` | `GET /segments` | — | — | query the `bySyncedAt` index only | — |
| `ReviewSegment` | `POST /segments/{id}/submit`, `/withdraw` | — | — | update an item and condition-check one only | update only |
| `AdminReviews` | `GET /admin/reviews`, `POST .../approve`, `.../reject` (admins) | — | — | query the `reviewQueue` index, get, update and condition-check an item; put only on `VerifiedSegments` and `PublicSegmentTiles` | — |

Each Lambda gets only these permissions in CDK, and the rider ones check the user from the token
themselves. The segment functions are narrower than the ride ones (no delete or scan, only
`ReviewSegment` and `AdminReviews` may update, and only the admin-only `AdminReviews` may read the cross-rider
`reviewQueue` index), since `Segments` also holds server-owned review items. Only `AdminReviews`
has any permission on `VerifiedSegments` or `PublicSegmentTiles` (put only); stack tests check
all of this.

## Not stored in the cloud

- `best_efforts` and `segment_efforts`: derived, rebuilt on each phone from the points.
- Settings (units, speed or pace, auto-pause): stay on the phone.
