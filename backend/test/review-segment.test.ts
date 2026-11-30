import { event, SEGMENT_ID, status, body, USER } from './helpers';
import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { handler } from '../lambda/review-segment';
import { parseSegment } from '../lambda/segment';
import { segment as segmentBody } from './helpers';

const db = mockClient(DynamoDBDocumentClient);
beforeEach(() => db.reset());

const call = (action: 'submit' | 'withdraw', id = SEGMENT_ID, sub: string | null = USER) =>
  handler(event({ routeKey: `POST /segments/{id}/${action}`, pathParameters: { id } }, sub));

/** Usage updates go to the usage table; the withdraw's review update goes to Segments. */
const usageCalls = () => db.commandCalls(UpdateCommand).filter((c) => c.args[0].input.TableName === 'test-usage');
const reviewUpdates = () => db.commandCalls(UpdateCommand).filter((c) => c.args[0].input.TableName === 'test-segments');

const storedReview = (fields: Record<string, unknown>) =>
  marshall({ userId: USER, sk: `SEG#${SEGMENT_ID}#REVIEW`, syncedAt: 5, ...fields });

/** A cancelled transaction, with [segment] and [review] as each item's cancellation code. */
const cancelled = (segment: string, review: string, reviewItem?: Record<string, unknown>) =>
  new TransactionCanceledException({
    message: 'cancelled',
    $metadata: {},
    CancellationReasons: [{ Code: segment }, { Code: review, Item: reviewItem ? storedReview(reviewItem) : undefined }],
  });

