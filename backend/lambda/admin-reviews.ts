import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { reviewSegmentIdOf, segmentKey } from './segment';
import { ApiEvent, ApiResult, decodeCursor, encodeCursor, requireEnv, userIdOf } from './shared';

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

/** Reviews per page; also bounds the segment reads one page makes at once. */
export const PAGE_SIZE = 25;
const INDEX = 'reviewQueue';
const SUBMITTED = 'SUBMITTED';

/**
 * What an admin gets of each waiting segment: an allow-list, like the rider listing's. No
 * `path`: a review is about the name and possible duplicates, and a path can be 50 KB.
 */
const SEGMENT_FIELDS = ['name', 'distanceMeters', 'sport', 'createdAt', 'updatedAt', 'deletedAt'] as const;

/** Every admin reply: rider names and ids are never kept by a browser or a proxy. */
const adminJson = (statusCode: number, body: unknown): ApiResult => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
});
const adminError = (statusCode: number, message: string) => adminJson(statusCode, { error: message });

export const handler = async (event: ApiEvent): Promise<ApiResult> => {
  if (!userIdOf(event)) return adminError(401, 'Not signed in');
  switch (event.routeKey) {
    case 'GET /admin/reviews':
      return listReviews(event);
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
  const picked = Object.fromEntries(SEGMENT_FIELDS.filter((f) => f in segment).map((f) => [f, segment[f]]));
  return { userId, segmentId, ...picked, submittedAt, ...duplicate };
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
