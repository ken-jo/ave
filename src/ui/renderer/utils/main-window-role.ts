import type { InlineViewKey, InstanceViewKey } from "../../../shared/view-key.js";
import { MAIN_WINDOW_ROLE_QUERY_KEY, REMOTE_MAIN_WINDOW_ROLE, REMOTE_REFUSAL_EVENT } from "../../../shared/main-window-role.js";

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

/** True on the screen of an opened computer, where the person is then told that this stays at the computer itself. */
export function refusedFromAfar(): boolean {
  if (!isRemoteMainWindow()) return false;
  window.dispatchEvent(new Event(REMOTE_REFUSAL_EVENT));
  return true;
}

const VIEWS_FROM_AFAR: ReadonlySet<InlineViewKey | InstanceViewKey> = new Set(["home", "project-home", "terminal"]);

/** Every way to a view asks here: a command, a shortcut, a link, a notice. */
export function viewRefusedFromAfar(view: InlineViewKey | InstanceViewKey): boolean {
  return !VIEWS_FROM_AFAR.has(view) && refusedFromAfar();
}
