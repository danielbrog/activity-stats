import {
  cleanText,
  COLUMNS,
  failureOfStatus,
  fetchPageWith,
  formatDistance,
  formatSubmitted,
  loadQueue,
  MAX_PAGES,
  PageRequest,
  PageResponse,
  parseQueuePage,
  queueRequest,
  queueSummary,
  RIDER_TEXT_COLUMNS,
  rowCells,
  TIMEOUT_MS,
  UNREADABLE_NAME,
} from '../admin-site/src/queue';
import { readFileSync } from 'fs';
import { join } from 'path';

const names = JSON.parse(readFileSync(join(__dirname, '../../testdata/names.json'), 'utf8')) as {
  names: { case: string; input: string; expected: string }[];
};

describe('cleanText follows the server name rules (testdata/names.json)', () => {
  test.each(names.names.map((n) => [n.case, n.input, n.expected]))('%s', (_, input, expected) => {
    expect(cleanText(input, 60) ?? '').toBe(expected);
  });
});

const NOW = 1_800_000_000_000;
const tokens = { idToken: 'id-token', accessToken: 'access-token', expiresAt: NOW + 30 * 60_000 };

const rawItem = (overrides: Record<string, unknown> = {}) => ({
  userId: 'rider-1',
  segmentId: 'seg-1',
  name: 'Bayview climb',
  distanceMeters: 1_240,
  sport: 'ride',
  createdAt: 1,
  updatedAt: 2,
  deletedAt: null,
  submittedAt: Date.UTC(2026, 11, 8, 9, 5, 30),
  ...overrides,
});
const page = (items: unknown[], nextCursor: string | null = null) => ({ items, nextCursor });
const reply = (body: unknown, status = 200): PageResponse => ({ status, json: async () => body });

