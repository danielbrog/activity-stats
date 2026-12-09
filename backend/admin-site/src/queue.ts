/**
 * The review queue: reads `GET /admin/reviews` page by page and turns each item into what the
 * table shows. Like auth.ts it touches nothing of the page, so jest tests it (a build test
 * checks). Rider text is cleaned here and only ever put in with textContent.
 */
import { isExpired, Tokens } from './auth';

/** A backstop for a cursor that never ends: 500 reviews. */
export const MAX_PAGES = 20;
export const TIMEOUT_MS = 15_000;
export const NAME_MAX = 60;
export const SPORT_MAX = 20;
/** 9999-12-31T23:59:59.999Z, the last time toISOString writes as a four-digit year. */
const LAST_TIME = 253_402_300_799_999;

/** Shown for a name the server sent empty: nothing was left after cleaning. */
export const UNREADABLE_NAME = '(unreadable name)';

/**
 * The fields approve and reject send back, exactly as the server sent them (never the display
 * text): approve is refused unless they still match the segment. `updatedAt` is null when the
 * reply's wasn't a usable time; such a row can only be rejected.
 */
export interface Seen {
  submittedAt: number;
  updatedAt: number | null;
  name: string;
  distanceMeters: number;
}

/** One waiting segment as the table shows it. The ids are kept for approve and reject, never shown. */
export interface QueueItem {
  userId: string;
  segmentId: string;
  /** Cleaned for display, or [UNREADABLE_NAME]. */
  name: string;
  sport: string;
  /** "850 m" or "12.3 km". */
  distance: string;
  /** UTC, "YYYY-MM-DD HH:mm". */
  submitted: string;
  deleted: boolean;
  possibleDuplicate: boolean;
  seen: Seen;
}

export interface QueuePage {
  items: QueueItem[];
  /** Items left out because a field was missing or odd. */
  skipped: number;
  nextCursor: string | null;
}

export type FailureKind = 'expired' | 'request' | 'missing' | 'server' | 'network' | 'reply' | 'other';

/** Why a load failed, with a fixed message: never text from the reply. */
export interface QueueFailure {
  kind: FailureKind;
  message: string;
}

const MESSAGES: Record<Exclude<FailureKind, 'other'>, string> = {
  expired: 'Your session ended. Sign in again.',
  request: 'The server refused the request. Reload the page.',
  // CloudFront turns a 403 into its own 404 page, so both read the same.
  missing: 'Not available at this address.',
  server: 'Server problem. Try again in a moment.',
  network: "Couldn't reach the server.",
  reply: 'Unexpected reply.',
};

const failure = (kind: Exclude<FailureKind, 'other'>): QueueFailure => ({ kind, message: MESSAGES[kind] });

/** The failure for a status other than 200. The only variable text is the status number. */
export function failureOfStatus(status: number): QueueFailure {
  if (status === 401) return failure('expired');
  if (status === 400) return failure('request');
  if (status === 403 || status === 404) return failure('missing');
  if (status >= 500 && status <= 599) return failure('server');
  return { kind: 'other', message: `Unexpected reply (HTTP ${status}).` };
}

// The server's `cleanName` rules (lambda/segment.ts); testdata/names.json holds the cases both
// must pass. Line breaks and tabs become one space; other control and format characters
// (direction overrides, zero-width ones) and lone surrogates go, so a name can't reorder or fake
// the text around it. The zero-width joiner stays: emoji are built with it.
const BREAKS = /[\t\n\v\f\r\p{Zl}\p{Zp}]+/gu;
const HIDDEN = /(?!\u200D)[\p{Cc}\p{Cf}\p{Cs}]/gu;
// Latin, Vietnamese and most scripts need at most two or three marks in a row; longer runs
// (stacked "Zalgo" text) are cut to three, a joiner counting as part of a run. This can trim
// rare Tibetan or fully pointed Hebrew.
const STACKED_MARKS = /([\p{M}\u200D]{3})[\p{M}\u200D]+/gu;

/** Rider text cleaned for display and cut to `max` characters, or null if nothing is left. */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(BREAKS, ' ').replace(HIDDEN, '').replace(STACKED_MARKS, '$1');
  const chars = [...cleaned.trim()];
  if (chars.length === 0) return null;
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

export function formatDistance(meters: number): string {
  const rounded = Math.round(meters);
  return rounded < 1000 ? `${rounded} m` : `${(meters / 1000).toFixed(1)} km`;
}

export function formatSubmitted(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 16).replace('T', ' ');
}

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '';

function parseItem(raw: unknown): QueueItem {
  const item = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const { userId, segmentId, name, distanceMeters, submittedAt, updatedAt } = item;
  if (
    !isId(userId) ||
    !isId(segmentId) ||
    typeof name !== 'string' ||
    typeof distanceMeters !== 'number' ||
    !Number.isFinite(distanceMeters) ||
    distanceMeters <= 0 ||
    typeof submittedAt !== 'number' ||
    !Number.isSafeInteger(submittedAt) ||
    submittedAt <= 0 ||
    submittedAt > LAST_TIME
  ) {
    throw new Error('Not an item');
  }
  return {
    userId,
    segmentId,
    // A name with nothing left after cleaning is still listed, so it can be rejected.
    name: cleanText(name, NAME_MAX) ?? UNREADABLE_NAME,
    sport: cleanText(item.sport, SPORT_MAX) ?? '—',
    distance: formatDistance(distanceMeters),
    submitted: formatSubmitted(submittedAt),
    deleted: typeof item.deletedAt === 'number',
    possibleDuplicate: isId(item.possibleDuplicateOf),
    seen: {
      submittedAt,
      updatedAt: Number.isSafeInteger(updatedAt) && (updatedAt as number) > 0 ? (updatedAt as number) : null,
      name,
      distanceMeters,
    },
  };
}

