/** As tall as its text; the CSS max-height is where it starts to scroll. */
// @req FR-TODO-007 AC-2 AC-5
export function fitTextarea(area: HTMLTextAreaElement, minHeight = 0): void {
  area.style.height = 'auto';
  const borders = area.offsetHeight - area.clientHeight;
  area.style.height = `${Math.max(area.scrollHeight + borders, minHeight)}px`;
}
