import { isSystemSubagentModelRef, systemSubagentModelKey, type SystemSubagentModelRef } from "./system-subagent-model.js";

/** How the questions travel: one of the two decision request shapes, or a chat model that answers them as a judge. */
const DECISION_WIRES = ["systemone", "openai-decisions", "chat"] as const;
export type DecisionWire = (typeof DECISION_WIRES)[number];

/** A decision model of a provider that is already connected. Address and key come from its route. */
export type DecisionModelRef = SystemSubagentModelRef & { wire: DecisionWire };

/**
 * A decision model the user added. Consent belongs to exactly this provider, address and model: the reference names all
 * three, and a route that changed since is refused before anything is sent.
 */
export interface DecisionModelEntry {
  ref: DecisionModelRef;
  /** The most text the model or its server accepts in one request, questions included. */
  inputLimitBytes: number;
  /** A fact about the model, not the address: a server on this computer can pass a model on to a service elsewhere. */
  runsOnThisComputer: boolean;
  /** When the user agreed that content may leave the computer for this model. */
  consentedAt?: string;
}

type DecisionFailureReason =
  | "timeout"
  | "cancelled"
  | "unreachable"
  | "unauthorized"
  | "rate-limited"
  | "too-large"
  | "refused"
  | "invalid"
  /** The provider is not connected, its address changed, or it no longer offers the model. */
  | "unavailable";

export interface DecisionFailure {
  kind: "failed";
  reason: DecisionFailureReason;
  /** The HTTP status, when the server answered with one. */
  status?: number;
}

export type DecisionModelsReadResult = { ok: true; models: DecisionModelEntry[] };
type DecisionModelRefusal =
  | { ok: false; error: "invalid-decision-model" | "decision-model-limit" | "decision-model-consent-required" }
  | { ok: false; error: "decision-model-check-failed"; reason: DecisionFailureReason; status?: number };
export type DecisionModelCheckResult = { ok: true; latencyMs: number } | DecisionModelRefusal;
/** What the page sends to add a model. `consent` is the user's answer to sending content to a service. */
export type DecisionModelDraft = Pick<DecisionModelEntry, "ref" | "inputLimitBytes" | "runsOnThisComputer"> & { consent?: boolean };
export type DecisionModelRemoveResult = DecisionModelsReadResult | DecisionModelRefusal;
export type DecisionModelAddResult = { ok: true; latencyMs: number; models: DecisionModelEntry[] } | DecisionModelRefusal;

export const MAX_DECISION_MODELS = 16;
const MAX_INPUT_LIMIT_BYTES = 4 * 1024 * 1024;

export function isDecisionModelRef(value: unknown): value is DecisionModelRef {
  return isSystemSubagentModelRef(value) && value.route !== undefined
    && "wire" in value && (DECISION_WIRES as readonly unknown[]).includes(value.wire);
}

export function isDecisionInputLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_INPUT_LIMIT_BYTES;
}

export function sameDecisionModel(a: DecisionModelRef, b: DecisionModelRef): boolean {
  return a.wire === b.wire && systemSubagentModelKey(a) === systemSubagentModelKey(b);
}

/** Whether conversation content may be sent to the model. */
export function mayReceiveContent(entry: Pick<DecisionModelEntry, "runsOnThisComputer" | "consentedAt">): boolean {
  return entry.runsOnThisComputer || entry.consentedAt !== undefined;
}

function normalizeEntry(value: unknown): DecisionModelEntry | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { ref, inputLimitBytes, runsOnThisComputer, consentedAt } = value as Record<string, unknown>;
  if (!isDecisionModelRef(ref) || !isDecisionInputLimit(inputLimitBytes)) return undefined;
  const entry: DecisionModelEntry = {
    ref,
    inputLimitBytes,
    runsOnThisComputer: runsOnThisComputer === true,
    ...(typeof consentedAt === "string" && Number.isFinite(Date.parse(consentedAt)) ? { consentedAt } : {}),
  };
  return mayReceiveContent(entry) ? entry : undefined;
}

/** Keep only complete entries that may receive content, each model once. */
export function normalizeDecisionModels(value: unknown): DecisionModelEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: DecisionModelEntry[] = [];
  for (const item of value) {
    const entry = normalizeEntry(item);
    if (entry && entries.length < MAX_DECISION_MODELS && !entries.some((kept) => sameDecisionModel(kept.ref, entry.ref))) entries.push(entry);
  }
  return entries;
}
