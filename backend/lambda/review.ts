/**
 * What an admin's approve or reject does with a review, decided from the items as read: pure
 * functions, no AWS calls, so the routes (and a transaction that failed its conditions) all go
 * through the same rules. See docs/database/segments.md, "Approve and reject replies".
 *
 * Each takes what the admin saw on the queue page (`seen`), so a review the rider withdrew and
 * resubmitted, or a segment edited meanwhile, is refused rather than decided unseen.
 */

import { cleanName } from './segment';

/** Why a decision is refused; the admin site shows its own text for each. */
export type RefuseReason =
  | 'review_missing'
  | 'submission_changed'
  | 'review_not_waiting'
  | 'segment_missing'
  | 'segment_deleted'
  | 'segment_changed';

export type Refusal = { kind: 'refuse'; status: 409 | 410; reason: RefuseReason; message: string };

export type Decision =
  | { kind: 'proceed' }
  /** Already in the state asked for (a retry after a lost reply): the route replies 200. */
  | { kind: 'already_done' }
  | Refusal;

/** A Segments item as read, or undefined when there is none. */
export type Item = Record<string, unknown> | undefined;

/**
 * Besides the times, the name and length the admin saw: a rider's save with the same
 * `updatedAt` is still accepted (`put-segment.ts`), so the time alone can't prove the segment
 * is unchanged, and both end up on the public row. `name` is the cleaned name the queue showed
 * (`cleanName`), compared with the stored name cleaned the same way.
 */
export interface SeenForApprove {
  submittedAt: number;
  updatedAt: number;
  name: string;
  distanceMeters: number;
}

export interface SeenForReject {
  submittedAt: number;
  note: string;
}

/**
 * Each reason's status and the `error` text sent with it. 410 when the item is gone for good;
 * 409 when it is there but not as the admin saw it.
 */
const REFUSALS: Record<RefuseReason, { status: 409 | 410; message: string }> = {
  review_missing: { status: 410, message: 'The review is gone' },
  submission_changed: { status: 409, message: 'The rider withdrew or resubmitted this segment' },
  review_not_waiting: { status: 409, message: 'The review is no longer waiting' },
  segment_missing: { status: 410, message: 'The segment is gone' },
  segment_deleted: { status: 409, message: 'The rider deleted this segment' },
  segment_changed: { status: 409, message: 'The rider changed this segment' },
};

const PROCEED: Decision = { kind: 'proceed' };
const ALREADY_DONE: Decision = { kind: 'already_done' };
const refuse = (reason: RefuseReason): Refusal => ({ kind: 'refuse', reason, ...REFUSALS[reason] });

/**
 * True only for a real time equal to the one seen: a time missing on both sides (an item or a
 * body without one) never counts as a match.
 */
const sameTime = (stored: unknown, seen: number) => Number.isSafeInteger(stored) && stored === seen;

/** The stored name, cleaned as the queue shows it, is the non-empty name seen. */
const sameName = (stored: string, seen: string) => {
  const cleaned = cleanName(stored);
  return cleaned !== '' && cleaned === seen;
};

/**
 * Approve: the review must still be the submission the admin saw and still waiting, and the
 * segment must be there, not deleted, and unchanged since (time, name and length), with a
 * sport the public row can copy. An approve already done is a 200.
 */
export function decideApprove(review: Item, segment: Item, seen: SeenForApprove): Decision {
  if (!review) return refuse('review_missing');
  if (!sameTime(review.submittedAt, seen.submittedAt)) return refuse('submission_changed');
  if (review.status === 'PUBLIC') return ALREADY_DONE;
  if (review.status !== 'SUBMITTED') return refuse('review_not_waiting');
  if (!segment) return refuse('segment_missing');
  if (segment.deletedAt !== null && segment.deletedAt !== undefined) return refuse('segment_deleted');
  if (
    !sameTime(segment.updatedAt, seen.updatedAt) ||
    typeof segment.name !== 'string' ||
    !sameName(segment.name, seen.name) ||
    segment.distanceMeters !== seen.distanceMeters ||
    typeof segment.sport !== 'string'
  ) {
    return refuse('segment_changed');
  }
  return PROCEED;
}

/**
 * Reject: the review must still be the submission the admin saw. Never reads the segment: a
 * waiting review can be rejected whatever became of its line. A reject already done with the
 * same note (as the route cleaned and stored it) is a 200; with another note it is refused.
 */
export function decideReject(review: Item, seen: SeenForReject): Decision {
  if (!review) return refuse('review_missing');
  if (!sameTime(review.submittedAt, seen.submittedAt)) return refuse('submission_changed');
  if (review.status === 'SUBMITTED') return PROCEED;
  if (review.status === 'REJECTED' && review.reviewNote === seen.note) return ALREADY_DONE;
  return refuse('review_not_waiting');
}
