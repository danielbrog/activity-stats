import { Tokens } from './auth';
import { button, el } from './el';
import { COLUMNS, fetchPageWith, loadQueue, QueueItem, queueSummary, RIDER_TEXT_COLUMNS, rowCells } from './queue';

/** What the queue view asks the rest of the page to do. */
export interface QueueHooks {
  signOut(): void;
  /** The session ended: forget the tokens and show `message` with Sign in. */
  expired(message: string): void;
}

/**
 * The signed-in page: who is signed in, Sign out, Refresh, and the queue below. Only draws:
 * every decision is in queue.ts. Loads once when shown; each load replaces the whole results
 * area, so an error never sits next to an older table.
 */
export function showQueue(app: HTMLElement, tokens: Tokens, email: string, hooks: QueueHooks): void {
  const results = el('div');
  const refreshButton = button('Refresh', () => void refresh());
  const bar = el('p', `Signed in as ${email} `);
  bar.append(button('Sign out', () => hooks.signOut()), refreshButton);
  app.replaceChildren(bar, results);

  async function refresh(): Promise<void> {
    refreshButton.disabled = true; // one load at a time
    results.replaceChildren(el('p', 'Loading…'));
    try {
      const fetchPage = fetchPageWith((url, init) => fetch(url, init));
      const result = await loadQueue({ fetchPage, tokens, now: Date.now });
      if (!result.ok) {
        if (result.failure.kind === 'expired') return hooks.expired(result.failure.message);
        return results.replaceChildren(el('p', result.failure.message));
      }
      const summary = queueSummary(result.items.length, result.truncated, result.skipped);
      results.replaceChildren(
        el('h2', summary.heading),
        ...summary.notes.map((note) => el('p', note)),
        ...(summary.showTable ? [table(result.items)] : []),
      );
    } catch {
      // loadQueue reports its own failures; this is a bug in drawing, shown as a fixed message.
      results.replaceChildren(el('p', 'Unexpected reply.'));
    } finally {
      refreshButton.disabled = false;
    }
  }

  void refresh();
}

function table(items: QueueItem[]): HTMLElement {
  const headRow = el('tr');
  for (const column of COLUMNS) {
    const th = el('th', column);
    th.scope = 'col';
    headRow.append(th);
  }
  const head = el('thead');
  head.append(headRow);

  const body = el('tbody');
  for (const item of items) {
    const row = el('tr');
    rowCells(item).forEach((text, i) => {
      const td = el('td');
      if (i < RIDER_TEXT_COLUMNS) {
        // Rider text sits in its own box, so the stylesheet can wrap and cap it; hovering shows
        // all of it if the cap hides some.
        const cell = el('div', text);
        cell.className = 'cell';
        cell.title = text;
        td.append(cell);
      } else {
        td.textContent = text;
      }
      row.append(td);
    });
    body.append(row);
  }

  const node = el('table');
  node.append(head, body);
  const scroll = el('div');
  scroll.className = 'scroll';
  scroll.append(node);
  return scroll;
}
