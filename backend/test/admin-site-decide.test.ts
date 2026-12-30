import {
  approveBlockedText,
  Call,
  canApprove,
  confirmParts,
  DecisionInit,
  decisionRequest,
  initialRow,
  nextRow,
  NOTE_MAX,
  Outcome,
  RowEvent,
  RowState,
  sendDecision,
  trimNote,
} from '../admin-site/src/decide';
import { PageResponse, parseQueuePage, QueueItem, TIMEOUT_MS } from '../admin-site/src/queue';

const NOW = 1_800_000_000_000;
const tokens = { idToken: 'id-token', accessToken: 'access-token', expiresAt: NOW + 30 * 60_000 };
const SUBMITTED_AT = Date.UTC(2026, 11, 8, 9, 5, 30);
const USER_ID = 'c1a2b3c4-0000-4000-8000-0000000000a1';
const SEGMENT_ID = 'd1a2b3c4-0000-4000-8000-0000000000b2';

/** A row as the queue parses it from the server's item. */
const itemOf = (overrides: Record<string, unknown> = {}): QueueItem =>
  parseQueuePage({
    items: [
      {
        userId: USER_ID,
        segmentId: SEGMENT_ID,
        name: 'Bayview climb',
        distanceMeters: 1_240,
        sport: 'ride',
        updatedAt: 2,
        deletedAt: null,
        submittedAt: SUBMITTED_AT,
        ...overrides,
      },
    ],
    nextCursor: null,
  }).items[0];

const APPROVE: Call = { kind: 'approve' };
const REJECT: Call = { kind: 'reject', note: 'Please pick a clearer name.' };
const reply = (status: number, body?: unknown): PageResponse & { read: jest.Mock } => {
  const read = jest.fn(async () => {
    if (body === undefined) throw new SyntaxError('not JSON');
    return body;
  });
  return { status, json: read, read };
};

