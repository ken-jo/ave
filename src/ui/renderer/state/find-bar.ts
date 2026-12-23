const GAP_PX = 8;

/** The open find bar, which floats over the top of the transcript. */
export function findBar(viewport: HTMLElement) {
  return viewport.ownerDocument.querySelector<HTMLElement>('[data-testid="unified-search-panel"]');
}

/** How much of the viewport's top the find bar covers. */
export function findBarInset(viewport: HTMLElement) {
  const bar = findBar(viewport)?.getBoundingClientRect();
  const view = viewport.getBoundingClientRect();
  if (!bar || bar.left >= view.right || bar.right <= view.left || bar.bottom <= view.top) return 0;
  return Math.min(viewport.clientHeight, bar.bottom - view.top + GAP_PX);
}

/** The matched text in an entry, or the entry when its text carries no mark. */
export function findHit(viewport: HTMLElement, index: number) {
  const entry = viewport.querySelector<HTMLElement>(`[data-chat-entry-index="${index}"]`);
  return entry?.querySelector<HTMLElement>("[data-transcript-hit], mark") ?? entry;
}
