export function isSupervisorPinnedFrame(frame: { event?: string }): boolean {
  return frame.event === "supervisor-pinned";
}
