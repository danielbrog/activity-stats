/**
 * Approve and reject from the queue page: the requests, what each reply means, and each row's
 * state. Like queue.ts it touches nothing of the page, so jest tests it (a build test checks);
 * review-view.ts only draws what [nextRow] says. Every message is fixed text: the only server
 * text used is a 422's rider wording, put in the note box as an editable value.
 */
import { isExpired, Tokens } from './auth';
import { cleanText, failureOfStatus, NAME_MAX, PageResponse, QueueFailure, QueueItem, TIMEOUT_MS } from './queue';

/** The server's note limit, in characters (code points). */
export const NOTE_MAX = 500;
/** How long Confirm stays disabled after Approve, so a double tap can't publish. */
export const ARM_DELAY_MS = 400;

export type Call = { kind: 'approve' } | { kind: 'reject'; note: string };

/**
 * Approve is offered when the row can be sent back as the server listed it, isn't deleted, and
 * its name shows exactly as it would be published. The last part only fails if the page's and
 * the server's name rules ever drift apart; such a row can still be rejected.
 */
export function canApprove(item: QueueItem): boolean {
  const { seen } = item;
  return seen.updatedAt !== null && !item.deleted && seen.name !== '' && cleanText(seen.name, NAME_MAX) === seen.name;
}

/**
 * Why Approve isn't offered, when only the name rules drifting apart explains it; '' when it is
 * offered, or the row shows why (deleted, unreadable name).
 */
export function approveBlockedText(item: QueueItem): string {
  const { seen } = item;
  if (canApprove(item) || item.deleted || cleanText(seen.name, NAME_MAX) === null || seen.updatedAt === null) return '';
  return "This name shows differently from what would be published; approve isn't available.";
}

/**
 * The note as sent: trimmed, or null when empty or longer than [NOTE_MAX] characters. The
 * server cleans it further and is the authority on what is stored.
 */
export function trimNote(text: string): string | null {
  const note = text.trim();
  const length = [...note].length;
  return length > 0 && length <= NOTE_MAX ? note : null;
}

/** The confirm prompt `Publish "<name>" (<length>)?` in three parts: before, the name, after. */
export function confirmParts(item: QueueItem): [string, string, string] {
  return ['Publish "', item.name, `" (${item.distance})?`];
}

// The server's id rule (ID_PATTERN in lambda/shared.ts). Checked here only so that an id can
// never change the path it is put in; the server checks it again.
const ID = /^[A-Za-z0-9-]{1,64}$/;

export interface DecisionRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * One decision's request: the ids in the path, the access token only in a header, and for
 * approve the row's values exactly as the server listed them. Null if an id isn't one.
 */
