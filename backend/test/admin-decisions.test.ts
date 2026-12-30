import { body, encodePolyline, event, SEGMENT_ID, status, USER } from './helpers';
import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { cleanNote, handler } from '../lambda/admin-reviews';
import { FILING_MESSAGES } from '../lambda/filing';

const db = mockClient(DynamoDBDocumentClient);
beforeEach(() => db.reset());

const ADMIN = '99999999-aaaa-bbbb-cccc-dddd00000009';
const RIDER = USER;
const SUBMITTED_AT = 1_794_070_000_000;
const UPDATED_AT = 1_794_060_000_000;
const PATH = encodePolyline([
  { latitude: 51.5, longitude: -0.12 },
  { latitude: 51.51, longitude: -0.11 },
]);

const reviewItem = (overrides: Record<string, unknown> = {}) => ({
  userId: RIDER,
  sk: `SEG#${SEGMENT_ID}#REVIEW`,
  queue: 'SUBMITTED',
  status: 'SUBMITTED',
  submittedAt: SUBMITTED_AT,
  syncedAt: SUBMITTED_AT,
  ...overrides,
});
const segmentItem = (overrides: Record<string, unknown> = {}) => ({
  userId: RIDER,
  sk: `SEG#${SEGMENT_ID}`,
  name: 'Bayview climb',
  path: PATH,
  distanceMeters: 1_240,
  sport: 'ride',
  createdAt: 1,
  updatedAt: UPDATED_AT,
  deletedAt: null,
  syncedAt: 3,
  ...overrides,
});
const seen = { submittedAt: SUBMITTED_AT, updatedAt: UPDATED_AT, name: 'Bayview climb', distanceMeters: 1_240 };

const call = (action: 'approve' | 'reject', payload: unknown, path: Record<string, string> = { userId: RIDER, id: SEGMENT_ID }, sub: string | null = ADMIN) =>
  handler(
    event(
      {
        routeKey: `POST /admin/reviews/{userId}/{id}/${action}`,
        pathParameters: path,
        body: payload === null ? undefined : typeof payload === 'string' ? payload : JSON.stringify(payload),
      },
      sub,
    ),
  );
const approve = (payload: unknown = seen, path?: Record<string, string>) => call('approve', payload, path);
const reject = (payload: unknown, path?: Record<string, string>) => call('reject', payload, path);

/** The two consistent reads approve makes: the review first, then the segment. */
function stored(review: Record<string, unknown> | undefined, segment: Record<string, unknown> | undefined) {
  db.on(GetCommand, { Key: { userId: RIDER, sk: `SEG#${SEGMENT_ID}#REVIEW` } }).resolves({ Item: review });
  db.on(GetCommand, { Key: { userId: RIDER, sk: `SEG#${SEGMENT_ID}` } }).resolves({ Item: segment });
}

const cancelled = (...reasons: { Code: string; Item?: Record<string, unknown> }[]) =>
  new TransactionCanceledException({
    message: 'cancelled',
    $metadata: {},
    CancellationReasons: reasons.map((r) => ({ Code: r.Code, ...(r.Item ? { Item: marshall(r.Item, { removeUndefinedValues: true }) } : {}) })),
  });
const none = { Code: 'None' };

/**
 * Every :value and #name an expression uses is given, and every one given is used: DynamoDB
 * refuses either mistake, and the mocked client can't tell.
 */
function expectPlaceholdersMatch(part: {
  UpdateExpression?: string;
  ConditionExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
}) {
  const text = `${part.UpdateExpression ?? ''} ${part.ConditionExpression ?? ''}`;
  const used = (prefix: string) => [...new Set(text.match(new RegExp(`${prefix}[A-Za-z]+`, 'g')) ?? [])].sort();
  expect(used(':')).toEqual(Object.keys(part.ExpressionAttributeValues ?? {}).sort());
  expect(used('#')).toEqual(Object.keys(part.ExpressionAttributeNames ?? {}).sort());
}

const writes = () => db.commandCalls(TransactWriteCommand).length + db.commandCalls(UpdateCommand).length;

