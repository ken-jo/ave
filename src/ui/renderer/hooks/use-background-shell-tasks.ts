import { useSyncExternalStore } from "react";
import type { ConversationShellTask, DesktopShellTasksApi } from "../../../shared/shell-tasks.js";

type Listener = () => void;
const noSubscription = () => () => {};
const emptySessions: ReadonlySet<string> = new Set();
const stores = new WeakMap<DesktopShellTasksApi, ReturnType<typeof createStore>>();

// The sidebar owns the existing slow poll. Only an open all-conversations panel requests faster
// updates. Composer footers observe presence, including completed tasks, without starting a poll.
function createStore(api: DesktopShellTasksApi) {
  const trees = new Set<Listener>();
  const panels = new Set<Listener>();
  const footers = new Set<Listener>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let running = emptySessions;
  let hasTasks: boolean | undefined;
  let snapshot: { tasks: ConversationShellTask[] | null; failed: boolean } | undefined;

  function publish() {
    for (const listeners of [trees, panels, footers]) for (const update of listeners) update();
  }

  async function poll() {
    if (pending) return;
    clearTimeout(timer);
    pending = true;
    let tasks: ConversationShellTask[] | null;
    try { tasks = await api.list(); } catch { tasks = null; }
    pending = false;
    if (!trees.size && !panels.size) return;
    if (tasks) {
      const next = new Set(tasks.filter((task) => task.status === "running").map((task) => task.sessionId));
      if (next.size !== running.size || [...next].some((id) => !running.has(id))) running = next;
    }
    hasTasks = tasks ? tasks.length > 0 : undefined;
    if (panels.size) snapshot = { tasks: tasks ?? snapshot?.tasks ?? null, failed: tasks === null };
    timer = setTimeout(() => { void poll(); }, panels.size ? 1000 : 3000);
    publish();
  }

  const subscribe = (listeners: Set<Listener>) => (update: Listener) => {
    listeners.add(update);
    if (listeners.size === 1 && (listeners === panels || (listeners === trees && !panels.size))) void poll();
    return () => {
      listeners.delete(update);
      if (!panels.size) snapshot = undefined;
      if (!trees.size && !panels.size && listeners !== footers) {
        clearTimeout(timer);
        hasTasks = undefined;
        running = emptySessions;
        publish();
      }
    };
  };
  return {
    tree: subscribe(trees), panel: subscribe(panels), footer: subscribe(footers),
    running: () => running, snapshot: () => snapshot,
    hasTasks: () => hasTasks,
  };
}

function storeFor(api?: DesktopShellTasksApi) {
  if (!api) return;
  let store = stores.get(api);
  if (!store) {
    store = createStore(api);
    stores.set(api, store);
  }
  return store;
}

export function useRunningShellSessions(api?: DesktopShellTasksApi) {
  const store = storeFor(api);
  return useSyncExternalStore(store?.tree ?? noSubscription, () => store?.running() ?? emptySessions);
}

export function useHasShellTasks(api?: DesktopShellTasksApi) {
  const store = storeFor(api);
  return useSyncExternalStore(store?.footer ?? noSubscription, () => store?.hasTasks());
}

export function useAllShellTasks(api?: DesktopShellTasksApi) {
  const store = storeFor(api);
  return useSyncExternalStore(store?.panel ?? noSubscription, () => store?.snapshot());
}