describe('parseQueuePage', () => {
  test('turns an item into what the table shows, keeping the ids', () => {
    expect(parseQueuePage(page([rawItem({ possibleDuplicateOf: 'v-1', extra: 'ignored' })]))).toEqual({
      items: [
        {
          userId: 'rider-1', segmentId: 'seg-1', name: 'Bayview climb', sport: 'ride', distance: '1.2 km',
          submitted: '2026-12-08 09:05', deleted: false, possibleDuplicate: true,
          seen: { submittedAt: Date.UTC(2026, 11, 8, 9, 5, 30), updatedAt: 2, name: 'Bayview climb', distanceMeters: 1_240 },
        },
      ],
      skipped: 0,
      nextCursor: null,
    });
  });

  test('reads the flags and tolerates missing optional fields and an unknown sport', () => {
    const [item] = parseQueuePage(page([rawItem({ deletedAt: 5, sport: 'unicycle', possibleDuplicateOf: null })])).items;
    expect(item).toMatchObject({ deleted: true, possibleDuplicate: false, sport: 'unicycle' });
    const [bare] = parseQueuePage(page([rawItem({ sport: undefined, deletedAt: undefined })])).items;
    expect(bare).toMatchObject({ deleted: false, possibleDuplicate: false, sport: '—' });
  });

  test('keeps markup in a name as plain text', () => {
    const [item] = parseQueuePage(page([rawItem({ name: '<img src=x onerror=alert(1)>' })])).items;
    expect(item.name).toBe('<img src=x onerror=alert(1)>');
  });

  test('strips direction overrides, so a name cannot fake a flag', () => {
    const [item] = parseQueuePage(page([rawItem({ name: 'Hill \u202Edeteled\u202C\u200B\u2066x\u2069\u2028' })])).items;
    expect(item.name).toBe('Hill deteledx');
  });

  test('turns tabs and line breaks into spaces, and caps name and sport', () => {
    const [item] = parseQueuePage(page([rawItem({ name: `Hill${String.fromCharCode(9)}Climb`, sport: 'x'.repeat(30) })])).items;
    expect(item).toMatchObject({ name: 'Hill Climb', sport: `${'x'.repeat(19)}…` });
    expect(parseQueuePage(page([rawItem({ name: 'n'.repeat(61) })])).items[0].name).toBe(`${'n'.repeat(59)}…`);
  });

  test('keeps the values approve sends back exactly as the server sent them', () => {
    const [item] = parseQueuePage(page([rawItem({ name: ' Hill\u200B ', distanceMeters: 1_240.5, updatedAt: 9 })])).items;
    expect(item.name).toBe('Hill');
    expect(item.seen).toEqual({ submittedAt: Date.UTC(2026, 11, 8, 9, 5, 30), updatedAt: 9, name: ' Hill\u200B ', distanceMeters: 1_240.5 });
  });

  test.each([undefined, '2', 1.5, 0, -3, NaN])('lists an item whose updatedAt is %p, with no updatedAt to send', (updatedAt) => {
    const result = parseQueuePage(page([rawItem({ updatedAt })]));
    expect(result.skipped).toBe(0);
    expect(result.items[0].seen.updatedAt).toBeNull();
  });

  test('lists a name with nothing left after cleaning as unreadable, so it can still be rejected', () => {
    for (const name of ['', ' \u202E\u200B ']) {
      const result = parseQueuePage(page([rawItem({ name })]));
      expect(result.skipped).toBe(0);
      expect(result.items[0]).toMatchObject({ name: UNREADABLE_NAME, seen: { name } });
    }
  });

  test('a sport of only hidden characters shows as a dash, and an empty duplicate id is no duplicate', () => {
    const [item] = parseQueuePage(page([rawItem({ sport: '\u200B', possibleDuplicateOf: '' })])).items;
    expect(item).toMatchObject({ sport: '—', possibleDuplicate: false });
  });

  test.each([
    ['submittedAt past what a Date holds', { submittedAt: 8.64e15 + 1 }],
    ['submittedAt past the year 9999', { submittedAt: 253_402_300_800_000 }],
    ['submittedAt negative', { submittedAt: -1 }],
    ['submittedAt NaN', { submittedAt: NaN }],
    ['submittedAt a string', { submittedAt: '2026-12-08' }],
    ['submittedAt a fraction', { submittedAt: 1.5 }],
    ['a negative distance', { distanceMeters: -5 }],
    ['an endless distance', { distanceMeters: Infinity }],
    ['no name', { name: undefined }],
    ['a name that is not text', { name: 7 }],
    ['no userId', { userId: '' }],
    ['no segmentId', { segmentId: 7 }],
  ])('leaves out and counts an item with %s', (_, overrides) => {
    const result = parseQueuePage(page([rawItem(overrides), rawItem({ segmentId: 'seg-2' })]));
    expect(result.items.map((i) => i.segmentId)).toEqual(['seg-2']);
    expect(result.skipped).toBe(1);
  });

  test('counts items that are not objects', () => {
    expect(parseQueuePage(page([null, 'x', [], 3])).skipped).toBe(4);
  });

  test.each([
    ['null', null],
    ['no items', { nextCursor: null }],
    ['items not a list', { items: {}, nextCursor: null }],
    ['an empty cursor', page([], '')],
    ['a number cursor', page([], 5 as unknown as string)],
    ['no cursor at all', { items: [] }],
  ])('refuses a page with %s', (_, body) => {
    expect(() => parseQueuePage(body)).toThrow();
  });
});

describe('cleanText and formatting', () => {
  test('cuts long text to the cap, counting characters not UTF-16 units', () => {
    expect(cleanText('a'.repeat(60), 60)).toBe('a'.repeat(60));
    expect(cleanText('a'.repeat(61), 60)).toBe(`${'a'.repeat(59)}…`);
    expect(cleanText('🚴'.repeat(25), 20)).toBe(`${'🚴'.repeat(19)}…`);
    expect(cleanText(42, 20)).toBeNull();
  });

  test('distances', () => {
    expect(formatDistance(850)).toBe('850 m');
    expect(formatDistance(999.4)).toBe('999 m');
    expect(formatDistance(999.6)).toBe('1.0 km');
    expect(formatDistance(12_345)).toBe('12.3 km');
  });

  test('times in UTC', () => {
    expect(formatSubmitted(Date.UTC(2026, 0, 2, 3, 4))).toBe('2026-01-02 03:04');
  });
});

describe('queueRequest', () => {
  test('puts the cursor only in the query and the access token only in a header', () => {
    expect(queueRequest(null, 'access-token')).toEqual({
      url: '/admin/reviews',
      headers: { Authorization: 'Bearer access-token' },
    });
    const { url } = queueRequest('a+b/c=&x', 'access-token');
    expect(url).toBe('/admin/reviews?cursor=a%2Bb%2Fc%3D%26x');
    expect(url).not.toContain('token');
  });
});