describe('POST /admin/reviews/{userId}/{id}/approve', () => {
  test('files the segment in one transaction, keyed by the path rider, decided by the token', async () => {
    stored(reviewItem(), segmentItem());
    db.on(TransactWriteCommand).resolves({});
    const result = await approve();

    expect(status(result)).toBe(200);
    for (const get of db.commandCalls(GetCommand)) {
      expect(get.args[0].input).toMatchObject({ TableName: 'test-segments', ConsistentRead: true, Key: { userId: RIDER } });
    }
    const items = db.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems!;
    const [update, check, verified, ...tiles] = items;
    const verifiedId = verified.Put!.Item!.segmentId;

    expect(update.Update).toMatchObject({
      TableName: 'test-segments',
      Key: { userId: RIDER, sk: `SEG#${SEGMENT_ID}#REVIEW` },
      UpdateExpression: expect.stringMatching(/REMOVE queue$/),
      ConditionExpression: '#status = :submitted AND submittedAt = :submittedAt',
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
    });
    expect(update.Update!.UpdateExpression).toContain('syncedAt = :now');
    expect(update.Update!.ExpressionAttributeValues).toMatchObject({
      ':public': 'PUBLIC',
      ':submittedAt': SUBMITTED_AT,
      ':admin': ADMIN,
      ':verified': verifiedId,
    });
    expect(check.ConditionCheck).toMatchObject({
      Key: { userId: RIDER, sk: `SEG#${SEGMENT_ID}` },
      ExpressionAttributeValues: { ':null': 'NULL', ':updatedAt': UPDATED_AT, ':name': 'Bayview climb', ':distance': 1_240 },
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
    });
    expect(check.ConditionCheck!.ConditionExpression).toContain('#name = :name AND distanceMeters = :distance');
    expect(verified.Put).toMatchObject({
      TableName: 'test-verified',
      ConditionExpression: 'attribute_not_exists(segmentId)',
      Item: { name: 'Bayview climb', path: PATH, version: 1, verifiedBy: ADMIN, sourceUserId: RIDER, sourceSegmentId: SEGMENT_ID },
    });
    expect(verifiedId).not.toBe(SEGMENT_ID);
    expect(tiles.length).toBeGreaterThan(0);
    expect(tiles.map((t) => t.Put!.Item!.tile)).toEqual(verified.Put!.Item!.tiles);
    for (const tile of tiles) {
      expect(tile.Put).toMatchObject({ TableName: 'test-tiles', ConditionExpression: 'attribute_not_exists(tile)' });
      expect(tile.Put!.Item!.segmentId).toBe(verifiedId);
    }
    expectPlaceholdersMatch(update.Update!);
    expectPlaceholdersMatch(check.ConditionCheck!);
    // Only the verified row names the rider or the admin.
    expect(JSON.stringify(tiles)).not.toMatch(new RegExp(`${RIDER}|${ADMIN}|sourceUserId|verifiedBy|userId`));

    expect(body(result)).toEqual({
      status: 'PUBLIC',
      submittedAt: SUBMITTED_AT,
      decidedAt: update.Update!.ExpressionAttributeValues![':now'],
      verifiedSegmentId: verifiedId,
    });
    expect((result as { headers: Record<string, string> }).headers['cache-control']).toBe('no-store');
  });

  test('a repeat replies the same 200 from the stored review, writing nothing', async () => {
    const decided = reviewItem({ status: 'PUBLIC', decidedAt: 7, decidedBy: ADMIN, verifiedSegmentId: 'v-1', queue: undefined });
    for (const segment of [segmentItem(), segmentItem({ deletedAt: 9 }), undefined]) {
      db.reset();
      stored(decided, segment);
      const result = await approve();
      expect(status(result)).toBe(200);
      expect(body(result)).toEqual({ status: 'PUBLIC', submittedAt: SUBMITTED_AT, decidedAt: 7, verifiedSegmentId: 'v-1' });
      expect(writes()).toBe(0);
    }
  });

  test.each([
    ['review missing', undefined, segmentItem(), 410, 'review_missing'],
    ['another submission', reviewItem({ submittedAt: SUBMITTED_AT + 1 }), segmentItem(), 409, 'submission_changed'],
    ['review rejected', reviewItem({ status: 'REJECTED' }), segmentItem(), 409, 'review_not_waiting'],
    ['segment missing', reviewItem(), undefined, 410, 'segment_missing'],
    ['segment deleted', reviewItem(), segmentItem({ deletedAt: 9 }), 409, 'segment_deleted'],
    ['segment edited', reviewItem(), segmentItem({ updatedAt: UPDATED_AT + 1 }), 409, 'segment_changed'],
    ['renamed, same updatedAt', reviewItem(), segmentItem({ name: 'Rude' }), 409, 'segment_changed'],
    ['length changed, same updatedAt', reviewItem(), segmentItem({ distanceMeters: 999 }), 409, 'segment_changed'],
    ['segment has no sport', reviewItem(), segmentItem({ sport: undefined }), 409, 'segment_changed'],
  ])('refuses: %s', async (_, review, segment, code, reason) => {
    stored(review, segment);
    const result = await approve();
    expect(status(result)).toBe(code);
    expect(body(result)).toMatchObject({ error: expect.any(String), reason });
    if (code === 410) expect(body(result)).not.toHaveProperty('current');
    expect(writes()).toBe(0);
  });

  test("a 409's current never holds the path, sync time or rider", async () => {
    stored(reviewItem(), segmentItem({ name: 'Rude' }));
    const result = await approve();
    expect(body(result).current).toEqual({
      name: 'Rude',
      distanceMeters: 1_240,
      sport: 'ride',
      createdAt: 1,
      updatedAt: UPDATED_AT,
      deletedAt: null,
    });
    const raw = (result as { body: string }).body;
    expect(raw).not.toContain('path');
    expect(raw).not.toContain(PATH);
    expect(raw).not.toContain('syncedAt');
    expect(raw).not.toContain(RIDER);
  });

  describe('a stored name with hidden characters', () => {
    const raw = ' Bayview\u202E climb\u200B';

    test('is published cleaned, as the queue showed it; the transaction checks the stored name', async () => {
      stored(reviewItem(), segmentItem({ name: raw }));
      db.on(TransactWriteCommand).resolves({});
      expect(status(await approve())).toBe(200);
      const [, check, verified, ...tiles] = db.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems!;
      expect(check.ConditionCheck!.ExpressionAttributeValues![':name']).toBe(raw);
      expect(verified.Put!.Item!.name).toBe('Bayview climb');
      for (const tile of tiles) expect(tile.Put!.Item!.name).toBe('Bayview climb');
      // The rider's own segment is never written.
      expect(db.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test('sent back raw is a 409, whose current holds the cleaned name', async () => {
      stored(reviewItem(), segmentItem({ name: raw }));
      const result = await approve({ ...seen, name: raw });
      expect(status(result)).toBe(409);
      expect(body(result)).toMatchObject({ reason: 'segment_changed', current: { name: 'Bayview climb' } });
      expect(writes()).toBe(0);
    });

    test('renamed since the read to one that cleans the same: the failed check is a 503 to retry', async () => {
      stored(reviewItem(), segmentItem({ name: raw }));
      db.on(TransactWriteCommand).rejects(cancelled(none, { Code: 'ConditionalCheckFailed', Item: segmentItem({ name: 'Bayview climb' }) }));
      expect(status(await approve())).toBe(503);
    });
  });

  test('an empty name is a 400 (a name with nothing left after cleaning is never approved)', async () => {
    stored(reviewItem(), segmentItem({ name: '\u200B' }));
    expect(status(await approve({ ...seen, name: '' }))).toBe(400);
    expect(db.commandCalls(GetCommand)).toHaveLength(0);
  });

  test('a review refusal names the stored status', async () => {
    stored(reviewItem({ status: 'REJECTED', reviewNote: 'x', decidedBy: ADMIN }), segmentItem());
    expect(body(await approve()).current).toEqual({ reviewStatus: 'REJECTED', submittedAt: SUBMITTED_AT });
  });

  test.each([
    ['path_too_short', encodePolyline([{ latitude: 1, longitude: 1 }])],
    ['path_crosses_antimeridian', encodePolyline([{ latitude: 0, longitude: 90 }, { latitude: 0, longitude: -90.5 }])],
    ['too_many_tiles', encodePolyline(Array.from({ length: 30 }, (_, i) => ({ latitude: 51 + i * 0.2, longitude: 0 })))],
  ] as const)('replies 422 %s with the rider text and writes nothing', async (reason, path) => {
    stored(reviewItem(), segmentItem({ path }));
    const result = await approve();
    expect(status(result)).toBe(422);
    expect(body(result)).toEqual({ error: FILING_MESSAGES[reason], reason });
    expect(writes()).toBe(0);
  });

  test('a stale page is refused before the line is looked at', async () => {
    stored(reviewItem(), segmentItem({ path: 'x', updatedAt: UPDATED_AT + 1 }));
    expect(status(await approve())).toBe(409);
  });

  describe('when the transaction is cancelled', () => {
    beforeEach(() => stored(reviewItem(), segmentItem()));

    test('by a race another approve won: the same 200 with the winner\'s id', async () => {
      const winner = reviewItem({ status: 'PUBLIC', decidedAt: 7, verifiedSegmentId: 'v-won', queue: undefined });
      db.on(TransactWriteCommand).rejects(cancelled({ Code: 'ConditionalCheckFailed', Item: winner }, none, none));
      const result = await approve();
      expect(status(result)).toBe(200);
      expect(body(result)).toEqual({ status: 'PUBLIC', submittedAt: SUBMITTED_AT, decidedAt: 7, verifiedSegmentId: 'v-won' });
    });

    test.each([
      ['the rider resubmitted', [{ Code: 'ConditionalCheckFailed', Item: reviewItem({ submittedAt: SUBMITTED_AT + 5 }) }, none], 409, 'submission_changed'],
      ['the review is gone', [{ Code: 'ConditionalCheckFailed' }, none], 410, 'review_missing'],
      ['the segment changed', [none, { Code: 'ConditionalCheckFailed', Item: segmentItem({ updatedAt: UPDATED_AT + 1 }) }], 409, 'segment_changed'],
      ['the segment was deleted', [none, { Code: 'ConditionalCheckFailed', Item: segmentItem({ deletedAt: 9 }) }], 409, 'segment_deleted'],
      ['the segment is gone', [none, { Code: 'ConditionalCheckFailed' }], 410, 'segment_missing'],
    ])('by %s: refused as if read', async (_, reasons, code, reason) => {
      db.on(TransactWriteCommand).rejects(cancelled(...(reasons as { Code: string }[]), none, none));
      const result = await approve();
      expect(status(result)).toBe(code);
      expect(body(result).reason).toBe(reason);
    });

    test('on both items: the review decides, the returned segment is current', async () => {
      const resubmitted = reviewItem({ submittedAt: SUBMITTED_AT + 5 });
      const renamed = segmentItem({ name: 'Rude' });
      db.on(TransactWriteCommand).rejects(
        cancelled({ Code: 'ConditionalCheckFailed', Item: resubmitted }, { Code: 'ConditionalCheckFailed', Item: renamed }, none),
      );
      const result = await approve();
      expect(status(result)).toBe(409);
      expect(body(result)).toMatchObject({ reason: 'submission_changed', current: { reviewStatus: 'SUBMITTED', submittedAt: SUBMITTED_AT + 5 } });
    });

    test.each(['TransactionConflict', 'ThrottlingError'])('for a moment (%s): 503', async (code) => {
      db.on(TransactWriteCommand).rejects(cancelled(none, { Code: code }, none, none));
      expect(status(await approve())).toBe(503);
    });

    test('for any other reason: a new error with the codes only, so it alarms without rider data', async () => {
      db.on(TransactWriteCommand).rejects(cancelled(none, none, { Code: 'ConditionalCheckFailed', Item: segmentItem() }, none));
      const thrown = await approve().catch((e: unknown) => e);
      expect(thrown).not.toBeInstanceOf(TransactionCanceledException);
      expect((thrown as Error).message).toBe('Approve transaction cancelled: None, None, ConditionalCheckFailed, None');
      expect((thrown as Error).message).not.toContain('Bayview');
    });
  });

  test.each(['ThrottlingException', 'ProvisionedThroughputExceededException', 'TransactionInProgressException'])(
    'a whole transaction refused for a moment (%s): 503',
    async (name) => {
      stored(reviewItem(), segmentItem());
      db.on(TransactWriteCommand).rejects(Object.assign(new Error('busy'), { name }));
      expect(status(await approve())).toBe(503);
    },
  );

  test('any other error is rethrown', async () => {
    stored(reviewItem(), segmentItem());
    db.on(TransactWriteCommand).rejects(new Error('boom'));
    await expect(approve()).rejects.toThrow('boom');
  });

  test.each([
    ['a missing body', null],
    ['not JSON', '{'],
    ['an array', []],
    ['a text time', { ...seen, submittedAt: String(SUBMITTED_AT) }],
    ['a zero time', { ...seen, updatedAt: 0 }],
    ['a fractional time', { ...seen, submittedAt: 1.5 }],
    ['no name', { ...seen, name: undefined }],
    ['a long name', { ...seen, name: 'x'.repeat(61) }],
    ['a zero distance', { ...seen, distanceMeters: 0 }],
    ['a text distance', { ...seen, distanceMeters: '1240' }],
  ])('400 for %s, before any read', async (_, payload) => {
    expect(status(await approve(payload))).toBe(400);
    expect(db.calls()).toHaveLength(0);
  });

  test.each([
    { userId: 'a#b', id: SEGMENT_ID },
    { userId: RIDER, id: `${SEGMENT_ID}#REVIEW` },
    { userId: 'x'.repeat(65), id: SEGMENT_ID },
    { id: SEGMENT_ID },
  ])('400 for a bad path %#', async (path) => {
    expect(status(await approve(seen, path as Record<string, string>))).toBe(400);
    expect(db.calls()).toHaveLength(0);
  });

  test('reads a base64 body', async () => {
    stored(undefined, undefined);
    const result = await handler(
      event(
        {
          routeKey: 'POST /admin/reviews/{userId}/{id}/approve',
          pathParameters: { userId: RIDER, id: SEGMENT_ID },
          body: Buffer.from(JSON.stringify(seen)).toString('base64'),
          isBase64Encoded: true,
        },
        ADMIN,
      ),
    );
    expect(status(result)).toBe(410);
  });

  test('401 without a user in the token', async () => {
    expect(status(await call('approve', seen, undefined, null))).toBe(401);
    expect(db.calls()).toHaveLength(0);
  });
});

describe('POST /admin/reviews/{userId}/{id}/reject', () => {
  const NOTE = 'Name is an advert';

  test('one conditional update of the path rider\'s review, no reads', async () => {
    db.on(UpdateCommand).resolves({});
    const result = await reject({ submittedAt: SUBMITTED_AT, note: `  ${NOTE}\n` });

    expect(status(result)).toBe(200);
    expect(db.commandCalls(GetCommand)).toHaveLength(0);
    expect(db.commandCalls(TransactWriteCommand)).toHaveLength(0);
    const input = db.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input).toMatchObject({
      TableName: 'test-segments',
      Key: { userId: RIDER, sk: `SEG#${SEGMENT_ID}#REVIEW` },
      ConditionExpression: '#status = :submitted AND submittedAt = :submittedAt',
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      ExpressionAttributeValues: { ':rejected': 'REJECTED', ':submittedAt': SUBMITTED_AT, ':admin': ADMIN, ':note': NOTE },
    });
    expectPlaceholdersMatch(input);
    expect(input.UpdateExpression).toMatch(/REMOVE queue$/);
    expect(input.UpdateExpression).toContain('syncedAt = :now');
    expect(body(result)).toEqual({
      status: 'REJECTED',
      submittedAt: SUBMITTED_AT,
      decidedAt: input.ExpressionAttributeValues![':now'],
      reviewNote: NOTE,
    });
  });

  test('stores the note exactly as a retry compares it', async () => {
    const typed = '\u200B Line one\r\nline\ttwo \u202E';
    db.on(UpdateCommand).resolves({});
    await reject({ submittedAt: SUBMITTED_AT, note: typed });
    const storedNote = db.commandCalls(UpdateCommand)[0].args[0].input.ExpressionAttributeValues![':note'];
    expect(storedNote).toBe('Line one  line two');

    // The retry: the update fails on the item the first one wrote, and is a 200 with its body.
    db.reset();
    const done = reviewItem({ status: 'REJECTED', reviewNote: storedNote, decidedAt: 7, decidedBy: ADMIN, queue: undefined });
    db.on(UpdateCommand).rejects(new ConditionalCheckFailedException({ message: 'no', $metadata: {}, Item: marshall(done, { removeUndefinedValues: true }) }));
    const result = await reject({ submittedAt: SUBMITTED_AT, note: `${typed}  ` });
    expect(status(result)).toBe(200);
    expect(body(result)).toEqual({ status: 'REJECTED', submittedAt: SUBMITTED_AT, decidedAt: 7, reviewNote: storedNote });
  });

  test.each([
    ['rejected with another note', reviewItem({ status: 'REJECTED', reviewNote: 'Other' }), 409, 'review_not_waiting', 'REJECTED'],
    ['already public', reviewItem({ status: 'PUBLIC', verifiedSegmentId: 'v-1' }), 409, 'review_not_waiting', 'PUBLIC'],
    ['resubmitted since', reviewItem({ submittedAt: SUBMITTED_AT + 5 }), 409, 'submission_changed', 'SUBMITTED'],
    ['gone', undefined, 410, 'review_missing', undefined],
  ])('a failed condition is decided from the stored review: %s', async (_, item, code, reason, reviewStatus) => {
    const Item = item ? marshall(item, { removeUndefinedValues: true }) : undefined;
    db.on(UpdateCommand).rejects(new ConditionalCheckFailedException({ message: 'no', $metadata: {}, Item }));
    const result = await reject({ submittedAt: SUBMITTED_AT, note: NOTE });
    expect(status(result)).toBe(code);
    expect(body(result).reason).toBe(reason);
    if (reviewStatus) expect(body(result).current.reviewStatus).toBe(reviewStatus);
    else expect(body(result)).not.toHaveProperty('current');
  });

  test('a write refused for a moment: 503; anything else rethrown', async () => {
    for (const name of ['TransactionConflictException', 'ThrottlingException', 'ProvisionedThroughputExceededException']) {
      db.on(UpdateCommand).rejects(Object.assign(new Error('busy'), { name }));
      expect(status(await reject({ submittedAt: SUBMITTED_AT, note: NOTE }))).toBe(503);
    }
    db.on(UpdateCommand).rejects(new Error('boom'));
    await expect(reject({ submittedAt: SUBMITTED_AT, note: NOTE })).rejects.toThrow('boom');
  });

  test.each([
    ['no note', { submittedAt: SUBMITTED_AT }],
    ['a blank note', { submittedAt: SUBMITTED_AT, note: ' \u200B\t ' }],
    ['a note too long', { submittedAt: SUBMITTED_AT, note: '😀'.repeat(501) }],
    ['a text time', { submittedAt: String(SUBMITTED_AT), note: NOTE }],
    ['a bad id', { submittedAt: SUBMITTED_AT, note: NOTE }, { userId: RIDER, id: 'a#b' }],
  ])('400 for %s, writing nothing', async (...[, payload, path]: [string, unknown, Record<string, string>?]) => {
    // A rest parameter: with three named ones jest would wait for a done callback.
    expect(status(await reject(payload, path))).toBe(400);
    expect(db.calls()).toHaveLength(0);
  });
});

describe('cleanNote', () => {
  test('counts characters, not UTF-16 units', () => {
    expect(cleanNote('😀'.repeat(500))).toBe('😀'.repeat(500));
    expect(cleanNote('😀'.repeat(501))).toBeNull();
  });

  test('drops joiners and direction marks, keeps other text', () => {
    expect(cleanNote('a\u200Db \u2066c\u2069 \u2028d')).toBe('ab c  d');
    expect(cleanNote(42)).toBeNull();
  });

  test('drops lone surrogates, which DynamoDB would store as U+FFFD, and keeps whole emoji', () => {
    expect(cleanNote('a\ud800b\udc00c 😀')).toBe('abc 😀');
  });
});

test('an unknown admin route is a 404, never a 403', async () => {
  const result = await handler(event({ routeKey: 'DELETE /admin/reviews/{userId}/{id}' }, ADMIN));
  expect(status(result)).toBe(404);
});
