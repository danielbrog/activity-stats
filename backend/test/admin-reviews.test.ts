import { body, event, SEGMENT_ID, status, USER } from './helpers';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { encodeCursor } from '../lambda/shared';
import { handler, PAGE_SIZE } from '../lambda/admin-reviews';

const db = mockClient(DynamoDBDocumentClient);
beforeEach(() => db.reset());

const ADMIN = '99999999-aaaa-bbbb-cccc-dddd00000009';
const RIDER = USER;
const OTHER_ID = '3c8f5d2e-0b9a-4f4c-a7d6-1e2f3a4b5c6d';

const list = (query: Record<string, string> = {}, sub: string | null = ADMIN) =>
  handler(event({ routeKey: 'GET /admin/reviews', queryStringParameters: query }, sub));

const review = (id = SEGMENT_ID, overrides: Record<string, unknown> = {}) => ({
  userId: RIDER,
  sk: `SEG#${id}#REVIEW`,
  queue: 'SUBMITTED',
  status: 'SUBMITTED',
  submittedAt: 1_794_070_000_000,
  syncedAt: 1_794_070_000_000,
  ...overrides,
});
const segmentItem = (overrides: Record<string, unknown> = {}) => ({
  userId: RIDER,
  sk: `SEG#${SEGMENT_ID}`,
  name: 'Bayview climb',
  path: '_p~iF~ps|U',
  distanceMeters: 1_240,
  sport: 'ride',
  createdAt: 1,
  updatedAt: 2,
  deletedAt: null,
  syncedAt: 3,
  ...overrides,
});