describe('failureOfStatus', () => {
  test.each([
    [401, 'expired'],
    [400, 'request'],
    [403, 'missing'],
    [404, 'missing'],
    [500, 'server'],
    [429, 'other'],
  ])('%i is %s', (status, kind) => {
    expect(failureOfStatus(status).kind).toBe(kind);
  });

  test('an unknown status shows only its number', () => {
    expect(failureOfStatus(429).message).toBe('Unexpected reply (HTTP 429).');
  });
});

describe('loadQueue', () => {
  afterEach(() => jest.restoreAllMocks());

  /** A server that answers each request with the next reply, recording what was asked. */
  const server = (...replies: (PageResponse | Error)[]) => {
    const requests: PageRequest[] = [];
    const fetchPage = jest.fn(async (request: PageRequest) => {
      requests.push(request);
      const next = replies.shift();
      if (!next) throw new Error('No more replies');
      if (next instanceof Error) throw next;
      return next;
    });
    return { fetchPage, requests };
  };
  const load = (fetchPage: (r: PageRequest) => Promise<PageResponse>, now = () => NOW, maxPages?: number) =>
    loadQueue({ fetchPage, tokens, now, maxPages });

  test('follows the cursor through short and empty pages until it is null', async () => {
    const { fetchPage, requests } = server(
      reply(page([rawItem()], 'c1')),
      reply(page([], 'c2')),
      reply(page([rawItem({ segmentId: 'seg-2' })], null)),
    );
    const result = await load(fetchPage);
    expect(result).toMatchObject({ ok: true, skipped: 0, truncated: false });
    expect(result.ok && result.items.map((i) => i.segmentId)).toEqual(['seg-1', 'seg-2']);
    expect(requests.map((r) => r.url)).toEqual(['/admin/reviews', '/admin/reviews?cursor=c1', '/admin/reviews?cursor=c2']);
    expect(requests[0].headers).toEqual({ Authorization: 'Bearer access-token' });
  });

  test('lists an item seen twice once, and adds up the skipped', async () => {
    const { fetchPage } = server(
      reply(page([rawItem(), rawItem({ name: undefined })], 'c1')),
      reply(page([rawItem({ name: 'Renamed' })], null)),
    );
    const result = await load(fetchPage);
    expect(result.ok && result.items.map((i) => i.name)).toEqual(['Renamed']);
    expect(result.ok && result.skipped).toBe(1);
  });

  test('stops at the page cap, marked truncated, even with no rows', async () => {
    const { fetchPage } = server(...Array.from({ length: MAX_PAGES + 1 }, (_, i) => reply(page([], `c${i}`))));
    expect(await load(fetchPage)).toEqual({ ok: true, items: [], skipped: 0, truncated: true });
    expect(fetchPage).toHaveBeenCalledTimes(MAX_PAGES);
  });

  test('never calls with an expired token, checking before every page', async () => {
    const { fetchPage } = server(reply(page([rawItem()], 'c1')), reply(page([], null)));
    // The token runs out while page 1 is read.
    const now = jest.fn().mockReturnValueOnce(NOW).mockReturnValue(tokens.expiresAt);
    expect(await load(fetchPage, now)).toEqual({ ok: false, failure: failureOfStatus(401) });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  test('a 401 on a later page drops the rows already read', async () => {
    const { fetchPage } = server(reply(page([rawItem()], 'c1')), reply({ error: 'Not signed in' }, 401));
    expect(await load(fetchPage)).toEqual({ ok: false, failure: failureOfStatus(401) });
  });

  test('never reads the body of a failed reply', async () => {
    const json = jest.fn();
    expect(await load(async () => ({ status: 500, json }))).toMatchObject({ ok: false, failure: { kind: 'server' } });
    expect(json).not.toHaveBeenCalled();
  });

  test('a request that throws or times out is a network failure', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    for (const error of [new TypeError('Failed to fetch'), timeout]) {
      expect(await load(server(error).fetchPage)).toMatchObject({ ok: false, failure: { kind: 'network' } });
    }
  });

  test('a body that is not JSON, or not a page, is a bad reply', async () => {
    const notJson: PageResponse = { status: 200, json: async () => JSON.parse('<html>') };
    expect(await load(server(notJson).fetchPage)).toMatchObject({ ok: false, failure: { kind: 'reply' } });
    expect(await load(server(reply({ items: 'x' })).fetchPage)).toMatchObject({ ok: false, failure: { kind: 'reply' } });
  });

  test('gives each page its own timeout', async () => {
    const spy = jest.spyOn(AbortSignal, 'timeout');
    await load(server(reply(page([], 'c1')), reply(page([], null))).fetchPage);
    expect(spy.mock.calls).toEqual([[TIMEOUT_MS], [TIMEOUT_MS]]);
  });
});

describe('queueSummary', () => {
  test.each([
    [3, false, 0, 'Waiting for review (3)', [], true],
    [0, false, 0, 'Waiting for review (0)', ['Nothing is waiting for review.'], false],
    [0, true, 0, 'Waiting for review (0)', ['More are waiting; none loaded yet. Refresh.'], false],
    [500, true, 0, 'First 500 waiting (more exist)', [], true],
    [0, false, 1, 'Waiting for review (0)', ["1 segment waiting couldn't be shown."], false],
    [2, false, 3, 'Waiting for review (2)', ["3 segments waiting couldn't be shown."], true],
    [0, true, 2, 'Waiting for review (0)', ['More are waiting; none loaded yet. Refresh.', "2 segments waiting couldn't be shown."], false],
  ])('%i rows, truncated %s, %i skipped', (count, truncated, skipped, heading, notes, showTable) => {
    expect(queueSummary(count, truncated, skipped)).toEqual({ heading, notes, showTable });
  });
});

describe('table rows', () => {
  const item = (overrides: Record<string, unknown> = {}) => parseQueuePage(page([rawItem(overrides)])).items[0];

  test.each([
    [{}, ''],
    [{ deletedAt: 5 }, 'Deleted'],
    [{ possibleDuplicateOf: 'v-1' }, 'Possible duplicate'],
    [{ deletedAt: 5, possibleDuplicateOf: 'v-1' }, 'Deleted, Possible duplicate'],
  ])('%o has notes "%s" and one cell per column', (overrides, notes) => {
    const cells = rowCells(item(overrides));
    expect(cells).toHaveLength(COLUMNS.length);
    expect(cells[COLUMNS.indexOf('Notes')]).toBe(notes);
  });

  test('puts the rider text first, as plain text', () => {
    const cells = rowCells(item({ name: '<b>x</b>', sport: 'ride' }));
    expect(cells.slice(0, RIDER_TEXT_COLUMNS)).toEqual(['<b>x</b>', 'ride']);
    expect(cells.slice(RIDER_TEXT_COLUMNS)).toEqual(['1.2 km', '2026-12-08 09:05', '']);
  });
});

describe('combining marks', () => {
  const acute = String.fromCodePoint(0x301);
  const hook = String.fromCodePoint(0x309);

  test('keeps at most three on a letter, each letter on its own', () => {
    expect(cleanText(`a${acute.repeat(20)}b`, 60)).toBe(`a${acute.repeat(3)}b`);
    expect(cleanText(`a${acute.repeat(3)}`, 60)).toBe(`a${acute.repeat(3)}`);
    expect(cleanText(`a${acute.repeat(4)}b${acute.repeat(4)}`, 60)).toBe(`a${acute.repeat(3)}b${acute.repeat(3)}`);
  });

  test('a joiner inside a run counts as part of it, so it cannot split a run past the cap', () => {
    const joiner = String.fromCodePoint(0x200d);
    expect(cleanText(`a${acute}${joiner}${acute.repeat(3)}`, 60)).toBe(`a${acute}${joiner}${acute}`);
  });

  test('leaves real accents alone, and the cap still counts code points', () => {
    const vietnamese = `Đe${String.fromCodePoint(0x302)}${acute}o Ha${hook}i Va${String.fromCodePoint(0x323)}n`;
    expect(cleanText(vietnamese, 60)).toBe(vietnamese);
    expect(cleanText(`${'a'.repeat(58)}${acute.repeat(5)}`, 60)).toBe(`${'a'.repeat(58)}${acute}…`);
  });
});

describe('fetchPageWith', () => {
  const request = { url: '/admin/reviews?cursor=c1', headers: { Authorization: 'Bearer t' }, signal: new AbortController().signal };

  test('sends exactly the request settings, and passes the reply through', async () => {
    const response = reply(page([], null));
    const send = jest.fn(async () => response);
    expect(await fetchPageWith(send)(request)).toBe(response);
    expect(send).toHaveBeenCalledWith('/admin/reviews?cursor=c1', {
      headers: { Authorization: 'Bearer t' },
      signal: request.signal,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
  });

  test('passes a failed request on, for loadQueue to report', async () => {
    await expect(fetchPageWith(async () => Promise.reject(new TypeError('offline')))(request)).rejects.toThrow('offline');
  });
});
