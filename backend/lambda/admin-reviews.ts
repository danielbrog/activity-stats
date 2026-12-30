import { randomUUID } from 'node:crypto';
import { ConditionalCheckFailedException, DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { FILING_MESSAGES, fileSegment, PublicFields, tileRowOf, verifiedRowOf } from './filing';
import { decideApprove, decideReject, Decision, Item, Refusal, SeenForApprove } from './review';
import { cleanName, MAX_NAME_LENGTH, reviewKey, reviewSegmentIdOf, segmentKey } from './segment';
import {
  ApiEvent,
  ApiResult,
  decodeCursor,
  encodeCursor,
  isTransientError,
  pathIdOf,
  pathUserIdOf,
  requireEnv,
  TRANSIENT_CANCELLATIONS,
  userIdOf,
} from './shared';

/**
 * The admin routes (see docs/database/server.md, "The admin review queue"). Only the admin
 * authorizer lets a request reach this function: its tokens come from the admin pool's AdminWeb
 * client, never a rider's.
 *
 * Status codes: 401, 400, 409, 410 and 422 for outcomes; 404 only for "no such route"; never
 * 403. The admin site's CloudFront, which passes `/admin/*` here, replaces every 403 and 404
 * with its own error page, so the page decides by status alone.
 */

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = requireEnv('SEGMENTS_TABLE_NAME');
const VERIFIED_TABLE = requireEnv('VERIFIED_SEGMENTS_TABLE_NAME');
const TILES_TABLE = requireEnv('PUBLIC_TILES_TABLE_NAME');

/** Reviews per page; also bounds the segment reads one page makes at once. */
export const PAGE_SIZE = 25;
const INDEX = 'reviewQueue';
const SUBMITTED = 'SUBMITTED';

/**
 * What an admin gets of each waiting segment: an allow-list, like the rider listing's. No
 * `path`: a review is about the name and possible duplicates, and a path can be 50 KB.
 */
const SEGMENT_FIELDS = ['name', 'distanceMeters', 'sport', 'createdAt', 'updatedAt', 'deletedAt'] as const;

/** What a decided review's reply carries: an allow-list over the review item. */
const DECIDED_FIELDS = ['status', 'submittedAt', 'decidedAt', 'verifiedSegmentId', 'reviewNote'] as const;

/** A note longer than this (in characters, not UTF-16 units) is refused. */
export const MAX_NOTE_LENGTH = 500;

/** A time from a request body: epoch ms, a whole number above 0. */
const isTime = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/** Every admin reply: rider names and ids are never kept by a browser or a proxy. */
const adminJson = (statusCode: number, body: unknown): ApiResult => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
});
const adminError = (statusCode: number, message: string) => adminJson(statusCode, { error: message });

export const handler = async (event: ApiEvent): Promise<ApiResult> => {
  const adminId = userIdOf(event);
  if (!adminId) return adminError(401, 'Not signed in');
  switch (event.routeKey) {
    case 'GET /admin/reviews':
      return listReviews(event);
    case 'POST /admin/reviews/{userId}/{id}/approve':
      return approve(event, adminId);
    case 'POST /admin/reviews/{userId}/{id}/reject':
      return reject(event, adminId);
    default:
      return adminError(404, 'No such route');
  }
};

/** A waiting review from the queue index, with what reading its segment needs. */
interface QueuedReview {
  userId: string;
  segmentId: string;
  submittedAt: number;
  possibleDuplicateOf?: unknown;
}

/**
 * GET /admin/reviews?cursor=<cursor>: segments waiting for review across all riders, oldest
 * submission first. Each item carries the rider's `userId` (admin replies only) so a later
 * approve or reject can name it. A page can be short, or even empty, while nextCursor is
 * non-null: follow it until it is null.
 */
