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
  list(): Promise<ConversationShellTask[]>;
  stop(target: "all" | { sessionId: string; shellId?: string }): Promise<{ ok: boolean }>;
}

export type ShellTaskAction = "background" | "stop";
export type ShellTaskActionResult =
  | { ok: true; shellId: string }
  | { ok: false; error: "shell-not-found" | "background-unavailable" | "invalid-shell-action" | "unauthorized-frame" | "session-changed" };
