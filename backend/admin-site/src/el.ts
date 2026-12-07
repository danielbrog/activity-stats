/**
 * Makes an element holding `text` as plain text (set through textContent), so text a rider
 * wrote is always shown as text, never read as markup. The site builds its elements here.
 */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