async function listReviews(event: ApiEvent): Promise<ApiResult> {
  let startKey: Record<string, unknown> | undefined;
  const cursor = event.queryStringParameters?.cursor;
  if (cursor) {
    startKey = queueKeyOf(decodeCursor(cursor));
    // The queue spans riders, so unlike the rider listings the cursor isn't tied to the caller.
    if (!startKey) return adminError(400, 'Invalid cursor');
  }

  const result = await db.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: INDEX,
      KeyConditionExpression: '#queue = :submitted',
      ExpressionAttributeNames: { '#queue': 'queue' },
      ExpressionAttributeValues: { ':submitted': SUBMITTED },
      ScanIndexForward: true,
      Limit: PAGE_SIZE,
      ExclusiveStartKey: startKey,
    }),
  );

  // The index lags the table a little, so a review decided a moment ago can still be here.
  // Drop what is visibly not waiting; approve and reject check the real item anyway.
  const waiting = (result.Items ?? []).flatMap((r): QueuedReview[] => {
    const segmentId = reviewSegmentIdOf(r.sk);
    if (!segmentId || r.status !== SUBMITTED || !Number.isSafeInteger(r.submittedAt) || typeof r.userId !== 'string') return [];
    return [{ userId: r.userId, segmentId, submittedAt: r.submittedAt, ...('possibleDuplicateOf' in r ? { possibleDuplicateOf: r.possibleDuplicateOf } : {}) }];
  });
  // Promise.all keeps the queue's order, whichever read finishes first.
  const items = await Promise.all(waiting.map(toQueueItem));

  return adminJson(200, {
    items: items.filter((item) => item !== null),
    nextCursor: result.LastEvaluatedKey ? encodeCursor(result.LastEvaluatedKey) : null,
  });
}

/**
 * One waiting review with its segment, read fresh: approve will take the `updatedAt` the admin
 * saw. Null when the segment item is gone. A segment deleted while waiting stays listed, with
 * `deletedAt` set.
 */
async function toQueueItem(review: QueuedReview): Promise<Record<string, unknown> | null> {
  const { userId, segmentId, submittedAt, ...duplicate } = review;
  const { Item: segment } = await db.send(
    new GetCommand({ TableName: TABLE, Key: { userId, sk: segmentKey(segmentId) }, ConsistentRead: true }),
  );
  if (!segment) return null;
  return { userId, segmentId, ...segmentFieldsOf(segment), submittedAt, ...duplicate };
}

/**
 * A segment's [SEGMENT_FIELDS] that it has: the queue item, and a 409's `current`. The name is
 * cleaned (`cleanName`), as it would be published; it can be '' when nothing is left of it.
 */
function segmentFieldsOf(segment: Record<string, unknown>): Record<string, unknown> {
  const fields = Object.fromEntries(SEGMENT_FIELDS.filter((f) => f in segment).map((f) => [f, segment[f]]));
  if ('name' in fields) fields.name = cleanName(fields.name);
  return fields;
}

/**
 * The queue index's start key, rebuilt from exactly its four attributes, or undefined if the
 * cursor doesn't hold a valid one. Never the decoded object itself: an extra attribute would
 * make DynamoDB refuse the query with a server error.
 */
function queueKeyOf(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  const { queue, submittedAt, userId, sk } = value;
  if (queue !== SUBMITTED) return undefined;
  if (!Number.isSafeInteger(submittedAt)) return undefined;
  if (typeof userId !== 'string' || userId.length === 0 || userId.length > 128) return undefined;
  if (!reviewSegmentIdOf(sk)) return undefined;
  return { queue, submittedAt, userId, sk };
}

/**
 * The rider and segment an admin path names, the request body as an object, or a 400. The
 * `{userId}` is the target, never the caller.
 */
type ParsedRequest = { ok: true; userId: string; segmentId: string; data: Record<string, unknown> } | { ok: false; reply: ApiResult };

function requestOf(event: ApiEvent): ParsedRequest {
  const bad = (message: string): ParsedRequest => ({ ok: false, reply: adminError(400, message) });
  const userId = pathUserIdOf(event);
  const segmentId = pathIdOf(event);
  if (!userId || !segmentId) return bad('Invalid id');
  if (!event.body) return bad('Missing body');
  try {
    const text = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    const data: unknown = JSON.parse(text);
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return bad('Body must be a JSON object');
    return { ok: true, userId, segmentId, data: data as Record<string, unknown> };
  } catch {
    return bad('Body is not valid JSON');
  }
}

/**
 * The 200 for a decided review, from the item as written or as stored: so a retry, or a second
 * admin's approve that lost the race, gets the same body as the first.
 */
function decided(review: Record<string, unknown>): ApiResult {
  return adminJson(200, Object.fromEntries(DECIDED_FIELDS.filter((f) => f in review).map((f) => [f, review[f]])));
}

/**
 * A refusal's reply. 410 echoes nothing. A 409 carries `current`: the segment's queue fields
 * when the segment changed, otherwise the review's status and submission time. Never `path`.
 */
function refused(refusal: Refusal, review: Item, segment: Item): ApiResult {
  const { status, reason, message } = refusal;
  if (status === 410) return adminJson(410, { error: message, reason });
  const segmentReason = reason === 'segment_deleted' || reason === 'segment_changed';
  const current = segmentReason ? segmentFieldsOf(segment ?? {}) : reviewCurrentOf(review ?? {});
  return adminJson(409, { error: message, reason, current });
}

