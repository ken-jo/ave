/** The code every surface shows when a chat's stored record cannot be read: nothing was done, and the step can be tried again. */
export const SESSION_UNREADABLE = "session-unreadable";

/** The same for a damaged record: trying again does not help, but the person's own opening of the chat does. */
export const SESSION_DAMAGED = "session-damaged";

export function isSessionUnreadable(code: string | undefined): boolean {
  return code === SESSION_UNREADABLE || code === SESSION_DAMAGED;
}