describe('canApprove', () => {
  test('a row as listed can be approved', () => {
    expect(canApprove(itemOf())).toBe(true);
    expect(approveBlockedText(itemOf())).toBe('');
  });

  test.each([
    ['deleted', { deletedAt: 5 }],
    ['without a usable updatedAt', { updatedAt: undefined }],
    ['with an empty name', { name: '' }],
    ['with a name of only hidden characters', { name: '\u200B' }],
  ])('a row %s can only be rejected, without an extra message', (_, overrides) => {
    expect(canApprove(itemOf(overrides))).toBe(false);
    expect(approveBlockedText(itemOf(overrides))).toBe('');
  });

  test('a name the server sent uncleaned (rules drifted) can only be rejected, and says why', () => {
    const item = itemOf({ name: 'Bay\u202Eview' });
    expect(item.name).toBe('Bayview');
    expect(canApprove(item)).toBe(false);
    expect(approveBlockedText(item)).toMatch(/approve isn't available/);
  });

  test('has no length rule of its own: the server decides', () => {
    expect(canApprove(itemOf({ name: 'n'.repeat(60) }))).toBe(true);
  });
});

describe('trimNote', () => {
  test('trims, and refuses empty or over-long notes', () => {
    expect(trimNote('  Too vague.\n')).toBe('Too vague.');
    expect(trimNote(' \n\t ')).toBeNull();
    expect(trimNote('x'.repeat(NOTE_MAX))).toBe('x'.repeat(NOTE_MAX));
    expect(trimNote('x'.repeat(NOTE_MAX + 1))).toBeNull();
  });

  test('counts characters, not UTF-16 units', () => {
    expect(trimNote('🚴'.repeat(NOTE_MAX))).toBe('🚴'.repeat(NOTE_MAX));
  });

  test('leaves other cleaning to the server', () => {
    expect(trimNote('a\u202Eb')).toBe('a\u202Eb');
  });
});

test('confirmParts names the row as shown, the name apart so it can be isolated', () => {
  expect(confirmParts(itemOf())).toEqual(['Publish "', 'Bayview climb', '" (1.2 km)?']);
  expect(confirmParts(itemOf({ name: 'Hill\u202E' }))[1]).toBe('Hill');
});

describe('decisionRequest', () => {
  test('approve: ids in the path, the values exactly as the server listed them', () => {
    const item = itemOf({ distanceMeters: 1_240.5, updatedAt: 7 });
    const request = decisionRequest(item, APPROVE, 'access-token')!;
    expect(request.url).toBe(`/admin/reviews/${USER_ID}/${SEGMENT_ID}/approve`);
    expect(request.headers).toEqual({ Authorization: 'Bearer access-token', 'content-type': 'application/json' });
    expect(JSON.parse(request.body)).toEqual({ submittedAt: SUBMITTED_AT, updatedAt: 7, name: 'Bayview climb', distanceMeters: 1_240.5 });
  });

  test('approve sends the name as the server sent it, never the display text', () => {
    const item = itemOf({ name: ' Bay\u200Bview ' });
    expect(item.name).toBe('Bayview');
    expect(JSON.parse(decisionRequest(item, APPROVE, 't')!.body).name).toBe(' Bay\u200Bview ');
  });

  test('reject: the submission time and the note only', () => {
    const request = decisionRequest(itemOf(), REJECT, 'access-token')!;
    expect(request.url).toBe(`/admin/reviews/${USER_ID}/${SEGMENT_ID}/reject`);
    expect(JSON.parse(request.body)).toEqual({ submittedAt: SUBMITTED_AT, note: 'Please pick a clearer name.' });
  });

  test('the token is only in the header', () => {
    const request = decisionRequest(itemOf(), APPROVE, 'secret-token')!;
    expect(request.url).not.toContain('secret-token');
    expect(request.body).not.toContain('secret-token');
  });

  test.each(['..', 'a/b', '', 'x'.repeat(65), 'a?b', 'a%2Fb'])('no request for an id like %p', (id) => {
    expect(decisionRequest({ ...itemOf(), segmentId: id }, APPROVE, 't')).toBeNull();
    expect(decisionRequest({ ...itemOf(), userId: id }, APPROVE, 't')).toBeNull();
  });

  test('the same decision twice is the same request', () => {
    expect(decisionRequest(itemOf(), REJECT, 't')).toEqual(decisionRequest(itemOf(), REJECT, 't'));
  });
});

describe('sendDecision', () => {
  const run = (response: PageResponse | { throws: unknown }, call: Call = APPROVE, overrides: { now?: number; item?: QueueItem } = {}) => {
    const send = jest.fn(async (_url: string, _init: DecisionInit) => {
      if ('throws' in response) throw response.throws;
      return response;
    });
    const outcome = sendDecision({ send, tokens, now: () => overrides.now ?? NOW, item: overrides.item ?? itemOf(), call });
    return { send, outcome };
  };

  test('posts with exactly this init: no cookie, no cache, no redirect, a 15 s timeout', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const { send, outcome } = run(reply(200, { status: 'PUBLIC' }));
    expect(await outcome).toEqual({ kind: 'done' });
    const [url, init] = send.mock.calls[0];
    expect(url).toBe(`/admin/reviews/${USER_ID}/${SEGMENT_ID}/approve`);
    expect(Object.keys(init).sort()).toEqual(['body', 'cache', 'credentials', 'headers', 'method', 'redirect', 'signal']);
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error' });
    expect(timeout).toHaveBeenCalledWith(TIMEOUT_MS);
    timeout.mockRestore();
  });

  test('never sends with an expired token', async () => {
    const { send, outcome } = run(reply(200, { status: 'PUBLIC' }), APPROVE, { now: tokens.expiresAt });
    expect(await outcome).toMatchObject({ kind: 'failed', failure: { kind: 'expired' }, ambiguous: false });
    expect(send).not.toHaveBeenCalled();
  });

  test('never sends for a bad id', async () => {
    const { send, outcome } = run(reply(200, { status: 'PUBLIC' }), APPROVE, { item: { ...itemOf(), userId: '../x' } });
    expect(await outcome).toMatchObject({ kind: 'failed', failure: { kind: 'request' } });
    expect(send).not.toHaveBeenCalled();
  });

  test.each([
    ['approve', APPROVE, { status: 'PUBLIC' }],
    ['reject', REJECT, { status: 'REJECTED' }],
  ] as const)('a 200 for %s with its status is done', async (_, call, body) => {
    expect(await run(reply(200, body), call).outcome).toEqual({ kind: 'done' });
  });

  test.each([
    ['the other status', { status: 'REJECTED' }],
    ['no status', {}],
    ['not an object', ['PUBLIC']],
    ['not JSON', undefined],
  ])('a 200 with %s may still have gone through', async (_, body) => {
    const outcome = await run(reply(200, body)).outcome;
    expect(outcome).toMatchObject({ kind: 'failed', ambiguous: true });
    expect((outcome as { failure: { message: string } }).failure.message).toMatch(/may still have gone through/);
  });

  test.each([
    [{ reason: 'submission_changed' }, 'The rider withdrew or resubmitted this. Refresh.'],
    [{ reason: 'review_not_waiting', current: { reviewStatus: 'PUBLIC' } }, 'Already approved.'],
    [{ reason: 'review_not_waiting', current: { reviewStatus: 'REJECTED' } }, 'Already rejected. The rider sees the note from the first rejection.'],
    [{ reason: 'review_not_waiting', current: { reviewStatus: 'PRIVATE' } }, 'No longer waiting. Refresh.'],
    [{ reason: 'review_not_waiting' }, 'No longer waiting. Refresh.'],
    [{ reason: 'segment_deleted' }, 'The rider deleted this segment. Refresh; it can still be rejected.'],
    [{ reason: 'segment_changed', current: { name: '<b>x</b>' } }, 'The rider changed this segment. Refresh and check it again.'],
    [{ reason: 'something_new', error: '<b>server text</b>' }, 'Changed since the list loaded. Refresh.'],
    ['not an object', 'Changed since the list loaded. Refresh.'],
    [undefined, 'Changed since the list loaded. Refresh.'],
  ])('a 409 %p is stale with fixed text', async (body, message) => {
    expect(await run(reply(409, body)).outcome).toEqual({ kind: 'stale', message });
  });

  test('a 410 is stale, without reading the body', async () => {
    const response = reply(410, { error: 'x' });
    expect(await run(response).outcome).toEqual({ kind: 'stale', message: 'This review or segment is gone. Refresh.' });
    expect(response.read).not.toHaveBeenCalled();
  });

  test.each([
    [{ error: 'This line is too short.', reason: 'path_too_short' }, 'This line is too short.'],
    [{ error: '  <img src=x onerror=alert(1)>  ' }, '<img src=x onerror=alert(1)>'],
    [{ error: 'x'.repeat(NOTE_MAX + 1) }, null],
    [{ error: 7 }, null],
    [{}, null],
    [undefined, null],
  ])('a 422 %p is unfileable, its error kept as note text', async (body, prefill) => {
    expect(await run(reply(422, body)).outcome).toEqual({ kind: 'unfileable', prefill });
  });

  test.each([
    [401, APPROVE, 'expired', false],
    [400, APPROVE, 'request', false],
    [403, APPROVE, 'missing', false],
    [404, APPROVE, 'missing', false],
    [503, APPROVE, 'server', false],
    [500, APPROVE, 'server', true],
    [504, REJECT, 'server', true],
    [429, APPROVE, 'other', true],
  ] as const)('a %d is a failure (%s call): %s, ambiguous %p', async (status, call, kind, ambiguous) => {
    const response = reply(status, { error: 'x' });
    expect(await run(response, call).outcome).toMatchObject({ kind: 'failed', failure: { kind }, ambiguous });
    expect(response.read).not.toHaveBeenCalled();
  });

  test('a 422 on reject is only an unexpected status, never a prefill over the typed note', async () => {
    const response = reply(422, { error: 'This line is too short.' });
    expect(await run(response, REJECT).outcome).toMatchObject({ kind: 'failed', failure: { kind: 'other' }, ambiguous: false });
    expect(response.read).not.toHaveBeenCalled();
  });

  test('a 400 on reject says the note was not accepted', async () => {
    expect(await run(reply(400), REJECT).outcome).toEqual({
      kind: 'failed',
      failure: { kind: 'request', message: "The note wasn't accepted. Write it in plain words." },
      ambiguous: false,
    });
  });

  test.each([new TypeError('Failed to fetch'), new DOMException('timed out', 'TimeoutError')])('%p may still have gone through', async (error) => {
    expect(await run({ throws: error }).outcome).toMatchObject({ kind: 'failed', failure: { kind: 'network' }, ambiguous: true });
  });
});