/** One page of the reply. Throws if the page is malformed; an odd item is only counted. */
export function parseQueuePage(body: unknown): QueuePage {
  const page = body as Record<string, unknown> | null;
  const items = page?.items;
  const nextCursor = page?.nextCursor;
  if (!Array.isArray(items)) throw new Error('No items');
  if (nextCursor !== null && !isId(nextCursor)) throw new Error('Bad cursor');
  const parsed: QueueItem[] = [];
  let skipped = 0;
  for (const raw of items) {
    try {
      parsed.push(parseItem(raw));
    } catch {
      skipped++;
    }
  }
  return { items: parsed, skipped, nextCursor };
}

/** One page's request: the cursor only in the query, the access token only in a header. */
export function queueRequest(cursor: string | null, accessToken: string): { url: string; headers: Record<string, string> } {
  const query = cursor === null ? '' : `?${new URLSearchParams({ cursor })}`;
  return { url: `/admin/reviews${query}`, headers: { Authorization: `Bearer ${accessToken}` } };
}

export interface PageRequest {
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal;
}

/** The part of the browser's Response the queue reads. */
export interface PageResponse {
  status: number;
  json(): Promise<unknown>;
}

/** What a page request is sent with: never a cookie, never a cached copy, never a redirect. */
export interface SendInit {
  headers: Record<string, string>;
  signal: AbortSignal;
  cache: 'no-store';
  credentials: 'omit';
  redirect: 'error';
}

/** The page's request function (the browser's own one fits this type). */
export type Send = (url: string, init: SendInit) => Promise<PageResponse>;

/** loadQueue's page reader, made from the page's request function. */
export function fetchPageWith(send: Send): (request: PageRequest) => Promise<PageResponse> {
  return ({ url, headers, signal }) =>
    send(url, { headers, signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
}

export type QueueResult =
  | { ok: true; items: QueueItem[]; skipped: number; truncated: boolean }
  | { ok: false; failure: QueueFailure };

/**
 * Reads the whole queue: follows nextCursor until it is null (a page can be short or empty
 * before that), up to `maxPages`. Checks the token before every page. Any failure drops the
 * rows read so far.
 */
export async function loadQueue(options: {
  fetchPage: (request: PageRequest) => Promise<PageResponse>;
  tokens: Tokens;
  now: () => number;
  maxPages?: number;
}): Promise<QueueResult> {
  const { fetchPage, tokens, now, maxPages = MAX_PAGES } = options;
  const fail = (result: QueueFailure): QueueResult => ({ ok: false, failure: result });
  // Keyed by rider and segment: a withdraw and resubmit while paging can list one twice.
  const items = new Map<string, QueueItem>();
  let skipped = 0;
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    if (isExpired(tokens.expiresAt, now())) return fail(failure('expired'));
    let response: PageResponse;
    try {
      response = await fetchPage({ ...queueRequest(cursor, tokens.accessToken), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      return fail(failure('network'));
    }
    if (response.status !== 200) return fail(failureOfStatus(response.status));
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      // Not JSON is a bad reply; a body cut off or timed out never reached us.
      return fail(failure(error instanceof SyntaxError ? 'reply' : 'network'));
    }
    let parsed: QueuePage;
    try {
      parsed = parseQueuePage(body);
    } catch {
      return fail(failure('reply'));
    }
    for (const item of parsed.items) items.set(`${item.userId}/${item.segmentId}`, item);
    skipped += parsed.skipped;
    cursor = parsed.nextCursor;
    if (cursor === null) return { ok: true, items: [...items.values()], skipped, truncated: false };
  }
  return { ok: true, items: [...items.values()], skipped, truncated: true };
}

/**
 * The heading and notes over the table. A load cut short by the page cap never says the queue
 * is empty, and neither does one that left items out.
 */
export function queueSummary(
  count: number,
  truncated: boolean,
  skipped: number,
): { heading: string; notes: string[]; showTable: boolean } {
  const notes: string[] = [];
  if (count === 0 && truncated) notes.push('More are waiting; none loaded yet. Refresh.');
  else if (count === 0 && skipped === 0) notes.push('Nothing is waiting for review.');
  if (skipped > 0) notes.push(`${skipped} ${skipped === 1 ? 'segment' : 'segments'} waiting couldn't be shown.`);
  const heading = truncated && count > 0 ? `First ${count} waiting (more exist)` : `Waiting for review (${count})`;
  return { heading, notes, showTable: count > 0 };
}

/** The table's columns. The first RIDER_TEXT_COLUMNS hold rider text. */
export const COLUMNS = ['Name', 'Sport', 'Distance', 'Submitted (UTC)', 'Notes'] as const;
export const RIDER_TEXT_COLUMNS = 2;

export function flagsText(item: QueueItem): string {
  return [item.deleted ? 'Deleted' : '', item.possibleDuplicate ? 'Possible duplicate' : ''].filter(Boolean).join(', ');
}

/** One row's cell texts, in COLUMNS order. */
export function rowCells(item: QueueItem): string[] {
  return [item.name, item.sport, item.distance, item.submitted, flagsText(item)];
}
