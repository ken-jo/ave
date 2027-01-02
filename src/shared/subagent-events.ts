import type { ChatRouteRef } from "./chat-route.js";
import type { ModelPick } from "./orchestrator.js";
import type { A2AProjectedTaskState } from "./a2a.js";

/** `provider`: the model service failed in passing. The run failed, and the child can go on from its saved history. */
export type SubAgentSuspensionReason = "budget" | "question" | "provider";

export interface SubAgentSuspension {
  reason: SubAgentSuspensionReason;
  prompt?: string;
  resumeId: string;
}

export type SubAgentRunStatus = "running" | "waiting" | "done" | "error" | "interrupted";

export interface SessionActivity {
  sessionId: string;
  running: boolean;
  attention: boolean;
}

export interface SessionActivitySnapshot {
  sessions: SessionActivity[];
}

/** The model a sub-agent runs on, and why, where it was picked by the task. */
export interface SubAgentModel {
  name: string;
  pick?: ModelPick;
}

export interface AgentSpawnEvent<TEntry = unknown> {
  spawnId: string;
  /** Every frame requires its parent session ID; tiles receive all frames and must filter to their own conversation. */
  parentSessionId: string;
  taskState: A2AProjectedTaskState;
  type: "start" | "activity" | "done" | "error";
  title?: string;
  instructions?: string;
  entries?: TEntry[];
  model?: SubAgentModel;
  summary?: string;
  toolCallCount?: number;
  message?: string;
  status?: SubAgentRunStatus;
  suspension?: SubAgentSuspension;
  toolUseId?: string;
  childSessionId?: string;
}

/** The model a stored sub-agent ran on. Known only where it was picked, by the task or by the person for the parent conversation. */
export function storedSubAgentModel(
  { chatRoute, modelPick: pick, resumeCount }: { chatRoute?: ChatRouteRef; modelPick?: ModelPick; resumeCount?: number },
): SubAgentModel | undefined {
  if (!pick) return undefined;
  if (pick.pinned) return chatRoute && { name: chatRoute.model ?? (chatRoute.kind === "subscription" ? chatRoute.provider : ""), pick };
  const { first, raised } = pick;
  // Moved up because it got stuck: that is for when it is continued.
  const isForLater = raised !== undefined && (raised.reason.endsWith("-failed") || raised.reason === "long-turn") && !resumeCount;
  const name = (isForLater ? undefined : raised?.held ?? raised?.model) ?? first?.model;
  return name === undefined ? undefined : { name, pick };
}
