import { Tokens } from './auth';
import { ARM_DELAY_MS, Call, confirmParts, initialRow, NOTE_MAX, nextRow, RowEvent, sendDecision, trimNote } from './decide';
import { button, el } from './el';
import { QueueItem } from './queue';

/** What a row's review controls ask the rest of the page to do. */
export interface ReviewDeps {
  tokens: Tokens;
  /** The session ended: forget the tokens and show `message` with Sign in. */
  expired(message: string): void;
  /** A decision started (+1) or finished (-1); Refresh waits for none to be pending. */
  inFlight(change: 1 | -1): void;
}

/**
 * One row's Approve and Reject, drawn under its name. Only draws and sends: what each tap and
 * reply does is decided by nextRow in decide.ts. No form anywhere, so nothing can submit the page.
 */
export function reviewControls(item: QueueItem, deps: ReviewDeps): HTMLElement {
  const block = el('div');
  block.className = 'review';
  const message = el('p');
  // Kept across redraws, so the typed note survives a failed send.
  const note = el('textarea');
  note.maxLength = NOTE_MAX; // UTF-16 units: never more than the server's characters
  note.rows = 4;
  const label = el('label', 'Note for the rider');
  label.append(note);

  let state = initialRow(item);
  let armTimer: ReturnType<typeof setTimeout> | undefined;
  // The Confirm on screen, enabled in place when armed: a redraw then would rebuild Cancel
  // under a finger already on it.
  let confirmButton: HTMLButtonElement | null = null;

  const apply = (event: RowEvent) => {
    state = nextRow(state, event);
    draw();
  };

  function startApprove(): void {
    apply({ kind: 'approve' });
    clearTimeout(armTimer);
    armTimer = setTimeout(() => {
      state = nextRow(state, { kind: 'armed' });
      if (confirmButton) confirmButton.disabled = !state.armed;
    }, ARM_DELAY_MS);
  }

  function cancel(): void {
    clearTimeout(armTimer);
    apply({ kind: 'cancel' });
  }

  async function decide(call: Call): Promise<void> {
    // Busy at once, before any wait. nextRow hands back the same state for a send it ignores
    // (one already in flight, Confirm not armed), so a second tap sends nothing.
    const before = state;
    apply({ kind: 'send', call });
    if (state === before || state.phase !== 'busy') return;
    deps.inFlight(1);
    const outcome = await sendDecision({ send: (url, init) => fetch(url, init), tokens: deps.tokens, now: Date.now, item, call });
    deps.inFlight(-1);
    if (outcome.kind === 'failed' && outcome.failure.kind === 'expired') return deps.expired(outcome.failure.message);
    // A Refresh or Sign out replaced this row meanwhile: its reply has nowhere to go.
    if (!block.isConnected) return;
    apply({ kind: 'outcome', outcome, call });
  }

  function rejectPressed(): void {
    const text = trimNote(note.value);
    if (text === null) {
      apply({ kind: 'badNote' });
      note.focus(); // the redraw took it away
    } else {
      void decide({ kind: 'reject', note: text });
    }
  }

  function draw(): void {
    if (state.prefill !== null) note.value = state.prefill;
    note.readOnly = state.noteLocked;
    message.textContent = state.message;
    const parts: HTMLElement[] = [];
    confirmButton = null;
    switch (state.phase) {
      case 'idle':
        if (state.approveAllowed) parts.push(button('Approve', startApprove));
        parts.push(button('Reject…', () => apply({ kind: 'rejectOpen' })));
        break;
      case 'confirm': {
        // Cancel first: a double tap on Approve lands on Cancel, and Confirm waits to be armed.
        confirmButton = button('Confirm', () => void decide({ kind: 'approve' }));
        confirmButton.disabled = !state.armed;
        // The name in its own direction-isolated box, so a right-to-left name can't reorder
        // the quotes or the length around it.
        const [before, name, after] = confirmParts(item);
        const prompt = el('p');
        prompt.append(before, el('bdi', name), after);
        parts.push(prompt, button('Cancel', cancel), confirmButton);
        break;
      }
      case 'reject':
        parts.push(label, button('Cancel', cancel), button('Reject', rejectPressed));
        break;
      default:
        // busy, done, stale: no controls; the message says what happened.
        break;
    }
    if (state.message !== '') parts.push(message);
    block.replaceChildren(...parts);
    block.closest('tr')?.classList.toggle('decided', state.phase === 'done');
  }

  draw();
  return block;
}
