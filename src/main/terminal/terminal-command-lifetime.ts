import { createDlpSafeUuid } from "../../shared/dlp-safe-id.js";
import type { HostLeaseRevocation } from "./host-terminal-control.js";

export type TerminalCommandEnd = "done" | HostLeaseRevocation | "command-mismatch";

interface CommandTarget {
  readonly windowId: number;
  readonly tabId: string;
  readonly terminalSessionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly blockId: number;
}

/** Only the authenticated period owned by this turn. No shell text, PTY input, output or lease crosses this boundary. */
export interface TerminalCommandLifetime extends CommandTarget {
  readonly id: string;
  readonly ended: Promise<TerminalCommandEnd>;
  /** Finish the tool's foreground wait with its current disclosure. The shell and its lease stay alive. */
  yieldWait(): void;
}

const active = new Set<TerminalCommandLifetime>();
const listeners = new Set<() => void>();

export function activeTerminalCommand(windowId: number, sessionId: string, turnId?: string): TerminalCommandLifetime | undefined {
  for (const command of active) {
    if (command.windowId === windowId && command.sessionId === sessionId && (turnId === undefined || command.turnId === turnId)) return command;
  }
  return undefined;
}

export function onTerminalCommandChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function changed(): void {
  // Do not re-enter PTY parsing or lease revocation from a pane queue observer.
  queueMicrotask(() => {
    for (const listener of [...listeners]) listener();
  });
}

/** Called once on matching the shell's authenticated block, never just because the host pressed Enter. */
export function trackTerminalCommand(target: CommandTarget, yieldWait: () => void): (reason: TerminalCommandEnd) => void {
  let settle!: (reason: TerminalCommandEnd) => void;
  const ended = new Promise<TerminalCommandEnd>((resolve) => { settle = resolve; });
  const command = { ...target, id: createDlpSafeUuid(), ended, yieldWait };
  active.add(command);
  changed();
  return (reason) => {
    if (!active.delete(command)) return;
    settle(reason);
    changed();
  };
}
