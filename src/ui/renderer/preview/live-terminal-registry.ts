/**
 * The window's live terminals by tab id (see `components/live-terminal.ts`). Kept apart from the xterm code so the tab
 * stores that close a terminal can release it without loading xterm.
 */
interface Disposable {
  dispose(): void;
}

const liveTerminals = new Map<string, Disposable>();
/** Text for a new terminal's first prompt. `submit`: the user already chose to run it, so Enter follows. */
export interface StagedCommand {
  readonly command: string;
  readonly submit: boolean;
}

const initialCommands = new Map<string, StagedCommand>();

/** The user's handoff belongs to the new tab's first live view. */
export function stageTerminalCommand(tabId: string, command: string, { submit = false }: { submit?: boolean } = {}): void {
  initialCommands.set(tabId, { command, submit });
}

export function takeTerminalCommand(tabId: string): StagedCommand | undefined {
  const command = initialCommands.get(tabId);
  initialCommands.delete(tabId);
  return command;
}

/** The tab's live terminal, created by its first view. */
export function liveTerminalFor<T extends Disposable>(tabId: string, create: () => T): T {
  const existing = liveTerminals.get(tabId);
  if (existing) return existing as T;
  const created = create();
  liveTerminals.set(tabId, created);
  return created;
}

/** A terminal tab closed: release its xterm. Called beside the `terminal.kill` that ends its shell. */
export function disposeLiveTerminal(tabId: string): void {
  focusRequests.delete(tabId);
  initialCommands.delete(tabId);
  const terminal = liveTerminals.get(tabId);
  if (!terminal) return;
  liveTerminals.delete(tabId);
  terminal.dispose();
}

const focusRequests = new Set<string>();

/** The user opened this terminal themselves (a launcher, the new-tab menu): its view takes the keyboard once it mounts, whatever control started it. */
export function requestTerminalFocus(tabId: string): void {
  focusRequests.add(tabId);
}

/** Whether an open action asked for `tabId`'s focus; true once per request. */
export function takeTerminalFocusRequest(tabId: string): boolean {
  return focusRequests.delete(tabId);
}

/** Test-only. */
export function resetLiveTerminalsForTest(): void {
  for (const tabId of [...liveTerminals.keys()]) disposeLiveTerminal(tabId);
  focusRequests.clear();
  initialCommands.clear();
}
