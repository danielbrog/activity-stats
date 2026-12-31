# Activity Stats backend

The AWS side of Activity Stats: accounts, ride and segment sync, and track files. It's an AWS
CDK project in TypeScript, separate from the Android app: Gradle never builds it and none of it
goes into the APK. The full data model and rules are in
[`docs/database/server.md`](../docs/database/server.md).

## What it creates

| Part | Service | Notes |
|---|---|---|
| Accounts | Cognito user pool | Email and password, on Cognito's hosted sign-in page |
| Admin accounts | A second Cognito user pool | Only for the admin site: no sign-up, TOTP code on every sign-in |
| Rides | DynamoDB `userId` + `activityId` | Index `bySyncedAt` for "changed since my last sync" |
| Segments | DynamoDB `userId` + `sk` | Each rider's own; approving one puts a copy in `VerifiedSegments` and its map tiles in `PublicSegmentTiles` |
| Usage counts | DynamoDB `userId` + `period` | For the limits below; rows delete themselves after two weeks |
| Tracks | Private S3 bucket | One gzipped file per ride, `tracks/{userId}/{activityId}.json.gz` |
| API | API Gateway HTTP API | Every route needs a Cognito token (admin routes an admin one); throttled to 20 requests/s |
| Logic | 8 Lambda functions | Node 22 on ARM |
| Admin site | Private S3 bucket behind CloudFront | Pages from [`admin-site/`](admin-site), for reviewing segments (sign-in and the read-only review queue) |

## API

