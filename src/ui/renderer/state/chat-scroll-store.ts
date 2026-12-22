/** Below this bottom gap (px) the viewport counts as "pinned to bottom". */
export const CHAT_BOTTOM_THRESHOLD_PX = 96;

export type SavedChatScrollPosition = {
  sessionId: string;
  top: number;
  bottomGap: number;
  entryCount: number;
};

export function clampScrollTop(top: number, viewport: HTMLElement): number {
  const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  return Math.max(0, Math.min(top, maxTop));
}
