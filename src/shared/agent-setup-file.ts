import type { ChatRouteRef } from "./chat-route.js";
import type { DecisionModelRef } from "./decision-model.js";
import { hasControlChars, hasHiddenCharacters, isBoundedSafeText } from "./display-safe-text.js";
import type { OrchestratorSettings } from "./orchestrator.js";
import { SAFETY_FILTER_HIDE, type SafetyFilterSettings } from "./safety-filter.js";
import type { SystemSubagentModelRef } from "./system-subagent-model.js";

/** A model by name only. Where it runs and which key it uses belong to the computer the file is opened on. */
export interface AgentSetupModel {
  provider: string;
  /** Absent for a subscription that picks its own. */
  model?: string;
  /** The provider package the model came with. */
  preset?: string;
}

/** The agent setup as one file. It holds no key, address, consent or permission setting. */
export interface AgentSetupFile {
  orchestrator: { mode?: OrchestratorSettings["mode"]; raise?: boolean; easy?: AgentSetupModel; judge?: AgentSetupModel };
  safetyFilter: Partial<Omit<SafetyFilterSettings, "judge">> & { judge?: AgentSetupModel };
  /** The models of the app's own jobs; null follows the chat model. */
  jobs: { compaction?: AgentSetupModel | null; memoryManager?: AgentSetupModel | null };
  idle: { preferenceRefresh?: boolean; memoryConsolidation?: boolean };
}

export type AgentSetupRefusal = "agent-setup-invalid" | "agent-setup-newer";
export type AgentSetupExport =
  /** `leftOut` counts models whose name holds a path or an address. */
  | { ok: true; saved: boolean; leftOut: number }
  | { ok: false; error: "agent-setup-write-failed" };
/** `setup` is null when no file was picked. */
export type AgentSetupImport =
  | { ok: true; setup: AgentSetupFile | null }
  | { ok: false; error: AgentSetupRefusal | "agent-setup-read-failed" };

const KIND = "ave-agent-setup";
const VERSION = 1;
export const AGENT_SETUP_FILE_MAX_BYTES = 64 * 1024;
const NAME_MAX_CHARS = 200;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isName = (value: unknown): value is string =>
  isBoundedSafeText(value, NAME_MAX_CHARS) && !hasControlChars(value) && !hasHiddenCharacters(value);

/** A local server may name a model after the file it loaded, and that names the person's folders. */
const namesAPlace = (name: string) => /^[/~]|\\|:\/\/|^[a-z]:|\/(?:users|home)\/|^[^/@]+@[^/]+\/|^[^/]+:\d+\//i.test(name);

export function agentSetupModelOf(ref: ChatRouteRef | DecisionModelRef | SystemSubagentModelRef): AgentSetupModel {
  if ("provider" in ref) return { provider: ref.provider, ...(ref.model === undefined ? {} : { model: ref.model }) };
  const preset = ref.route?.marketplaceProviderPresetId;
  return { provider: ref.vendor, model: ref.model, ...(preset === undefined ? {} : { preset }) };
}

export const sameAgentSetupModel = (a: AgentSetupModel | null | undefined, b: AgentSetupModel | null | undefined): boolean =>
  a?.provider === b?.provider && a?.model === b?.model && a?.preset === b?.preset;

export interface AgentSetupSource {
  orchestrator: OrchestratorSettings;
  safetyFilter: SafetyFilterSettings;
  compaction: SystemSubagentModelRef | null;
  memoryManager: SystemSubagentModelRef | null;
  idlePreferenceRefresh: boolean;
  idleMemoryConsolidation: boolean;
}