describe('GET /admin/reviews', () => {
  test('lists waiting reviews across riders, oldest first, each with its segment read fresh', async () => {
    db.on(QueryCommand).resolves({ Items: [review(SEGMENT_ID, { possibleDuplicateOf: 'v-1', decidedBy: 'x' })] });
    db.on(GetCommand).resolves({ Item: segmentItem({ secret: 'x' }) });
    const result = await list();

    expect(status(result)).toBe(200);
    expect(db.commandCalls(QueryCommand)[0].args[0].input).toMatchObject({
      TableName: 'test-segments',
      IndexName: 'reviewQueue',
      KeyConditionExpression: '#queue = :submitted',
      ExpressionAttributeValues: { ':submitted': 'SUBMITTED' },
      ScanIndexForward: true,
      Limit: PAGE_SIZE,
    });
    expect(db.commandCalls(QueryCommand)[0].args[0].input.ExclusiveStartKey).toBeUndefined();
    expect(db.commandCalls(GetCommand)[0].args[0].input).toEqual({
      TableName: 'test-segments',
      Key: { userId: RIDER, sk: `SEG#${SEGMENT_ID}` },
      ConsistentRead: true,
    });
    // Only the listed fields: no table keys, queue marker, status, syncedAt, admin-only fields
    // or path (the segment has one; the reply never carries it).
    expect(body(result)).toEqual({
      items: [
        {
          userId: RIDER, segmentId: SEGMENT_ID, name: 'Bayview climb', distanceMeters: 1_240,
          sport: 'ride', createdAt: 1, updatedAt: 2, deletedAt: null, submittedAt: 1_794_070_000_000, possibleDuplicateOf: 'v-1',
        },
      ],
      nextCursor: null,
    });
  });

  test("keeps the queue's order even when the segment reads finish out of order", async () => {
    db.on(QueryCommand).resolves({ Items: [review(SEGMENT_ID), review(OTHER_ID)] });
    db.on(GetCommand, { Key: { userId: RIDER, sk: `SEG#${SEGMENT_ID}` } }).callsFake(
      () => new Promise((resolve) => setTimeout(() => resolve({ Item: segmentItem({ name: 'first' }) }), 20)),
    );
    db.on(GetCommand, { Key: { userId: RIDER, sk: `SEG#${OTHER_ID}` } }).resolves({
      Item: segmentItem({ sk: `SEG#${OTHER_ID}`, name: 'second' }),
    });

    const items = body(await list()).items;
    expect(items.map((i: { segmentId: string; name: string }) => [i.segmentId, i.name])).toEqual([
      [SEGMENT_ID, 'first'],
      [OTHER_ID, 'second'],
    ]);
  });

  test('lists a segment deleted while waiting, and skips a review whose segment is gone', async () => {
    db.on(QueryCommand).resolves({ Items: [review(SEGMENT_ID), review(OTHER_ID)] });
    db.on(GetCommand, { Key: { userId: RIDER, sk: `SEG#${SEGMENT_ID}` } }).resolves({ Item: segmentItem({ deletedAt: 5 }) });
    db.on(GetCommand, { Key: { userId: RIDER, sk: `SEG#${OTHER_ID}` } }).resolves({});

    const items = body(await list()).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ segmentId: SEGMENT_ID, deletedAt: 5 });
  });

  test('sends each name cleaned, as it would be published, and lists one with nothing left as empty', async () => {
    db.on(QueryCommand).resolves({ Items: [review(SEGMENT_ID), review(OTHER_ID)] });
    db.on(GetCommand, { Key: { userId: RIDER, sk: `SEG#${SEGMENT_ID}` } }).resolves({ Item: segmentItem({ name: 'Bay\u202Eview\tclimb\u200B' }) });
    db.on(GetCommand, { Key: { userId: RIDER, sk: `SEG#${OTHER_ID}` } }).resolves({ Item: segmentItem({ sk: `SEG#${OTHER_ID}`, name: '\u200B\u2066' }) });

    expect(body(await list()).items.map((i: { name: string }) => i.name)).toEqual(['Bayview climb', '']);
  });

  test('drops queue entries that are visibly not waiting or oddly shaped', async () => {
    db.on(QueryCommand).resolves({
      Items: [
        review(SEGMENT_ID, { status: 'PUBLIC' }),
        review(SEGMENT_ID, { submittedAt: 'soon' }),
        review(SEGMENT_ID, { sk: `SEG#${SEGMENT_ID}` }),
        review(SEGMENT_ID, { userId: undefined }),
      ],
    });
    expect(body(await list()).items).toEqual([]);
    expect(db.commandCalls(GetCommand)).toHaveLength(0);
  });

  test("pages with a cursor, rebuilt from the key's four fields, from any rider's listing", async () => {
    const lastKey = { queue: 'SUBMITTED', submittedAt: 7, userId: 'another-rider', sk: `SEG#${OTHER_ID}#REVIEW` };
    // A short (here empty) page can still have more after it.
    db.on(QueryCommand).resolves({ Items: [], LastEvaluatedKey: lastKey });
    const first = body(await list());
    expect(first).toEqual({ items: [], nextCursor: encodeCursor(lastKey) });

    await list({ cursor: encodeCursor({ ...lastKey, extra: 'x' }) });
    expect(db.commandCalls(QueryCommand)[1].args[0].input.ExclusiveStartKey).toEqual(lastKey);
  });

  test.each([
    ['garbage', 'not-a-cursor'],
    ['another queue', encodeCursor({ queue: 'PUBLIC', submittedAt: 1, userId: RIDER, sk: `SEG#${SEGMENT_ID}#REVIEW` })],
    ['a bad time', encodeCursor({ queue: 'SUBMITTED', submittedAt: 1.5, userId: RIDER, sk: `SEG#${SEGMENT_ID}#REVIEW` })],
    ['no user', encodeCursor({ queue: 'SUBMITTED', submittedAt: 1, userId: '', sk: `SEG#${SEGMENT_ID}#REVIEW` })],
    ['a segment key', encodeCursor({ queue: 'SUBMITTED', submittedAt: 1, userId: RIDER, sk: `SEG#${SEGMENT_ID}` })],
  ])('refuses a cursor with %s', async (_, cursor) => {
    expect(status(await list({ cursor }))).toBe(400);
    expect(db.commandCalls(QueryCommand)).toHaveLength(0);
  });

  test('every reply, errors included, is marked not to be stored', async () => {
    db.on(QueryCommand).resolves({ Items: [] });
    const unknownRoute = await handler(event({ routeKey: 'POST /admin/reviews' }, ADMIN));
    for (const result of [await list(), await list({ cursor: 'x' }), await list({}, null), unknownRoute]) {
      expect((result as { headers: Record<string, string> }).headers['cache-control']).toBe('no-store');
    }
  });

  test('a missing user is 401 and an unknown route 404', async () => {
    expect(status(await list({}, null))).toBe(401);
    expect(status(await handler(event({ routeKey: 'POST /admin/reviews' }, ADMIN)))).toBe(404);
    expect(db.calls()).toHaveLength(0);
  });

  test('no reply is ever 403 (the admin site would turn it into its 404 page)', async () => {
    db.on(QueryCommand).resolves({ Items: [review()] });
    db.on(GetCommand).resolves({});
    const results = [
      await list(),
      await list({ cursor: 'not-a-cursor' }),
      await list({}, null),
      await handler(event({ routeKey: 'GET /admin/other' }, ADMIN)),
      await handler(event({ routeKey: 'POST /admin/reviews' }, null)),
    ];
    for (const result of results) expect(status(result)).not.toBe(403);
  });

  test('only ever reads', async () => {
    db.on(QueryCommand).resolves({ Items: [review()] });
    db.on(GetCommand).resolves({ Item: segmentItem() });
    await list();
    const sent = db.calls().map((c) => c.args[0].constructor.name);
    expect(new Set(sent)).toEqual(new Set(['QueryCommand', 'GetCommand']));
  });
});
