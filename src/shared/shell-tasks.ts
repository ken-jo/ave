export const SHELL_TASK_OUTPUT_PREVIEW_CHARS = 4_000;

export type ShellTaskEndReason = "stopped-by-user" | "stopped-by-agent" | "conversation-closed" | "app-quit" |
  "backend-lost" | "timed-out" | "cleanup-unverified";

/** Session-owned command snapshots. Reading a snapshot never consumes tool output. */
export interface ShellTask {
  shellId: string;
  command: string;
  startedAt: string;
  status: "running" | "exited" | "killed" | "failed";
  backgrounded: boolean;
  canBackground: boolean;
  canStop: boolean;
  output: string;
  /** The snapshot omitted output because this row's details are collapsed. */
  hasOutput?: true;
  outputTruncated: boolean;
  cwd?: string;
  route?: import("./agent-observation.js").CommandRoute;
  endedBy?: ShellTaskEndReason;
}

export interface ConversationShellTask extends ShellTask {
  sessionId: string;
  conversationTitle?: string;
}

export interface DesktopShellTasksApi {
  list(outputFor?: string): Promise<ConversationShellTask[]>;
  stop(target: "all" | { sessionId: string; shellId?: string }): Promise<{ ok: boolean }>;
}

export type ShellTaskAction = "background" | "stop";
export type ShellTaskActionResult =
  | { ok: true; shellId: string }
  | { ok: false; error: "shell-not-found" | "background-unavailable" | "invalid-shell-action" | "unauthorized-frame" | "session-changed" };

export function shellTaskOutputTarget(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;
}

/** Links a native recovery receipt to the saved handle. */
export interface BackgroundShellHandle {
  sessionId: string;
  shellId: string;
}

export type BackgroundShellRecovery = "exit-confirmed" | "exit-unverified";
