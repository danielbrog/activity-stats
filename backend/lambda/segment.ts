import { ACTIVITY_TYPES } from './shared';

/**
 * A personal segment as the app sends it: the rider-owned fields only (see
 * docs/database/segments.md). Review fields (status and so on) are never accepted from the
 * phone; only the server's review routes write them. Raw units: metres, epoch ms.
 */
export interface SegmentBody {
  name: string;
  path: string;
  distanceMeters: number;
  sport: (typeof ACTIVITY_TYPES)[number];
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export const MAX_NAME_LENGTH = 60;
/** An encoded line this long is thousands of points: far more than any real segment. */
export const MAX_PATH_LENGTH = 50_000;
export const MIN_DISTANCE_METERS = 100;
export const MAX_DISTANCE_METERS = 100_000;

/** Google's encoded polyline uses only the characters from '?' (63) to '~' (126). */
const POLYLINE = /^[\x3F-\x7E]+$/;

// Name cleaning (see docs/database/segments.md, "Names"). The admin site's `cleanText` uses the
// same rules; testdata/names.json holds the cases both must pass.
// Line breaks and tabs become one space.
const NAME_BREAKS = /[\t\n\v\f\r\p{Zl}\p{Zp}]+/gu;
// Control and format characters (direction overrides, zero-width ones) and lone surrogates go,
// except the zero-width joiner, which emoji such as 🚴\u200D♂\uFE0F are built with.
const NAME_HIDDEN = /(?!\u200D)[\p{Cc}\p{Cf}\p{Cs}]/gu;
// Runs of combining marks (stacked "Zalgo" text) are cut to three; a joiner counts as part of a
// run, so one can't split a run to get past the cap.
const NAME_STACKED_MARKS = /([\p{M}\u200D]{3})[\p{M}\u200D]+/gu;

/**
 * A segment name as admins see it and as it is published: the rider's stored name is kept as
 * typed, and this is applied wherever the name leaves for the queue or the public catalogue.
 * Empty when nothing is left, or when the name isn't text.
 */
export function cleanName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(NAME_BREAKS, ' ').replace(NAME_HIDDEN, '').replace(NAME_STACKED_MARKS, '$1').trim();
}

/** The sort keys of a segment's item and of its review item, in the Segments table. */
const SEG_PREFIX = 'SEG#';
export const REVIEW_SUFFIX = '#REVIEW';
export const segmentKey = (id: string) => `${SEG_PREFIX}${id}`;
export const reviewKey = (id: string) => `${segmentKey(id)}${REVIEW_SUFFIX}`;
/** Exactly `SEG#<id>` or `SEG#<id>#REVIEW`, with an id as `pathIdOf` allows. */
const SORT_KEY = /^SEG#([A-Za-z0-9-]{1,64})(#REVIEW)?$/;

/** The segment id in a review item's sort key (`SEG#<id>#REVIEW`), or null for any other shape. */
export function reviewSegmentIdOf(sk: unknown): string | null {
  const match = typeof sk === 'string' ? SORT_KEY.exec(sk) : null;
  return match && match[2] ? match[1] : null;
}

/** What a phone gets of each item type: an allow-list, so nothing server-only leaks. */
const SEGMENT_FIELDS = ['name', 'path', 'distanceMeters', 'sport', 'createdAt', 'updatedAt', 'deletedAt', 'syncedAt'] as const;
const REVIEW_FIELDS = ['status', 'submittedAt', 'decidedAt', 'reviewNote', 'verifiedSegmentId', 'syncedAt'] as const;

/** A phone's clock can be off, but not by more than this: a time further ahead is refused. */
export const MAX_CLOCK_AHEAD_MS = 24 * 60 * 60 * 1000;

type Result = { ok: true; value: SegmentBody } | { ok: false; message: string };

const isTime = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
/**
 * A time no further ahead than [MAX_CLOCK_AHEAD_MS]: a phone with a wildly wrong clock could
 * otherwise stamp a year far ahead, and every honest edit after it would be "older" forever.
 */
const isRecentTime = (v: unknown, now: number): v is number => isTime(v) && v <= now + MAX_CLOCK_AHEAD_MS;

/**
 * Checks a request body field by field and keeps only the rider's fields, so nothing extra
 * (a userId, a status, a verified id) can be slipped into the stored item.
 */
export function parseSegment(body: string | undefined, isBase64Encoded = false, now = Date.now()): Result {
  if (!body) return { ok: false, message: 'Missing body' };
  let data: Record<string, unknown>;
  try {
    const text = isBase64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, message: 'Body must be a JSON object' };
    }
    data = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, message: 'Body is not valid JSON' };
  }

  const bad = (field: string) => ({ ok: false as const, message: `Invalid ${field}` });
  const { name, path, distanceMeters, sport, createdAt, updatedAt, deletedAt } = data;

  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (trimmedName.length === 0 || trimmedName.length > MAX_NAME_LENGTH) return bad('name');
  if (typeof path !== 'string' || path.length > MAX_PATH_LENGTH || !POLYLINE.test(path)) return bad('path');
  if (
    typeof distanceMeters !== 'number' ||
    !Number.isFinite(distanceMeters) ||
    distanceMeters < MIN_DISTANCE_METERS ||
    distanceMeters > MAX_DISTANCE_METERS
  ) {
    return bad('distanceMeters');
  }
  if (typeof sport !== 'string' || !(ACTIVITY_TYPES as readonly string[]).includes(sport)) return bad('sport');
  if (!isRecentTime(createdAt, now)) return bad('createdAt');
  if (!isRecentTime(updatedAt, now) || updatedAt === 0) return bad('updatedAt');
  if (deletedAt !== null && deletedAt !== undefined && !isTime(deletedAt)) return bad('deletedAt');

  return {
    ok: true,
    value: {
      name: trimmedName,
      path,
      distanceMeters,
      sport: sport as SegmentBody['sport'],
      createdAt,
      updatedAt,
      deletedAt: (deletedAt as number | null | undefined) ?? null,
    },
  };
}

/**
 * A Segments item as the app sees it, labelled by kind: `{ kind: 'segment', id, …fields }` or
 * `{ kind: 'review', segmentId, …fields }`. Only the listed fields are sent, so the table keys,
 * the review queue marker and server-only fields (like which admin decided) never are. Null for
 * a sort key of any other shape.
 */
export function segmentItemToApi(item: Record<string, unknown>): Record<string, unknown> | null {
  const match = typeof item.sk === 'string' ? SORT_KEY.exec(item.sk) : null;
  if (!match) return null;
  const pick = (fields: readonly string[]) =>
    Object.fromEntries(fields.filter((f) => f in item).map((f) => [f, item[f]]));
  return match[2]
    ? { kind: 'review', segmentId: match[1], ...pick(REVIEW_FIELDS) }
    : { kind: 'segment', id: match[1], ...pick(SEGMENT_FIELDS) };
}
