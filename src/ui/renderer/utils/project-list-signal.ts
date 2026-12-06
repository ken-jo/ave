/**
 * One route for "the saved project list changed": the app shell owns the list (sidebar and composer selector read it) and
 * registers its re-query here, and every add surface awaits it, so a folder added from the side panel shows in the sidebar
 * at once, the same as one added from the sidebar.
 */
type Refresh = () => void | Promise<void>;

let current: Refresh | null = null;

/** Register the re-query of the project list. Returns the unregister. */
export function registerProjectListRefresh(refresh: Refresh): () => void {
  current = refresh;
  return () => {
    if (current === refresh) current = null;
  };
}

/** Re-query the project list; resolves when the shell has the new list (at once when nothing is registered). */
export async function refreshProjectLists(): Promise<void> {
  await current?.();
}