/** A review refusal's `current`: the stored status and submission time only. */
function reviewCurrentOf(review: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(typeof review.status === 'string' ? { reviewStatus: review.status } : {}),
    ...('submittedAt' in review ? { submittedAt: review.submittedAt } : {}),
  };
}

/** A decision after a failed write: the work done (200), a refusal, or a race to retry (503). */
function afterFailedWrite(decision: Decision, review: Item, segment: Item): ApiResult {
  if (decision.kind === 'refuse') return refused(decision, review, segment);
  if (decision.kind === 'already_done' && review) return decided(review);
  return adminError(503, 'Try again');
}

/** The item DynamoDB hands back with a failed condition, in its raw form; undefined if none. */
const itemOf = (raw: Parameters<typeof unmarshall>[0] | undefined): Item => (raw ? unmarshall(raw) : undefined);

/** One Segments item, read consistently: decisions must see the latest write. */
async function get(userId: string, sk: string): Promise<Item> {
  const { Item: item } = await db.send(new GetCommand({ TableName: TABLE, Key: { userId, sk }, ConsistentRead: true }));
  return item;
}

/**
 * POST /admin/reviews/{userId}/{id}/approve, body `{ submittedAt, updatedAt, name,
 * distanceMeters }` as the queue showed them (the name cleaned, and published that way).
 * Files the segment in the public catalogue: one transaction makes the review PUBLIC, checks
 * the segment is still as seen, and puts the verified row and its tile rows. Safe to retry.
 * See docs/database/segments.md.
 */
async function approve(event: ApiEvent, adminId: string): Promise<ApiResult> {
  const request = requestOf(event);
  if (!request.ok) return request.reply;
  const { userId, segmentId, data } = request;
  const { submittedAt, updatedAt, name, distanceMeters } = data;
  if (!isTime(submittedAt)) return adminError(400, 'Invalid submittedAt');
  if (!isTime(updatedAt)) return adminError(400, 'Invalid updatedAt');
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME_LENGTH) return adminError(400, 'Invalid name');
  if (typeof distanceMeters !== 'number' || !Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    return adminError(400, 'Invalid distanceMeters');
  }
  const seen: SeenForApprove = { submittedAt, updatedAt, name, distanceMeters };

  const [reviewRead, segmentRead] = await Promise.all([get(userId, reviewKey(segmentId)), get(userId, segmentKey(segmentId))]);
  const decision = decideApprove(reviewRead, segmentRead, seen);
  if (decision.kind === 'refuse') return refused(decision, reviewRead, segmentRead);
  if (decision.kind === 'already_done' && reviewRead) return decided(reviewRead);
  // Proceed means both were read, with the name (cleaned) and length seen and a sport that is
  // text. `name` is the cleaned name, which is what gets published; `storedName` is the rider's
  // as stored, which the transaction checks is still there.
  const { path, sport, name: storedName } = segmentRead as { path: unknown; sport: string; name: string };

  const filing = fileSegment(path);
  if (!filing.ok) return adminJson(422, { error: FILING_MESSAGES[filing.reason], reason: filing.reason });
  const segment: PublicFields = { name, path: path as string, distanceMeters, sport };

  const now = Date.now();
  const verifiedSegmentId = randomUUID();
  const verified = verifiedRowOf(segment, {
    verifiedSegmentId,
    sourceUserId: userId,
    sourceSegmentId: segmentId,
    tiles: filing.tiles,
    adminId,
    now,
  });
  try {
    await db.send(
      new TransactWriteCommand({
        // The review and segment first: a cancellation's reasons come in this order.
        TransactItems: [
          {
            Update: {
              TableName: TABLE,
              Key: { userId, sk: reviewKey(segmentId) },
              UpdateExpression:
                'SET #status = :public, decidedAt = :now, decidedBy = :admin, verifiedSegmentId = :verified, syncedAt = :now REMOVE queue',
              ConditionExpression: '#status = :submitted AND submittedAt = :submittedAt',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: {
                ':public': 'PUBLIC',
                ':submitted': 'SUBMITTED',
                ':submittedAt': submittedAt,
                ':now': now,
                ':admin': adminId,
                ':verified': verifiedSegmentId,
              },
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            },
          },
          {
            // The same checks as decideApprove (the name as read, so a rename since the read
            // fails it); deletedAt is stored as null on a live segment.
            // path and sport aren't checked: PUT /segments never changes them (put-segment.ts).
            ConditionCheck: {
              TableName: TABLE,
              Key: { userId, sk: segmentKey(segmentId) },
              ConditionExpression:
                'attribute_exists(sk) AND (attribute_not_exists(deletedAt) OR attribute_type(deletedAt, :null)) ' +
                'AND updatedAt = :updatedAt AND #name = :name AND distanceMeters = :distance',
              ExpressionAttributeNames: { '#name': 'name' },
              ExpressionAttributeValues: { ':null': 'NULL', ':updatedAt': updatedAt, ':name': storedName, ':distance': distanceMeters },
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            },
          },
          { Put: { TableName: VERIFIED_TABLE, Item: verified, ConditionExpression: 'attribute_not_exists(segmentId)' } },
          ...filing.tiles.map((tile) => ({
            Put: { TableName: TILES_TABLE, Item: tileRowOf(verified, tile), ConditionExpression: 'attribute_not_exists(tile)' },
          })),
        ],
      }),
    );
  } catch (e) {
    if (!(e instanceof TransactionCanceledException)) {
      if (isTransientError(e)) return adminError(503, 'Try again');
      throw e;
    }
    const reasons = e.CancellationReasons ?? [];
    const failed = (i: number) => reasons[i]?.Code === 'ConditionalCheckFailed';
    if (failed(0) || failed(1)) {
      // Decide again from what DynamoDB found; a failed item it doesn't return is gone.
      const review = failed(0) ? itemOf(reasons[0].Item) : reviewRead;
      const current = failed(1) ? itemOf(reasons[1].Item) : segmentRead;
      return afterFailedWrite(decideApprove(review, current, seen), review, current);
    }
    if (reasons.some((r) => r?.Code && TRANSIENT_CANCELLATIONS.includes(r.Code))) return adminError(503, 'Try again');
    // Not the cancellation itself: its reasons can hold the rider's items, and it would be logged.
    throw new Error(`Approve transaction cancelled: ${reasons.map((r) => r?.Code ?? '?').join(', ')}`);
  }
  return decided({ status: 'PUBLIC', submittedAt, decidedAt: now, verifiedSegmentId });
}

