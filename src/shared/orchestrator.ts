import { isChatRouteRef, type ChatRouteRef } from "./chat-route.js";
import { isDecisionModelRef, mayReceiveContent, sameDecisionModel, type DecisionModelEntry, type DecisionModelRef } from "./decision-model.js";

/**
 * Picks the model of a new conversation by how hard its task is. Hard is always the chat model in Settings, so it is not stored here.
 */
export interface OrchestratorSettings {
  mode: "same" | "by-task";
  /** The model for easy tasks. */
  easy?: ChatRouteRef;
  /** Which connected decision model judges; absent means the first one. */
  judge?: DecisionModelRef;
  /** Move a conversation that gets stuck on the easy model up to the hard one. */
  raise: boolean;
}

export const DEFAULT_ORCHESTRATOR_SETTINGS: OrchestratorSettings = { mode: "same", raise: true };

/** An answer counts as yes from here on; everything below keeps the careful choice. */
export const ORCHESTRATOR_THRESHOLD = 0.8;
/** How much of a message the judge reads. */
export const ORCHESTRATOR_MESSAGE_CHARS = 8_000;

/** Why the model for easy tasks cannot take a request at all. Nobody judges then. */
const MISFIT_REASONS = ["attachment", "too-long"] as const;
export type MisfitReason = typeof MISFIT_REASONS[number];
/** Why the model for easy tasks gave no answer: not there, the key or access refused, the model unknown, or every try failed. */
const UNSERVED_REASONS = ["easy-unavailable", "easy-refused", "easy-missing", "easy-busy"] as const;
/** Moves the host makes because the easy model cannot answer, not because it struggles. */
export type LeaveReason = MisfitReason | typeof UNSERVED_REASONS[number];
const FIRST_REASONS = ["easy", "hard", "judge-failed", "easy-unavailable", "outside-text", ...MISFIT_REASONS] as const;
const RAISE_REASONS = [
  "harder-message", "answer-was-wrong", "tools-failed", "same-input-failed", "long-turn", ...UNSERVED_REASONS, ...MISFIT_REASONS,
] as const;
export type RaiseReason = typeof RAISE_REASONS[number];

interface ModelPickBasis {
  /** The user message it belongs to. */
  messageId: string;
  /** The name of the model the conversation runs on from here. */
  model: string;
  /** What the judge answered; absent when the host decided. */
  probability?: number;
  latencyMs?: number;
  judge?: { model: string; onThisComputer: boolean };
}

/** Why a conversation runs on its model. Stored with the session, beside the route itself. */
export interface ModelPick {
  first?: ModelPickBasis & { reason: typeof FIRST_REASONS[number] };
  /** Moved up, once. `held` names the model it stayed on because the hard one could not be used. */
  raised?: ModelPickBasis & { reason: RaiseReason; held?: string };
  /** The person chose; the orchestrator stays silent from then on. */
  pinned?: true;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isText = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= 512;
const isAmount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

function basisOf<Reason extends string>(value: unknown, reasons: readonly Reason[]): (ModelPickBasis & { reason: Reason }) | undefined {
  if (!isRecord(value) || !isText(value.messageId) || !isText(value.model)) return undefined;
  const reason = reasons.find((known) => known === value.reason);
  if (!reason) return undefined;
  const { judge } = value;
  return {
    messageId: value.messageId,
    model: value.model,
    reason,
    ...(isAmount(value.probability) && value.probability <= 1 ? { probability: value.probability } : {}),
    ...(isAmount(value.latencyMs) ? { latencyMs: value.latencyMs } : {}),
    ...(isRecord(judge) && isText(judge.model) ? { judge: { model: judge.model, onThisComputer: judge.onThisComputer === true } } : {}),
  };
}

/** Read back from a session file. */
export function normalizeModelPick(value: unknown): ModelPick | undefined {
  if (!isRecord(value)) return undefined;
  const first = basisOf(value.first, FIRST_REASONS);
  const raised = basisOf(value.raised, RAISE_REASONS);
  const held = isRecord(value.raised) && isText(value.raised.held) ? value.raised.held : undefined;
  if (!first && !raised && value.pinned !== true) return undefined;
  return {
    ...(first ? { first } : {}),
    ...(raised ? { raised: { ...raised, ...(held ? { held } : {}) } } : {}),
    ...(value.pinned === true ? { pinned: true as const } : {}),
  };
}

export function normalizeOrchestratorSettings(value: unknown): OrchestratorSettings {
  if (!isRecord(value)) return DEFAULT_ORCHESTRATOR_SETTINGS;
  return {
    mode: value.mode === "by-task" ? "by-task" : "same",
    ...(isChatRouteRef(value.easy) ? { easy: value.easy } : {}),
    ...(isDecisionModelRef(value.judge) ? { judge: value.judge } : {}),
    raise: value.raise !== false,
  };
}

/** What judging needs, or undefined while the orchestrator is off. A chosen judge that was removed is not replaced by another one. */
export function activeOrchestrator(settings: OrchestratorSettings | undefined, models: readonly DecisionModelEntry[] | undefined):
  { easy: ChatRouteRef; judge: DecisionModelEntry; raise: boolean } | undefined {
  if (settings?.mode !== "by-task" || !settings.easy) return undefined;
  const { easy, judge: chosen, raise } = settings;
  const judge = models?.find((entry) => mayReceiveContent(entry) && (!chosen || sameDecisionModel(entry.ref, chosen)));
  return judge && { easy, judge, raise };
}

export interface OrchestratorReadResult {
  ok: true;
  settings: OrchestratorSettings;
  /** Offered while no easy model is chosen; null when nothing fits. */
  proposedEasy: ChatRouteRef | null;
}
export type OrchestratorSetResult = { ok: true; settings: OrchestratorSettings } | { ok: false; error: "invalid-orchestrator" };

/** Where the window wants a conversation to run: one of the orchestrator's two sides, or a model from the picker. */
export type ConversationModelChoice =
  /** Back to what the orchestrator chose, or lets it choose with the first message. */
  | { kind: "auto" }
  /** For the next sub-agents of the conversation, not for itself. */
  | { kind: "sub-agents"; byTask: boolean }
  | { kind: "easy" }
  | { kind: "hard" }
  | { kind: "api"; vendor: string; model: string; marketplaceProviderPresetId?: string }
  | { kind: "subscription"; provider: string; model?: string };

/** A model of the composer's list as the route it has now; what the page stores for easy tasks and builds a judge from. */
export type ChatRouteResult = { ok: true; route: ChatRouteRef } | { ok: false; error: string };