describe('POST /segments/{id}/submit', () => {
  test('checks the live segment and moves its review into the queue, under the user from the token', async () => {
    db.on(UpdateCommand).resolves({});
    db.on(TransactWriteCommand).resolves({});
    const before = Date.now();
    const result = await call('submit');

    expect(status(result)).toBe(200);
    const [check, update] = db.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems!;
    expect(check.ConditionCheck).toMatchObject({
      TableName: 'test-segments',
      Key: { userId: USER, sk: `SEG#${SEGMENT_ID}` },
    });
    expect(check.ConditionCheck!.ConditionExpression).toBe(
      'attribute_exists(sk) AND (attribute_not_exists(deletedAt) OR attribute_type(deletedAt, :null))',
    );
    expect(check.ConditionCheck!.ExpressionAttributeValues).toEqual({ ':null': 'NULL' });
    expect(update.Update).toMatchObject({ TableName: 'test-segments', Key: { userId: USER, sk: `SEG#${SEGMENT_ID}#REVIEW` } });
    expect(update.Update!.ConditionExpression).toBe('attribute_not_exists(#status) OR #status IN (:private, :rejected, :unpublished)');
    expect(update.Update!.UpdateExpression).toContain('queue = :submitted');
    expect(update.Update!.UpdateExpression).toMatch(/REMOVE decidedAt, decidedBy, reviewNote, verifiedSegmentId/);
    expect(update.Update!.ExpressionAttributeValues).toMatchObject({
      ':submitted': 'SUBMITTED',
      ':private': 'PRIVATE',
      ':rejected': 'REJECTED',
      ':unpublished': 'UNPUBLISHED',
    });

    const reply = body(result);
    expect(reply).toMatchObject({ kind: 'review', segmentId: SEGMENT_ID, status: 'SUBMITTED' });
    expect(reply.submittedAt).toBeGreaterThanOrEqual(before);
    expect(reply.syncedAt).toBe(reply.submittedAt);
    expect(reply).not.toHaveProperty('queue');
    expect(reply).not.toHaveProperty('userId');
  });

  test("counts towards the day's submits, and past the limit is refused with a 429 before any write", async () => {
    db.on(UpdateCommand).rejects(new ConditionalCheckFailedException({ message: 'full', $metadata: {} }));
    const result = await call('submit');
    expect(status(result)).toBe(429);
    expect(body(result)).toMatchObject({ error: 'Daily submit limit reached', kind: 'submits', limit: 10 });
    expect(usageCalls()[0].args[0].input.Key).toMatchObject({ userId: USER, period: expect.stringMatching(/^SUBMITS#/) });
    expect(db.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test('a missing or deleted segment is a 404', async () => {
    db.on(UpdateCommand).resolves({});
    db.on(TransactWriteCommand).rejects(cancelled('ConditionalCheckFailed', 'None'));
    expect(status(await call('submit'))).toBe(404);
    // Even when the review is in the wrong state too, the missing segment is what's reported.
    db.on(TransactWriteCommand).rejects(cancelled('ConditionalCheckFailed', 'ConditionalCheckFailed', { status: 'PUBLIC' }));
    expect(status(await call('submit'))).toBe(404);
  });

  test('a retry of a submit that already went through is a 200 with the stored review', async () => {
    db.on(UpdateCommand).resolves({});
    db.on(TransactWriteCommand).rejects(cancelled('None', 'ConditionalCheckFailed', { status: 'SUBMITTED', submittedAt: 3, queue: 'SUBMITTED' }));
    const result = await call('submit');
    expect(status(result)).toBe(200);
    // The first submit's time, not the retry's, and no server-only fields.
    expect(body(result)).toEqual({ kind: 'review', segmentId: SEGMENT_ID, status: 'SUBMITTED', submittedAt: 3, syncedAt: 5 });
  });

  test('a segment already public is a 409 with the stored review', async () => {
    db.on(UpdateCommand).resolves({});
    db.on(TransactWriteCommand).rejects(
      cancelled('None', 'ConditionalCheckFailed', { status: 'PUBLIC', submittedAt: 3, decidedBy: 'admin', verifiedSegmentId: 'v-1' }),
    );
    const result = await call('submit');
    expect(status(result)).toBe(409);
    expect(body(result).current).toEqual({
      kind: 'review',
      segmentId: SEGMENT_ID,
      status: 'PUBLIC',
      submittedAt: 3,
      verifiedSegmentId: 'v-1',
      syncedAt: 5,
    });
  });

  test('a live segment is stored with deletedAt null, which the check accepts as not deleted', () => {
    // Ties the NULL branch of the check to what PutSegment really writes.
    const parsed = parseSegment(JSON.stringify(segmentBody()));
    expect(parsed.ok && parsed.value.deletedAt).toBeNull();
  });

  test('a race with another write is a 503 to retry, not an error', async () => {
    db.on(UpdateCommand).resolves({});
    db.on(TransactWriteCommand).rejects(cancelled('None', 'TransactionConflict'));
    expect(status(await call('submit'))).toBe(503);
    db.on(TransactWriteCommand).rejects(cancelled('TransactionConflict', 'None'));
    expect(status(await call('submit'))).toBe(503);
  });

  test('any other failure is a server error, not a refusal', async () => {
    db.on(UpdateCommand).resolves({});
    db.on(TransactWriteCommand).rejects(cancelled('None', 'ValidationError'));
    await expect(call('submit')).rejects.toThrow();
    db.on(TransactWriteCommand).rejects(new Error('network'));
    await expect(call('submit')).rejects.toThrow('network');
  });
});

describe('POST /segments/{id}/withdraw', () => {
  test('moves a waiting review back to PRIVATE and out of the queue', async () => {
    db.on(UpdateCommand).callsFake((input) =>
      input.TableName === 'test-usage'
        ? {}
        : { Attributes: { userId: USER, sk: `SEG#${SEGMENT_ID}#REVIEW`, status: 'PRIVATE', submittedAt: 3, syncedAt: 9 } },
    );
    const result = await call('withdraw');

    expect(status(result)).toBe(200);
    expect(body(result)).toEqual({ kind: 'review', segmentId: SEGMENT_ID, status: 'PRIVATE', submittedAt: 3, syncedAt: 9 });
    const input = reviewUpdates()[0].args[0].input;
    expect(input.Key).toEqual({ userId: USER, sk: `SEG#${SEGMENT_ID}#REVIEW` });
    expect(input.UpdateExpression).toContain('REMOVE queue');
    expect(input.ConditionExpression).toBe('#status = :submitted');
    expect(usageCalls()[0].args[0].input.Key).toMatchObject({ period: expect.stringMatching(/^EDITS#/) });
  });

  test("past the day's edits a withdraw is refused with a 429 before any write", async () => {
    db.on(UpdateCommand).rejects(new ConditionalCheckFailedException({ message: 'full', $metadata: {} }));
    const result = await call('withdraw');
    expect(status(result)).toBe(429);
    expect(body(result)).toMatchObject({ kind: 'edits', limit: 200 });
    expect(reviewUpdates()).toHaveLength(0);
  });

  test('a failure other than a refused status is a server error', async () => {
    db.on(UpdateCommand).callsFake((input) => {
      if (input.TableName === 'test-usage') return {};
      throw new Error('throttled');
    });
    await expect(call('withdraw')).rejects.toThrow('throttled');
  });

  test('a review not waiting is a 409 with what is stored (null when none), unless it is already withdrawn', async () => {
    const refuse = (item?: Record<string, unknown>) =>
      new ConditionalCheckFailedException({ message: 'no', $metadata: {}, Item: item ? storedReview(item) : undefined });
    let next = refuse({ status: 'REJECTED', reviewNote: 'Too short' });
    db.on(UpdateCommand).callsFake((input) => {
      if (input.TableName === 'test-usage') return {};
      throw next;
    });

    let result = await call('withdraw');
    expect(status(result)).toBe(409);
    expect(body(result).current).toMatchObject({ status: 'REJECTED', reviewNote: 'Too short' });

    next = refuse();
    result = await call('withdraw');
    expect(status(result)).toBe(409);
    expect(body(result).current).toBeNull();

    // A retry of a withdraw that already went through.
    next = refuse({ status: 'PRIVATE', submittedAt: 3 });
    result = await call('withdraw');
    expect(status(result)).toBe(200);
    expect(body(result)).toEqual({ kind: 'review', segmentId: SEGMENT_ID, status: 'PRIVATE', submittedAt: 3, syncedAt: 5 });
  });
});

describe('both routes', () => {
  test('refuse a request with no user in the token', async () => {
    expect(status(await call('submit', SEGMENT_ID, null))).toBe(401);
    expect(status(await call('withdraw', SEGMENT_ID, null))).toBe(401);
    expect(db.calls()).toHaveLength(0);
  });

  test('refuse an id that could reach another item, before counting anything', async () => {
    for (const id of ['x#REVIEW', `${SEGMENT_ID}#REVIEW`, '../other-user']) {
      expect(status(await call('submit', id))).toBe(400);
      expect(status(await call('withdraw', id))).toBe(400);
    }
    expect(db.calls()).toHaveLength(0);
  });

  test('an unknown route is a 404 and touches nothing', async () => {
    const result = await handler(event({ routeKey: 'POST /segments/{id}/approve', pathParameters: { id: SEGMENT_ID } }));
    expect(status(result)).toBe(404);
    expect(db.calls()).toHaveLength(0);
  });
});