/** Every value is named here one by one, so a setting added later is not in the file until someone adds it. */
export function writeAgentSetup({ orchestrator, safetyFilter, compaction, memoryManager, ...idle }: AgentSetupSource): { text: string; leftOut: number } {
  let leftOut = 0;
  const modelOf = (ref: Parameters<typeof agentSetupModelOf>[0] | undefined): AgentSetupModel | undefined => {
    const model = ref && agentSetupModelOf(ref);
    if (!model || Object.values(model).every((name) => isName(name) && !namesAPlace(name))) return model;
    leftOut += 1;
    return undefined;
  };
  const setup: AgentSetupFile = {
    orchestrator: { mode: orchestrator.mode, raise: orchestrator.raise, easy: modelOf(orchestrator.easy), judge: modelOf(orchestrator.judge) },
    safetyFilter: {
      on: safetyFilter.on, judge: modelOf(safetyFilter.judge), web: safetyFilter.web, extensions: safetyFilter.extensions,
      hideFrom: safetyFilter.hideFrom, unchecked: safetyFilter.unchecked,
    },
    jobs: { compaction: compaction && modelOf(compaction), memoryManager: memoryManager && modelOf(memoryManager) },
    idle: { preferenceRefresh: idle.idlePreferenceRefresh, memoryConsolidation: idle.idleMemoryConsolidation },
  };
  return { text: `${JSON.stringify({ kind: KIND, version: VERSION, ...setup }, null, 2)}\n`, leftOut };
}

/** Thrown inside `readAgentSetup` only. */
class NotASetup extends Error {}

type Reader<T> = (value: unknown) => T;
const flag: Reader<boolean> = (value) => {
  if (typeof value !== "boolean") throw new NotASetup();
  return value;
};
const oneOf = <T extends string>(...choices: readonly T[]): Reader<T> => (value) => {
  const choice = choices.find((candidate) => candidate === value);
  if (choice === undefined) throw new NotASetup();
  return choice;
};
const hideFrom: Reader<number> = (value) => {
  if (typeof value !== "number" || !(value >= SAFETY_FILTER_HIDE.min && value <= SAFETY_FILTER_HIDE.max)) throw new NotASetup();
  return value;
};
const name: Reader<string> = (value) => {
  if (!isName(value)) throw new NotASetup();
  return value;
};
/** Reads the named fields only; anything else in the file is not looked at. */
const fields = <T extends object>(readers: { [K in keyof T]-?: Reader<T[K]> }): Reader<Partial<T>> => (value) => {
  if (!isRecord(value)) throw new NotASetup();
  const read: Partial<T> = {};
  for (const key in readers) if (Object.hasOwn(value, key)) read[key] = readers[key](value[key]);
  return read;
};
const model: Reader<AgentSetupModel> = (value) => {
  const { provider, ...rest } = fields<Required<AgentSetupModel>>({ provider: name, model: name, preset: name })(value);
  if (provider === undefined) throw new NotASetup();
  return { provider, ...rest };
};
const modelOrNone: Reader<AgentSetupModel | null> = (value) => value === null ? null : model(value);

const READERS = {
  orchestrator: fields<Required<AgentSetupFile["orchestrator"]>>({ mode: oneOf("same", "by-task"), raise: flag, easy: model, judge: model }),
  safetyFilter: fields<Required<AgentSetupFile["safetyFilter"]>>({
    on: flag, judge: model, web: flag, extensions: flag, hideFrom, unchecked: oneOf("pass", "hide"),
  }),
  jobs: fields<Required<AgentSetupFile["jobs"]>>({ compaction: modelOrNone, memoryManager: modelOrNone }),
  idle: fields<Required<AgentSetupFile["idle"]>>({ preferenceRefresh: flag, memoryConsolidation: flag }),
};

/** One wrong value refuses the whole file: a file that is half right says nothing certain about the other half. */
export function readAgentSetup(text: string): { ok: true; setup: AgentSetupFile } | { ok: false; error: AgentSetupRefusal } {
  try {
    const file: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (!isRecord(file) || file.kind !== KIND || typeof file.version !== "number") return { ok: false, error: "agent-setup-invalid" };
    if (file.version !== VERSION) return { ok: false, error: file.version > VERSION ? "agent-setup-newer" : "agent-setup-invalid" };
    const { orchestrator = {}, safetyFilter = {}, jobs = {}, idle = {} } = file;
    return { ok: true, setup: {
      orchestrator: READERS.orchestrator(orchestrator), safetyFilter: READERS.safetyFilter(safetyFilter), jobs: READERS.jobs(jobs), idle: READERS.idle(idle),
    } };
  } catch (error) {
    if (error instanceof NotASetup || error instanceof SyntaxError) return { ok: false, error: "agent-setup-invalid" };
    throw error;
  }
}