export function decisionRequest(item: QueueItem, call: Call, accessToken: string): DecisionRequest | null {
  if (!ID.test(item.userId) || !ID.test(item.segmentId)) return null;
  const { submittedAt, updatedAt, name, distanceMeters } = item.seen;
  const body = call.kind === 'approve' ? { submittedAt, updatedAt, name, distanceMeters } : { submittedAt, note: call.note };
  return {
    url: `/admin/reviews/${encodeURIComponent(item.userId)}/${encodeURIComponent(item.segmentId)}/${call.kind}`,
    headers: { Authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/** What a decision is sent with: never a cookie, never a cached copy, never a redirect. */
export interface DecisionInit {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  cache: 'no-store';
  credentials: 'omit';
  redirect: 'error';
}

/** The page's request function (the browser's own one fits this type). */
export type DecisionSend = (url: string, init: DecisionInit) => Promise<PageResponse>;

export type Outcome =
  | { kind: 'done' }
  /** Not as the admin saw it any more (409, 410): Refresh to see it again. */
  | { kind: 'stale'; message: string }
  /** The line can't be published (422); `prefill` is the rider wording for the note. */
  | { kind: 'unfileable'; prefill: string | null }
  /** `ambiguous`: the decision may have been stored even so. */
  | { kind: 'failed'; failure: QueueFailure; ambiguous: boolean };

const MAY_HAVE_GONE = 'It may still have gone through; try again (repeating is safe).';
const NETWORK: Outcome = {
  kind: 'failed',
  failure: { kind: 'network', message: `Couldn't reach the server. ${MAY_HAVE_GONE}` },
  ambiguous: true,
};
const UNREADABLE: Outcome = {
  kind: 'failed',
  failure: { kind: 'reply', message: `The server's reply wasn't readable. ${MAY_HAVE_GONE}` },
  ambiguous: true,
};
const NOTE_REFUSED: Outcome = {
  kind: 'failed',
  failure: { kind: 'request', message: "The note wasn't accepted. Write it in plain words." },
  ambiguous: false,
};
const stale = (message: string): Outcome => ({ kind: 'stale', message });

const objectOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** A 409's fixed text, from its reason and, for a review that isn't waiting, its status now. */
function conflictText(body: Record<string, unknown>): string {
  switch (body.reason) {
    case 'submission_changed':
      return 'The rider withdrew or resubmitted this. Refresh.';
    case 'segment_deleted':
      return 'The rider deleted this segment. Refresh; it can still be rejected.';
    case 'segment_changed':
      return 'The rider changed this segment. Refresh and check it again.';
    case 'review_not_waiting': {
      const status = objectOf(body.current).reviewStatus;
      if (status === 'PUBLIC') return 'Already approved.';
      if (status === 'REJECTED') return 'Already rejected. The rider sees the note from the first rejection.';
      return 'No longer waiting. Refresh.';
    }
    default:
      return 'Changed since the list loaded. Refresh.';
  }
}

/** Statuses that prove nothing was stored; any other failure may have been. */
const NOTHING_STORED = new Set([400, 401, 403, 404, 422, 503]);

/** The body as JSON, or undefined if it can't be read. */
async function bodyOf(response: PageResponse): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

/** What a reply means. The body is read only for 200, 409 and 422. */
export async function outcomeOf(response: PageResponse, call: Call): Promise<Outcome> {
  const { status } = response;
  if (status === 200) {
    const body = objectOf(await bodyOf(response));
    return body.status === (call.kind === 'approve' ? 'PUBLIC' : 'REJECTED') ? { kind: 'done' } : UNREADABLE;
  }
  if (status === 409) return stale(conflictText(objectOf(await bodyOf(response))));
  if (status === 410) return stale('This review or segment is gone. Refresh.');
  // Only approve files a line; a 422 on anything else is just an unexpected status.
  if (status === 422 && call.kind === 'approve') {
    const error = objectOf(await bodyOf(response)).error;
    return { kind: 'unfileable', prefill: typeof error === 'string' ? trimNote(error) : null };
  }
  if (status === 400 && call.kind === 'reject') return NOTE_REFUSED;
  return { kind: 'failed', failure: failureOfStatus(status), ambiguous: !NOTHING_STORED.has(status) };
}

/**
 * Sends one decision. Checks the token first and never sends with an expired one; gives up
 * after [TIMEOUT_MS]. Never throws. Sending the same decision again is safe: the server answers
 * a repeat with the same 200.
 */
export async function sendDecision(options: {
  send: DecisionSend;
  tokens: Tokens;
  now: () => number;
  item: QueueItem;
  call: Call;
}): Promise<Outcome> {
  const { send, tokens, now, item, call } = options;
  if (isExpired(tokens.expiresAt, now())) return { kind: 'failed', failure: failureOfStatus(401), ambiguous: false };
  const request = decisionRequest(item, call, tokens.accessToken);
  if (request === null) return { kind: 'failed', failure: failureOfStatus(400), ambiguous: false };
  let response: PageResponse;
  try {
    response = await send(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
  } catch {
    return NETWORK;
  }
  return outcomeOf(response, call);
}

export type Phase = 'idle' | 'confirm' | 'reject' | 'busy' | 'done' | 'stale';

/** One row's review controls, as review-view.ts draws them. */
export interface RowState {
  phase: Phase;
  /** Approve can be offered: [canApprove], and no 422 since. */
  approveAllowed: boolean;
  /** In 'confirm': Confirm can be pressed ([ARM_DELAY_MS] has passed). */
  armed: boolean;
  /** Where a busy row goes back to after a failure that can be retried. */
  back: 'confirm' | 'reject';
  message: string;
  /** Text to put in the note box now; null leaves what is there. */
  prefill: string | null;
  /** The note can't be edited: a reject may have been stored, so a retry must send the same text. */
  noteLocked: boolean;
}

export type RowEvent =
  | { kind: 'approve' }
  | { kind: 'armed' }
  | { kind: 'rejectOpen' }
  | { kind: 'cancel' }
  /** Reject pressed with an empty or too long note. */
  | { kind: 'badNote' }
  | { kind: 'send'; call: Call }
  | { kind: 'outcome'; outcome: Outcome; call: Call };

export function initialRow(item: QueueItem): RowState {
  return {
    phase: 'idle',
    approveAllowed: canApprove(item),
    armed: false,
    back: 'confirm',
    message: approveBlockedText(item),
    prefill: null,
    noteLocked: false,
  };
}

const DONE_TEXT = { approve: 'Approved.', reject: 'Rejected.' } as const;
const LAG_HINT = 'A Refresh may still list it for a moment.';

/**
 * The row's next state. Events that don't fit the phase are ignored: a second tap while busy,
 * Confirm before it is armed, anything after a final outcome.
 */
export function nextRow(state: RowState, event: RowEvent): RowState {
  const s: RowState = { ...state, prefill: null };
  switch (event.kind) {
    case 'approve':
      return state.phase === 'idle' && state.approveAllowed ? { ...s, phase: 'confirm', armed: false, message: '' } : state;
    case 'armed':
      return state.phase === 'confirm' ? { ...s, armed: true } : state;
    case 'rejectOpen':
      return state.phase === 'idle' ? { ...s, phase: 'reject', message: '' } : state;
    case 'cancel':
      return state.phase === 'confirm' || state.phase === 'reject' ? { ...s, phase: 'idle', armed: false, message: '' } : state;
    case 'badNote':
      return state.phase === 'reject' ? { ...s, message: `Write a note for the rider (up to ${NOTE_MAX} characters).` } : state;
    case 'send': {
      const ready = event.call.kind === 'approve' ? state.phase === 'confirm' && state.armed : state.phase === 'reject';
      if (!ready) return state;
      const back = event.call.kind === 'approve' ? 'confirm' : 'reject';
      return { ...s, phase: 'busy', back, message: event.call.kind === 'approve' ? 'Approving…' : 'Rejecting…' };
    }
    case 'outcome': {
      if (state.phase !== 'busy') return state;
      const { outcome, call } = event;
      switch (outcome.kind) {
        case 'done':
          return { ...s, phase: 'done', message: `${DONE_TEXT[call.kind]} ${LAG_HINT}` };
        case 'stale':
          return { ...s, phase: 'stale', message: outcome.message };
        case 'unfileable':
          return {
            ...s,
            phase: 'reject',
            approveAllowed: false,
            noteLocked: false,
            prefill: outcome.prefill,
            message: "This line can't be published. Reject it with this note; edit it if you like.",
          };
        case 'failed':
          return {
            ...s,
            phase: state.back,
            // Back at Confirm after a failure: no double tap to guard against any more.
            armed: true,
            message: outcome.failure.message,
            noteLocked: state.noteLocked || (call.kind === 'reject' && outcome.ambiguous),
          };
      }
    }
  }
}