| Route | What it does |
|---|---|
| `PUT /activities/{id}` | Saves a ride summary if it isn't older than the stored one (`409` with the stored copy otherwise) |
| `GET /activities?since=&cursor=` | Rides saved after `since`, 100 per page, deleted ones included |
| `PUT /activities/{id}/track` | Checks the gzipped track file (≤ 1 MB, unzips within 8 MB, sane values) and stores a clean copy |
| `GET /activities/{id}/track` | The track file itself; `404` if not uploaded yet |
| `PUT /segments/{id}` | Saves a segment, newer copy wins; its line and sport never change (`400` if they would) |
| `GET /segments?since=&cursor=` | Segments saved after `since`, 100 per page |
| `POST /segments/{id}/submit` | Puts a segment in the review queue (`404` if missing or deleted, `409` if public; a repeat is a harmless `200`) |
| `POST /segments/{id}/withdraw` | Takes a waiting segment out of the queue (`409` if it isn't waiting; a repeat is a harmless `200`) |
| `GET /admin/reviews?cursor=` | Admins only: segments waiting for review across riders, oldest first, 25 per page |
| `POST /admin/reviews/{userId}/{id}/approve` | Admins only: makes a waiting segment public (`409`/`410` if the rider changed it, `422` if its line can't be filed; a repeat is a harmless `200`) |
| `POST /admin/reviews/{userId}/{id}/reject` | Admins only: rejects a waiting segment with a note the rider sees (a repeat with the same note is a harmless `200`) |

**Admin routes** are also reached at `<AdminSiteUrl>/admin/...`: the admin site's CloudFront
passes them to the API, so its page calls them on its own address, with no CORS. They never
answer `403` and use `404` only for "no such route", because that CloudFront replaces both with
its own error page. Outcomes use `401`, `400`, `409`, `410` and `422`.

**Two clocks.** `updatedAt` comes from the phone and decides which copy is newer. `syncedAt` is
stamped by the server on every save, and is what "changed since" compares, so a phone with a
wrong clock can't make another device miss a change. A phone's edit time is never stored
later than `syncedAt`, so a clock that is ahead can't make later edits look old.

**Limits per account**, for testing, in [`lambda/usage.ts`](lambda/usage.ts):

| Limit | Counts |
|---|---|
| 10 new rides a week (Monday UTC) | A ride's first track or live summary; retries don't count twice |
| 500 track downloads a day (UTC) | Every download that finds a file |
| 200 edits a day (UTC) | Ride renames and deletes, every segment save, and withdrawing from review |
| 10 segment submissions a day (UTC) | Every submit for review |

Past a limit the reply is `429` with `kind`, `limit` and `resetsAt`, which the app tells apart
from API Gateway's own rate limit, and nothing is stored.

## Security and alerts

- The user id comes only from the verified token (`sub`), never from the URL or body.
- Admin routes (`/admin/...`) have their own authorizer, which accepts only tokens the admin
  pool issued to the `AdminWeb` client. A rider token gets `401` there before any Lambda runs,
  and an admin token gets `401` on the rider routes. In the stack, `adminRoute()` is the only way
  to add an `/admin` path (`route()` refuses one), and a stack test checks every route's
  authorizer. That authorizer is the gate: the admin site's `/admin/*` path is only a
  convenience, and the API's own address keeps working.
- The bucket blocks public access, is encrypted and refuses plain HTTP; the app only reaches it
  through the API.
- Each function's role allows only what it needs (stack tests check this). The exception is
  CDK's own deploy helper for the admin site, which may clear the cache of any CloudFront
  distribution in the account (`cloudfront:CreateInvalidation` and `GetInvalidation` on `*`,
  CDK's choice; a stack test fails on any other `*` grant).
- In prod, the user pools, tables and track bucket are kept if the stack is deleted, and the pool
  and tables have deletion protection, so `cdk destroy` can't lose accounts or rides. The admin
  site's bucket is deleted with the stack in every stage: its files come from git.
- The admin site's bucket is reachable only through its CloudFront distribution (Origin Access
  Control). Every page gets a strict Content-Security-Policy, HSTS, no framing and no referrer.
  Its address is public by design: the pages are protected by signing in, not by a hidden URL.
  Admins sign in to a separate pool, so a rider account can't sign in there at all. Its
  client (`AdminWeb`) uses the code flow only, no password sign-in, and codes only ever return
  to the site's exact HTTPS address (no localhost in any stage). The site's
  Content-Security-Policy lets pages fetch only from the site (the API's admin routes included,
  under `/admin/*`) and the admin sign-in host. That path forwards the browser's headers (except
  `Host`) and query string, but no cookies, and refuses plain HTTP. It caches nothing except the
  "no such route" `404` (10 seconds, the same for everyone), and never keeps any other API error
  to serve to another call.
  The page signs in with PKCE and keeps only the ID and access tokens, in `sessionStorage`
  (gone when the tab closes); the refresh token is thrown away, so after an hour the page asks
  you to sign in again (the hosted page may still remember you; Sign out makes it forget). Sign
  out ends the hosted page's session but doesn't cancel tokens already issued, which stay valid
  for up to an hour.
  Once signed in, the page lists the segments waiting for review (name, sport, distance,
  submitted time in UTC, flags; never the rider's id) from `/admin/reviews`, with the access
  token as `Bearer`. It checks the token's expiry before every call, reads at most 20 pages of
  25, gives each call 15 seconds, refuses redirects, and shows only fixed messages, never text
  from a reply. Names arrive cleaned by the server, exactly as approve would publish them, and
  the page cleans them again with the same rules before showing them (long names cut); they
  only ever go in as text, and a very tall cell is clipped (hover shows the whole name).
  Under each name are Approve and Reject. Approve asks to confirm (`Publish "<name>" (<length>)?`,
  Cancel first, Confirm enabled after 400 ms so a double tap can't publish) and sends the row's
  values as the server listed them. Reject opens a note box (up to 500 characters, sent
  trimmed; the server cleans it). When a line can't be published (`422`), the note box opens
  with the reason as the rider will read it, to edit or send. Every outcome is a fixed message;
  a decided row stays, dimmed, until Refresh. Refresh and Sign out wait while a decision is
  pending.
  When a reply is lost the page says the decision may have gone through; repeating it is safe.
  A note being typed is lost if the session ends first (an hour after sign-in).
  On the default `*.cloudfront.net` address CloudFront can't refuse TLS older than 1.2 (that
  needs a custom domain); browsers use TLS 1.3 anyway.
- In prod, each function has an error alarm, the API has a 5xx alarm, and a $5 monthly budget
  covers the account. All of them email through the `ActivityStatsAlarms` SNS topic, once its
  confirmation link has been clicked. Staging has none of these (see below).

## Admins

Admins have their own user pool (`AdminUserPoolId` in the outputs), separate from riders:
nobody can sign up, and every sign-in needs a code from an authenticator app (TOTP). To add an
admin in a stage:

```bash
aws cognito-idp admin-create-user \
  --user-pool-id <AdminUserPoolId> \
  --username <email> \
  --user-attributes Name=email,Value=<email> Name=email_verified,Value=true \
  --profile activity-stats-staging
```

Cognito emails a temporary password that works for one day (it may land in spam). Sign in on
the admin site soon after: the sign-in page asks for a new password, then shows a QR code for
the authenticator app.

- Removing an admin: `admin-disable-user` or `admin-delete-user`. Their current access token
  still works until it expires, up to an hour.
- Lost authenticator: delete the account and create it again (it gets a new user id).
- Trying an admin route by hand (the site's page makes this call itself; this is for checking
  without it): sign in on the admin site, open the browser console and copy
  the access token (not the ID token) from `sessionStorage` (`signIn.tokens`). Never paste it into
  a file or a chat; it expires within an hour. Then
  `curl -H "Authorization: Bearer <token>" <ApiUrl>/admin/reviews` gives `200` with
  `{ items, nextCursor }`; no token, or the same token on `<ApiUrl>/segments`, gives `401`.
  Through the site, in the same console:
  `fetch('/admin/reviews', { headers: { Authorization: 'Bearer ' + JSON.parse(sessionStorage.getItem('signIn.tokens')).accessToken } })`
  gives `200`; without the header `401`; `fetch('/admin/x')` the `404` error page.
- Approve and reject by hand (the site's buttons do this; this is for checking without them):
  in the same console, `fetch('/admin/reviews/<userId>/<id>/approve',
  { method: 'POST', headers: { Authorization: 'Bearer ' + <token>, 'content-type': 'application/json' },
  body: JSON.stringify({ submittedAt, updatedAt, name, distanceMeters }) })` with the values from
  the queue reply gives `200`, and again the same `200`; the console then shows one
  `VerifiedSegments` row and its `PublicSegmentTiles` rows. Reject takes `{ submittedAt, note }`;
  the app shows the note after its next sync. A GET on either path gives the `404` error page.
- Before the first deploy to each stage, check its admin sign-in prefix is free (prefixes are
  unique per region across all of AWS):
  `aws cognito-idp describe-user-pool-domain --domain <prefix> --region us-east-2 --profile <profile>`
  should show an empty description. The prefixes are in the Stages table below.

## Commands

From this folder:

```bash
npm install          # once
npm test             # Lambda and stack tests, no AWS account needed
npm run synth        # build the CloudFormation template into cdk.out/
```

`npm run build` type-checks both the backend and the admin site. The admin site is plain
TypeScript in `admin-site/src` (no framework) plus the pages and one stylesheet in
`admin-site/public`. Synth
and deploy bundle it with esbuild on this machine, no Docker, into one `app.js` next to the
pages; a build error stops the deploy. Every element goes through `el()`, which sets only
text, and a test fails if the site's code writes raw HTML or runs text as code. When the
esbuild settings in `lib/admin-site-build.ts` change, bump `BUNDLE_REV` there, or the deploy
skips the upload.

## Stages

The same stack is deployed twice, each copy in its own AWS account inside one AWS Organization,
in **us-east-2** (Ohio, fixed in `bin/app.ts`). [`lib/stage.ts`](lib/stage.ts) holds the
differences:

| | `prod` | `staging` |
|---|---|---|
| Stack | `ActivityStats` | `ActivityStats-Staging` |
| Sign-in page prefix | `activity-stats-login` | `activity-stats-login-staging` |
| Admin sign-in prefix | `activity-stats-admin` | `activity-stats-admin-staging` |
| Returns to the app | `com.danielbrog.activitystats://` | `com.danielbrog.activitystats.staging://` |
| Data | Protected, backed up, kept on delete | Deleted with the stack, bucket emptied first |
| Alarms and budget | Yes, emailed | None |

Staging is for trying backend changes before prod, with the same API, functions and limits.
The app's release builds use prod's outputs and the `staging` build variant uses staging's
(see the main [README](../README.md#building-from-source)).

The Organization's owner account runs none of the backend: it holds billing, the Organization
itself, and an org-wide monthly budget set up by hand. Prod's own budget covers the prod account alone.

## Deploying

1. Sign in: `aws sso login --sso-session <session>`. Each account has its own CLI profile,
   `activity-stats-prod` and `activity-stats-staging`.
2. Once per account: `npx cdk bootstrap aws://<account>/us-east-2 --profile <profile>`.
3. In the git-ignored `cdk.context.json` next to this file, set each stage's account id and where
   prod's alerts go:
   `{ "accounts": { "prod": "<12 digits>", "staging": "<12 digits>" }, "alarmEmail": "you@example.com" }`.
4. Choose the stage with `-c stage=…` and the matching profile:
   ```bash
   npx cdk diff   -c stage=staging --profile activity-stats-staging
   npx cdk deploy -c stage=staging --profile activity-stats-staging
   ```
   Then the same with `prod`, reviewing the security changes it lists.

The deploy stops early if the stage is missing, its account id isn't set, or the profile is
signed in to a different account than that stage's.

The outputs are `ApiUrl`, `UserPoolId`, `AppClientId`, `SignInUrl`, `Region`, `AdminSiteUrl`
and `AdminUserPoolId`; the app needs three of them (see the main
[README](../README.md#building-from-source)). None is a secret. Each deploy that changes the admin
site uploads its pages and clears CloudFront's cache; the first deploy with CloudFront takes a
few minutes.

Cost for personal use is close to nothing: everything bills per request, within the free tiers
(CloudFront's too: 1 TB and 10 million requests a month) and Cognito's Lite plan (both pools;
TOTP has no SMS charge). The admin site has no WAF or rate limit, so prod's $5 budget alert is
the backstop if someone floods its address.
