import { MAIN_WINDOW_ROLE_QUERY_KEY, REMOTE_MAIN_WINDOW_ROLE } from "../../../shared/main-window-role.js";

/** Whether this renderer belongs to a secondary main window (see the shared key). */
export function isSecondaryMainWindow(search: string = window.location.search): boolean {
  const role = new URLSearchParams(search).get(MAIN_WINDOW_ROLE_QUERY_KEY);
  return role === "secondary" || role === REMOTE_MAIN_WINDOW_ROLE;
}

/** Whether this renderer is the screen of a computer that another one opened: what stays at the computer itself is left out. */
export function isRemoteMainWindow(search: string = window.location.search): boolean {
  return new URLSearchParams(search).get(MAIN_WINDOW_ROLE_QUERY_KEY) === REMOTE_MAIN_WINDOW_ROLE;
}

/** Whether this renderer restores and saves its layout. */
export function ownsMainLayout(search: string = window.location.search): boolean {
  return new URLSearchParams(search).get(MAIN_WINDOW_ROLE_QUERY_KEY) !== "secondary";
}