/**
 * A reject note as stored and compared: tabs and line breaks become spaces, other control and
 * format characters (zero-width and direction marks, emoji joiners too) and lone surrogates
 * (stored as U+FFFD, so a retry would no longer match) are dropped, then it is trimmed. Null when it isn't text, or is empty or over [MAX_NOTE_LENGTH] characters after that.
 */
export function cleanNote(note: unknown): string | null {
  if (typeof note !== 'string') return null;
  const cleaned = note
    .replace(/[\t\n\r\u2028\u2029]/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '')
    .trim();
  const length = [...cleaned].length;
  return length > 0 && length <= MAX_NOTE_LENGTH ? cleaned : null;
}

/**
 * POST /admin/reviews/{userId}/{id}/reject, body `{ submittedAt, note }`. One conditional
 * update; never reads the segment. The note is cleaned (`cleanNote`) before it is stored or
 * compared, so a retry with the same text is a 200. See docs/database/segments.md.
 */
async function reject(event: ApiEvent, adminId: string): Promise<ApiResult> {
  const request = requestOf(event);
  if (!request.ok) return request.reply;
  const { userId, segmentId, data } = request;
  const { submittedAt } = data;
  if (!isTime(submittedAt)) return adminError(400, 'Invalid submittedAt');
  const note = cleanNote(data.note);
  if (note === null) return adminError(400, 'Invalid note');

  const now = Date.now();
  try {
    await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { userId, sk: reviewKey(segmentId) },
        UpdateExpression: 'SET #status = :rejected, decidedAt = :now, decidedBy = :admin, reviewNote = :note, syncedAt = :now REMOVE queue',
        ConditionExpression: '#status = :submitted AND submittedAt = :submittedAt',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':rejected': 'REJECTED',
          ':submitted': 'SUBMITTED',
          ':submittedAt': submittedAt,
          ':now': now,
          ':admin': adminId,
          ':note': note,
        },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
  } catch (e) {
    if (e instanceof ConditionalCheckFailedException) {
      const review = itemOf(e.Item);
      return afterFailedWrite(decideReject(review, { submittedAt, note }), review, undefined);
    }
    if (isTransientError(e)) return adminError(503, 'Try again');
    throw e;
  }
  return decided({ status: 'REJECTED', submittedAt, decidedAt: now, reviewNote: note });
}
