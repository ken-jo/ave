import { isLoopbackUrlHostname } from "./loopback-url.js";
import type { ModelKind } from "./model-kind.js";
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
  /** Stated with the model. A loopback address is required but proves nothing: a server there can pass a model on to a service. */
  runsOnThisComputer: boolean;
  /** When the user agreed that messages to judge may leave the computer for this model. */
  consentedAt?: string;
  /** The same for tool results, which the safety filter reads. Neither agreement covers the other. */
  resultsConsentedAt?: string;
}

export type DecisionFailureReason =
  | "timeout"
  | "cancelled"
  | "unreachable"
  | "unauthorized"
  | "rate-limited"
  | "too-large"
  | "refused"
  | "invalid"
  /** The provider is not connected, its address changed, or it no longer offers the model. */
  | "unavailable"
  /** The user has not agreed that content may leave the computer for this model. */
  | "consent-required";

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
/** `tooSlow`: it works, but not within the time a message waits for it. */
export interface DecisionModelCheck { latencyMs: number; tooSlow?: true }
export type DecisionModelCheckResult = ({ ok: true } & DecisionModelCheck) | DecisionModelRefusal;
/** What the page sends to add a model. `consent` is the user's answer to sending the content of these `uses` to a service. */
export type DecisionModelDraft = Pick<DecisionModelEntry, "ref" | "inputLimitBytes" | "runsOnThisComputer"> & { consent?: boolean; uses?: readonly DecisionUse[] };
export type DecisionModelRemoveResult = DecisionModelsReadResult | DecisionModelRefusal;
export type DecisionModelAddResult = ({ ok: true; models: DecisionModelEntry[] } & DecisionModelCheck) | DecisionModelRefusal;

/** What the page states as input limit: what a local server accepts by default, and far more than one message to judge. */
export const DECISION_INPUT_LIMIT_BYTES = 64 * 1024;

/** The ways to ask a model the person picked, best first. A listing names the kind but not the request shape, so the test question finds it. */
export function decisionWiresFor(kinds: readonly ModelKind[] | undefined): DecisionWire[] {
  if (!kinds) return ["openai-decisions", "systemone", "chat"];
  return [...(kinds.includes("decision") ? ["openai-decisions", "systemone"] as const : []), ...(kinds.includes("chat") ? ["chat"] as const : [])];
}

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

export function hasLoopbackAddress(ref: DecisionModelRef): boolean {
  return isLoopbackUrlHostname(URL.parse(ref.route?.baseUrl ?? "")?.hostname ?? "");
}

/** What a request carries out of the conversation. `test` is the fixed question, which holds none of it. */
export type DecisionUse = "message" | "tool-results";
export type DecisionContent = DecisionUse | "test";

/** Whether this content may be sent to the model. */
export function mayReceiveContent({ ref, runsOnThisComputer, consentedAt, resultsConsentedAt }: DecisionModelEntry, content: DecisionContent = "message"): boolean {
  if (runsOnThisComputer && hasLoopbackAddress(ref)) return true;
  return (content !== "tool-results" && consentedAt !== undefined) || (content !== "message" && resultsConsentedAt !== undefined);
}

const isTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

function normalizeEntry(value: unknown): DecisionModelEntry | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { ref, inputLimitBytes, runsOnThisComputer, consentedAt, resultsConsentedAt } = value as Record<string, unknown>;
  if (!isDecisionModelRef(ref) || !isDecisionInputLimit(inputLimitBytes)) return undefined;
  const entry: DecisionModelEntry = {
    ref,
    inputLimitBytes,
    runsOnThisComputer: runsOnThisComputer === true && hasLoopbackAddress(ref),
    ...(isTime(consentedAt) ? { consentedAt } : {}),
    ...(isTime(resultsConsentedAt) ? { resultsConsentedAt } : {}),
  };
  return mayReceiveContent(entry, "test") ? entry : undefined;
}

/** The entry without one of its uses, or undefined when no other use holds it. */
export function withoutUse(entry: DecisionModelEntry, use: DecisionUse, isOtherUseOn: boolean): DecisionModelEntry | undefined {
  if (!isOtherUseOn) return undefined;
  const { consentedAt, resultsConsentedAt, ...rest } = entry;
  return normalizeEntry(use === "message" ? { ...rest, resultsConsentedAt } : { ...rest, consentedAt });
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