describe('nextRow', () => {
  const idle = initialRow(itemOf());
  const apply = (state: RowState, ...events: RowEvent[]) => events.reduce(nextRow, state);
  const sendApprove: RowEvent = { kind: 'send', call: APPROVE };
  const sendReject: RowEvent = { kind: 'send', call: REJECT };
  const outcome = (o: Outcome, call: Call = APPROVE): RowEvent => ({ kind: 'outcome', outcome: o, call });
  const failed = (ambiguous: boolean): Outcome => ({ kind: 'failed', failure: { kind: 'network', message: 'm' }, ambiguous });

  test('starts idle, Approve offered only when allowed', () => {
    expect(idle).toMatchObject({ phase: 'idle', approveAllowed: true, noteLocked: false, message: '' });
    expect(initialRow(itemOf({ deletedAt: 5 })).approveAllowed).toBe(false);
    expect(nextRow(initialRow(itemOf({ deletedAt: 5 })), { kind: 'approve' }).phase).toBe('idle');
  });

  test('Confirm does nothing until armed', () => {
    const confirm = apply(idle, { kind: 'approve' });
    expect(confirm).toMatchObject({ phase: 'confirm', armed: false });
    expect(nextRow(confirm, sendApprove)).toBe(confirm);
    expect(apply(confirm, { kind: 'armed' }, sendApprove)).toMatchObject({ phase: 'busy', message: 'Approving…' });
  });

  test('armed outside the confirm step does nothing', () => {
    expect(nextRow(idle, { kind: 'armed' })).toBe(idle);
  });

  test('cancel goes back to idle from confirm or reject', () => {
    expect(apply(idle, { kind: 'approve' }, { kind: 'cancel' })).toMatchObject({ phase: 'idle', armed: false });
    expect(apply(idle, { kind: 'rejectOpen' }, { kind: 'cancel' })).toMatchObject({ phase: 'idle' });
  });

  test('a reject needs the panel open; a bad note keeps it open with a message', () => {
    expect(nextRow(idle, sendReject)).toBe(idle);
    const panel = apply(idle, { kind: 'rejectOpen' }, { kind: 'badNote' });
    expect(panel).toMatchObject({ phase: 'reject', message: expect.stringMatching(/Write a note/) });
    expect(nextRow(panel, sendReject)).toMatchObject({ phase: 'busy', message: 'Rejecting…' });
  });

  test('while busy, every tap is ignored', () => {
    const busy = apply(idle, { kind: 'approve' }, { kind: 'armed' }, sendApprove);
    for (const event of [sendApprove, sendReject, { kind: 'cancel' }, { kind: 'approve' }, { kind: 'rejectOpen' }] as RowEvent[]) {
      expect(nextRow(busy, event)).toBe(busy);
    }
  });

  test('an outcome only counts while busy', () => {
    expect(nextRow(idle, outcome({ kind: 'done' }))).toBe(idle);
  });

  test.each([
    [APPROVE, 'Approved.'],
    [REJECT, 'Rejected.'],
  ] as const)('done is final, with the lag hint', (call, text) => {
    const start = call.kind === 'approve' ? apply(idle, { kind: 'approve' }, { kind: 'armed' }) : apply(idle, { kind: 'rejectOpen' });
    const done = apply(start, { kind: 'send', call }, outcome({ kind: 'done' }, call));
    expect(done).toMatchObject({ phase: 'done', message: `${text} A Refresh may still list it for a moment.` });
    expect(apply(done, { kind: 'approve' }, { kind: 'rejectOpen' })).toBe(done);
  });

  test('stale locks the row', () => {
    const busy = apply(idle, { kind: 'approve' }, { kind: 'armed' }, sendApprove);
    const stale = nextRow(busy, outcome({ kind: 'stale', message: 'Already approved.' }));
    expect(stale).toMatchObject({ phase: 'stale', message: 'Already approved.' });
    expect(apply(stale, { kind: 'approve' }, { kind: 'rejectOpen' })).toBe(stale);
  });

  test('unfileable: no more Approve, the reject panel opens with the prefill once', () => {
    const busy = apply(idle, { kind: 'approve' }, { kind: 'armed' }, sendApprove);
    const panel = nextRow(busy, outcome({ kind: 'unfileable', prefill: 'This line is too short.' }));
    expect(panel).toMatchObject({ phase: 'reject', approveAllowed: false, prefill: 'This line is too short.' });
    expect(nextRow(panel, { kind: 'badNote' }).prefill).toBeNull();
    expect(apply(panel, { kind: 'cancel' }, { kind: 'approve' }).phase).toBe('idle');
  });

  test('a failed approve goes back to an armed Confirm with the message', () => {
    const busy = apply(idle, { kind: 'approve' }, { kind: 'armed' }, sendApprove);
    expect(nextRow(busy, outcome(failed(true)))).toMatchObject({ phase: 'confirm', armed: true, message: 'm', noteLocked: false });
  });

  test('a reject that may have gone through locks the note; one that surely did not leaves it', () => {
    const busy = apply(idle, { kind: 'rejectOpen' }, sendReject);
    expect(nextRow(busy, outcome(failed(true), REJECT))).toMatchObject({ phase: 'reject', noteLocked: true });
    expect(nextRow(busy, outcome(failed(false), REJECT))).toMatchObject({ phase: 'reject', noteLocked: false });
    const locked = nextRow(busy, outcome(failed(true), REJECT));
    const retried = apply(locked, { kind: 'cancel' }, { kind: 'rejectOpen' }, sendReject, outcome(failed(false), REJECT));
    expect(retried.noteLocked).toBe(true);
  });
});
