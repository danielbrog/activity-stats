/**
 * Makes an element holding `text` as plain text (set through textContent), so text a rider
 * wrote is always shown as text, never read as markup. The site builds its elements here.
 */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

/** A plain button (never a form submit) that calls `onClick` with itself. */
export function button(text: string, onClick: (node: HTMLButtonElement) => void): HTMLButtonElement {
  const node = el('button', text);
  node.type = 'button';
  node.addEventListener('click', () => onClick(node));
  return node;
}
