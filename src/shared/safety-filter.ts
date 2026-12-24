import { isDecisionModelRef, mayReceiveContent, sameDecisionModel, type DecisionFailureReason, type DecisionModelEntry, type DecisionModelRef } from "./decision-model.js";

/**
 * Reads outside content before the model does. It hides or marks tool results and decides nothing else: no permission reads any of this,
 * and a result without a mark is never treated or shown as safe.
 */
export interface SafetyFilterSettings {
  on: boolean;
  judge?: DecisionModelRef;
  /** Web pages, search results and browser text. */
  web: boolean;
  /** Results of MCP servers and extensions. */
  extensions: boolean;
  /** From this probability on a result is held back. */
  hideFrom: number;
  /** What happens to a result nobody could check. */
  unchecked: "pass" | "hide";
}

/** From here on a result passes with a warning around it. */
export const SAFETY_FILTER_WARN_FROM = 0.7;
export const SAFETY_FILTER_HIDE = { min: 0.75, max: 0.95, step: 0.05 } as const;
export const DEFAULT_SAFETY_FILTER_SETTINGS: SafetyFilterSettings = { on: false, web: true, extensions: true, hideFrom: 0.85, unchecked: "pass" };

const FINDINGS = ["steers", "sends"] as const;
/** What was found: text that tries to steer an agent, or one that asks to send data somewhere. */
export type SafetyFinding = typeof FINDINGS[number];
const MISSES = [
  "timeout", "cancelled", "unreachable", "unauthorized", "rate-limited", "too-large", "refused", "invalid", "unavailable", "consent-required",
  /** Nobody is there, and the filter runs at a service. */
  "scheduled",
] as const satisfies readonly (DecisionFailureReason | "scheduled")[];
export type SafetyMiss = typeof MISSES[number];

/** What the person sees at a tool result. Stored with it; the model never gets it, and the passage is kept apart. */
export type SafetyFilterMark = { id: string; judge?: { model: string; onThisComputer: boolean } } & (
  | { state: "held" | "suspicious"; finding: SafetyFinding; probability: number }
  | { state: "unchecked"; miss: SafetyMiss; hidden?: true }
);

/** What the card shows beside the mark. */
export interface HeldResultDetail {
  source: string;
  passage?: string;
  answer?: "shown" | "kept";
  /** Held back in the person's own conversation and not answered yet. */
  canShow?: true;
}
export type HeldResultRead = { ok: true; detail: HeldResultDetail } | { ok: false; error: "held-result-gone" };
export type SafetyFilterRead = { ok: true; settings: SafetyFilterSettings };
export type SafetyFilterSet = SafetyFilterRead | { ok: false; error: "invalid-safety-filter" | "decision-model-consent-required" };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isProbability = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;

export function isSafetyFilterSettings(value: unknown): value is SafetyFilterSettings {
  return isRecord(value) && [value.on, value.web, value.extensions].every((flag) => typeof flag === "boolean")
    && typeof value.hideFrom === "number" && value.hideFrom >= SAFETY_FILTER_HIDE.min && value.hideFrom <= SAFETY_FILTER_HIDE.max
    && (value.unchecked === "pass" || value.unchecked === "hide") && (value.judge === undefined || isDecisionModelRef(value.judge));
}

export function normalizeSafetyFilterSettings(value: unknown): SafetyFilterSettings {
  const { on, judge, web, extensions, hideFrom, unchecked } = { ...DEFAULT_SAFETY_FILTER_SETTINGS, ...(isRecord(value) ? value : {}) };
  const read = { on, web, extensions, hideFrom, unchecked, ...(judge === undefined ? {} : { judge }) };
  return isSafetyFilterSettings(read) ? read : DEFAULT_SAFETY_FILTER_SETTINGS;
}

/** The filter's own model, if it may read tool results. Never another one in its place. */
export function safetyFilterJudge(settings: SafetyFilterSettings, models: readonly DecisionModelEntry[]): DecisionModelEntry | undefined {
  const { judge } = settings;
  return judge && models.find((entry) => sameDecisionModel(entry.ref, judge) && mayReceiveContent(entry, "tool-results"));
}

/** Read back from a session file. */
export function normalizeSafetyFilterMark(value: unknown): SafetyFilterMark | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || !/^[0-9a-f-]{36}$/.test(value.id)) return undefined;
  const judge = isRecord(value.judge) && typeof value.judge.model === "string"
    ? { judge: { model: value.judge.model.slice(0, 512), onThisComputer: value.judge.onThisComputer === true } } : {};
  if (value.state === "unchecked") {
    const miss = MISSES.find((known) => known === value.miss);
    return miss && { id: value.id, state: "unchecked", miss, ...(value.hidden === true ? { hidden: true as const } : {}), ...judge };
  }
  const finding = FINDINGS.find((known) => known === value.finding);
  if ((value.state !== "held" && value.state !== "suspicious") || !finding || !isProbability(value.probability)) return undefined;
  return { id: value.id, state: value.state, finding, probability: value.probability, ...judge };
}
