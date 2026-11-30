import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { reviewKey, segmentItemToApi, segmentKey } from './segment';
import { ApiEvent, ApiResult, error, json, pathIdOf, requireEnv, userIdOf } from './shared';
import { claimDaily, dailyLimitReached, EDITS, SUBMITS } from './usage';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/**
 * Why DynamoDB may cancel a transaction for a moment (a double tap, or a rename syncing at the
 * same time): a normal race, answered with a 503 to retry rather than an error that alarms.
 */
const TRANSIENT = ['TransactionConflict', 'ThrottlingError', 'ProvisionedThroughputExceeded'];

/**
 * POST /segments/{id}/submit and POST /segments/{id}/withdraw, for the signed-in user's own
 * segment. Both write only the server-owned review item (`SEG#<id>#REVIEW`), never the segment
 * itself; see docs/database/segments.md. Neither takes a body.
 *
 * - submit: the segment must exist and not be deleted, and its review must be missing,
 *   PRIVATE, REJECTED or UNPUBLISHED. The review becomes SUBMITTED and joins the admin queue;
 *   the last decision (decidedAt, decidedBy, reviewNote, verifiedSegmentId) is cleared.
 *   Counts towards the day's [SUBMITS].
 * - withdraw: only from SUBMITTED, back to PRIVATE and out of the queue. Counts towards [EDITS].
 *
 * Replies 200 with the review as `GET /segments` lists it, 404 when the segment is missing or
 * deleted, 409 with the stored review (`current`, null if none) when its status doesn't allow it,
 * and 503 when a submit raced another write and should be retried.
 *
 * Safe to retry: when the review is already in the state asked for (SUBMITTED for submit,
 * PRIVATE for withdraw), say after a reply was lost, the reply is a 200 with the stored review
 * and nothing is written. The retry still counts towards the day's limit.
 */
export const handler = async (event: ApiEvent): Promise<ApiResult> => {
  const userId = userIdOf(event);
  if (!userId) return error(401, 'Not signed in');
  const segmentId = pathIdOf(event);
  if (!segmentId) return error(400, 'Invalid segment id');
  const action = event.routeKey.endsWith('/submit') ? 'submit' : event.routeKey.endsWith('/withdraw') ? 'withdraw' : null;
  if (!action) return error(404, 'Unknown route');

  const count = action === 'submit' ? SUBMITS : EDITS;
  const limited = await claimDaily(db, requireEnv('USAGE_TABLE_NAME'), userId, count);
  if (limited) return dailyLimitReached(count, limited.resetsAt);

  const table = requireEnv('SEGMENTS_TABLE_NAME');
  return action === 'submit' ? submit(table, userId, segmentId) : withdraw(table, userId, segmentId);
};

async function submit(table: string, userId: string, segmentId: string): Promise<ApiResult> {
  const now = Date.now();
  const sk = reviewKey(segmentId);
  try {
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            // deletedAt is stored as null on a live segment, so "not deleted" is missing or NULL.
            ConditionCheck: {
              TableName: table,
              Key: { userId, sk: segmentKey(segmentId) },
              ConditionExpression: 'attribute_exists(sk) AND (attribute_not_exists(deletedAt) OR attribute_type(deletedAt, :null))',
              ExpressionAttributeValues: { ':null': 'NULL' },
            },
          },
          {
            Update: {
              TableName: table,
              Key: { userId, sk },
              UpdateExpression:
                'SET #status = :submitted, submittedAt = :now, queue = :submitted, syncedAt = :now ' +
                'REMOVE decidedAt, decidedBy, reviewNote, verifiedSegmentId, possibleDuplicateOf',
              ConditionExpression: 'attribute_not_exists(#status) OR #status IN (:private, :rejected, :unpublished)',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: {
                ':submitted': 'SUBMITTED',
                ':now': now,
                ':private': 'PRIVATE',
                ':rejected': 'REJECTED',
                ':unpublished': 'UNPUBLISHED',
              },
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            },
          },
        ],
      }),
    );
  } catch (e) {
    if (!(e instanceof TransactionCanceledException)) throw e;
    const [segment, review] = e.CancellationReasons ?? [];
    if (segment?.Code === 'ConditionalCheckFailed') return error(404, 'Segment not found');
    if (review?.Code === 'ConditionalCheckFailed') return refused(review.Item, 'SUBMITTED');
    if ([segment, review].some((r) => r?.Code && TRANSIENT.includes(r.Code))) return error(503, 'Try again');
    throw e;
  }
  return json(200, segmentItemToApi({ sk, status: 'SUBMITTED', submittedAt: now, syncedAt: now }));
}

async function withdraw(table: string, userId: string, segmentId: string): Promise<ApiResult> {
  try {
    const result = await db.send(
      new UpdateCommand({
        TableName: table,
        Key: { userId, sk: reviewKey(segmentId) },
        UpdateExpression: 'SET #status = :private, syncedAt = :now REMOVE queue',
        ConditionExpression: '#status = :submitted',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':private': 'PRIVATE', ':submitted': 'SUBMITTED', ':now': Date.now() },
        ReturnValues: 'ALL_NEW',
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
    if (!result.Attributes) throw new Error('Withdraw returned no attributes');
    return json(200, segmentItemToApi(result.Attributes));
  } catch (e) {
    if (e instanceof ConditionalCheckFailedException) return refused(e.Item, 'PRIVATE');
    throw e;
  }
}

/**
 * The reply when the review's condition failed. Already in [target] (a retry): a 200 with the
 * stored review, as if this request had made the change. Otherwise a 409 with the stored review
 * as `current`, so the phone can take it. The SDK hands back the failed item in DynamoDB's raw
 * form, hence unmarshall.
 */
function refused(item: Parameters<typeof unmarshall>[0] | undefined, target: 'SUBMITTED' | 'PRIVATE'): ApiResult {
  const stored = item ? unmarshall(item) : null;
  const current = stored ? segmentItemToApi(stored) : null;
  if (stored?.status === target) return json(200, current);
  return json(409, { error: "The segment's review status doesn't allow this", current });
}
