import type { TranslateFn } from "../../../i18n/translate.js";
import { agentSetupModelOf, sameAgentSetupModel, type AgentSetupFile, type AgentSetupModel, type AgentSetupSource } from "../../../shared/agent-setup-file.js";
import type { ChatRouteRef } from "../../../shared/chat-route.js";
import type { DecisionModelRef } from "../../../shared/decision-model.js";
import type { SafetyFilterSettings } from "../../../shared/safety-filter.js";
import { isLLMVendor } from "../../../shared/llm-vendor-defaults.js";
import { marketplaceProviderPresetSecretId } from "../../../shared/marketplace-package-assets.js";
import { isSubscriptionRuntimeId } from "../../../shared/subscription-runtime.js";
import { requirePersistedResult } from "../hooks/use-settings-persistence.js";
import { choiceOfRow } from "../hooks/use-conversation-model.js";
import type { AveApi } from "../types.js";
import { formatIpcError } from "../format-ipc-error.js";
import { announceModelByTaskOn } from "../onboarding/guide-signals.js";
import { apiProviderId, getVendorInfo, type UnifiedModelOption } from "./model-options.js";

/** A summary model chosen before models had addresses, which today's settings cannot name. */
type OldCompaction = { compactionModel: string; compactionModelRoute: string };
export type SetupNow = AgentSetupSource & { oldCompaction?: OldCompaction };

/** What is known about a provider's models: asked and not answered yet, not to be had, or as listed. */
export type ListState = "waiting" | "failed" | "known";

/** Settings to write; what is absent stays. */
export type SetupChange = { oldCompaction?: OldCompaction } & { [Part in keyof AgentSetupSource]?: AgentSetupSource[Part] extends boolean ? boolean
  : Part extends "orchestrator" | "safetyFilter" ? Partial<AgentSetupSource[Part]> : AgentSetupSource[Part] };

export type PresetId = "base" | "save" | "care";

/** One setting that a preset or a file names differently from how it is now. */
export interface PlanRow {
  id: string;
  label: string;
  from: string;
  to: string;
  /** `change` is written. The others say why not: nothing is chosen yet, a file may not do it, or the file does not fit this computer. */
  state: "change" | "needed" | "by-hand" | "missing" | "waiting" | "unlisted" | "other-model";
  /** The filter is on and stops less afterwards. */
  weaker?: boolean;
  set?: SetupChange;
  /** A model of this computer's list; its route is asked for when the plan is applied. */
  pick?: { field: "easy" | "compaction" | "memoryManager"; value: string };
}

const onOff = (t: TranslateFn, on: boolean) => t(on ? "agentPresets.on" : "agentPresets.off");
const modeText = (t: TranslateFn, mode: "same" | "by-task") => t(mode === "same" ? "agentSetup.same" : "agentSetup.byTask");
const percent = (part: number) => `${Math.round(part * 100)}%`;

function modelText(model: AgentSetupModel, options: readonly UnifiedModelOption[] = []): string {
  const option = optionOf(model, options);
  const provider = option?.providerLabel
    ?? [isLLMVendor(model.provider) ? getVendorInfo(model.provider).label : model.provider, ...(model.preset === undefined ? [] : [model.preset])].join(" · ");
  return model.model === undefined ? provider : `${model.model} · ${provider}`;
}

/** The row of this computer's list with that name. Its address is this computer's own. */
function optionOf(model: AgentSetupModel, options: readonly UnifiedModelOption[]): UnifiedModelOption | undefined {
  return options.find((option) => {
    const choice = option.blocked ? null : choiceOfRow(option.value);
    if (choice?.kind === "subscription") return sameAgentSetupModel(model, agentSetupModelOf(choice as Extract<ChatRouteRef, { kind: "subscription" }>));
    return choice?.kind === "api" && sameAgentSetupModel(model, {
      provider: choice.vendor, model: choice.model,
      ...(choice.marketplaceProviderPresetId === undefined ? {} : { preset: choice.marketplaceProviderPresetId }),
    });
  });
}

/** Which preset the settings amount to now, or null for a setup of the person's own. */
export function currentPreset({ orchestrator, safetyFilter }: Pick<AgentSetupSource, "orchestrator" | "safetyFilter">): PresetId | null {
  if (orchestrator.mode === "by-task") return safetyFilter.on ? null : "save";
  if (!safetyFilter.on) return "base";
  return safetyFilter.web && safetyFilter.extensions ? "care" : null;
}

/** What a preset changes. It turns on only what already has a tested model that the person agreed to. */
export function planPreset(t: TranslateFn, preset: PresetId, now: AgentSetupSource, ready: {
  judge: boolean; filterJudge: boolean; proposedEasy: ChatRouteRef | null;
}): PlanRow[] {
  const { orchestrator, safetyFilter } = now;
  const rows: PlanRow[] = [];
  const mode = preset === "save" ? "by-task" : "same";
  if (preset === "save" && !ready.judge) {
    rows.push({ id: "orchestrator.judge", label: t("agentSetup.judge"), from: "", to: "", state: "needed" });
  }
  if (preset === "save" && !orchestrator.easy) {
    const { proposedEasy } = ready;
    rows.push({ id: "orchestrator.easy", label: t("agentSetup.easy"), from: t("agentPresets.none"), ...(proposedEasy
      ? { to: modelText(agentSetupModelOf(proposedEasy)), state: "change", set: { orchestrator: { easy: proposedEasy } } }
      : { to: "", state: "needed" }) });
  }
  if (orchestrator.mode !== mode) {
    rows.push({ id: "orchestrator.mode", label: t("agentSetup.mode"), from: modeText(t, orchestrator.mode), to: modeText(t, mode),
      state: "change", set: { orchestrator: { mode } } });
  }
  const on = preset === "care";
  if (on && !ready.filterJudge) rows.push({ id: "safetyFilter.judge", label: t("agentPresets.filterJudge"), from: "", to: "", state: "needed" });
  for (const part of on ? ["on", "web", "extensions"] as const : ["on"] as const) {
    if (safetyFilter[part] !== on) rows.push(filterRow(t, now, part, on));
  }
  return rows;
}

const FILTER_TEXT = {
  on: "safetyFilter.title", web: "safetyFilter.web", extensions: "safetyFilter.extensions",
  hideFrom: "safetyFilter.hideFrom", unchecked: "safetyFilter.unchecked",
} as const;

function filterRow<Part extends keyof typeof FILTER_TEXT>(t: TranslateFn, { safetyFilter }: AgentSetupSource, part: Part, next: SafetyFilterSettings[Part]): PlanRow {
  const text = (value: SafetyFilterSettings[keyof typeof FILTER_TEXT]) => typeof value === "boolean" ? onOff(t, value)
    : typeof value === "number" ? percent(value) : t(value === "pass" ? "safetyFilter.uncheckedPass" : "safetyFilter.uncheckedHide");
  const weaker = safetyFilter.on && (next === false || next === "pass" || (typeof next === "number" && next > safetyFilter.hideFrom));
  return {
    id: `safetyFilter.${part}`, label: part === "on" ? t(FILTER_TEXT.on) : `${t(FILTER_TEXT.on)} · ${t(FILTER_TEXT[part])}`, from: text(safetyFilter[part]), to: text(next), state: "change",
    ...(weaker ? { weaker } : {}), set: { safetyFilter: { [part]: next } },
  };
}

const MISSING = { waiting: "waiting", failed: "unlisted", known: "missing" } as const satisfies Record<ListState, PlanRow["state"]>;

const providerIdOf = ({ provider, preset }: AgentSetupModel) => isSubscriptionRuntimeId(provider) ? provider
  : apiProviderId(preset === undefined ? provider : marketplaceProviderPresetSecretId(preset));

/** What a file from elsewhere would change here. It never turns on the choice by task or the filter and never names their models:
 * those need the test and the person's own agreement. */
export function planFile(t: TranslateFn, { orchestrator: wanted, safetyFilter: filter, jobs, idle }: AgentSetupFile, now: SetupNow,
  options: readonly UnifiedModelOption[], listOf: (providerId: string) => ListState): PlanRow[] {
  const { orchestrator, safetyFilter } = now;
  const rows: PlanRow[] = [];
  const modelRow = (field: NonNullable<PlanRow["pick"]>["field"], id: string, label: string, next: AgentSetupModel | null | undefined, unset: string) => {
    const ref = field === "easy" ? orchestrator.easy : now[field];
    const current = ref ? agentSetupModelOf(ref) : null;
    if (next === undefined || sameAgentSetupModel(current, next)) return;
    const old = field === "compaction" ? now.oldCompaction?.compactionModel : undefined;
    const row = { id, label, from: current ? modelText(current, options) : old ?? unset, to: next ? modelText(next, options) : unset };
    const option = next && optionOf(next, options);
    // The app's own jobs cannot run on a subscription.
    const usable = option && (field === "easy" || !isSubscriptionRuntimeId(option.providerId));
    if (next === null) rows.push({ ...row, state: "change", set: { [field]: null } });
    else rows.push(usable ? { ...row, state: "change", pick: { field, value: option.value } } : { ...row, state: option ? "missing" : MISSING[listOf(providerIdOf(next))] });
  };
  const judgeRow = (id: string, label: string, next: AgentSetupModel | undefined, ref: DecisionModelRef | undefined) => {
    if (!next || (ref && sameAgentSetupModel(next, agentSetupModelOf(ref)))) return;
    rows.push({ id, label, from: "", to: modelText(next, options), state: "by-hand" });
  };

  judgeRow("orchestrator.judge", t("agentSetup.judge"), wanted.judge, orchestrator.judge);
  if (wanted.mode !== undefined && wanted.mode !== orchestrator.mode) {
    rows.push({ id: "orchestrator.mode", label: t("agentSetup.mode"), from: modeText(t, orchestrator.mode), to: modeText(t, wanted.mode),
      ...(wanted.mode === "same" ? { state: "change", set: { orchestrator: { mode: "same" } } } : { state: "by-hand" }) });
  }
  modelRow("easy", "orchestrator.easy", t("agentSetup.easy"), wanted.easy, t("agentPresets.none"));
  if (wanted.raise !== undefined && wanted.raise !== orchestrator.raise) {
    rows.push({ id: "orchestrator.raise", label: t("agentSetup.raise"), from: onOff(t, orchestrator.raise), to: onOff(t, wanted.raise),
      state: "change", set: { orchestrator: { raise: wanted.raise } } });
  }

  judgeRow("safetyFilter.judge", t("agentPresets.filterJudge"), filter.judge, safetyFilter.judge);
  if (filter.on !== undefined && filter.on !== safetyFilter.on) {
    rows.push({ id: "safetyFilter.on", label: t("safetyFilter.title"), from: onOff(t, safetyFilter.on), to: onOff(t, filter.on), state: "by-hand" });
  }
  for (const part of ["web", "extensions", "hideFrom", "unchecked"] as const) {
    const next = filter[part];
    if (next === undefined || next === safetyFilter[part]) continue;
    const row = filterRow(t, now, part, next);
    // A probability means something only for the model it was measured with.
    const fits = part !== "hideFrom" || (filter.judge !== undefined && safetyFilter.judge !== undefined
      && sameAgentSetupModel(filter.judge, agentSetupModelOf(safetyFilter.judge)));
    rows.push(fits ? row : { id: row.id, label: row.label, from: row.from, to: row.to, state: "other-model" });
  }

  const chatModel = t("agentPresets.chatModel");
  modelRow("compaction", "llm.compactionModelSelection", t("agentSetup.compaction"), jobs.compaction, chatModel);
  modelRow("memoryManager", "llm.memoryManagerModelSelection", t("agentSetup.memoryManager"), jobs.memoryManager, chatModel);
  for (const [field, label, next] of [
    ["idlePreferenceRefresh", "chatTab.idleRefreshLabel", idle.preferenceRefresh],
    ["idleMemoryConsolidation", "chatTab.idleMemoryConsolidationLabel", idle.memoryConsolidation],
  ] as const) {
    if (next === undefined || next === now[field]) continue;
    rows.push({ id: `features.${field}`, label: t(label), from: onOff(t, now[field]), to: onOff(t, next), state: "change", set: { [field]: next } });
  }
  return rows;
}

/** The writes of a plan, with each picked model's route as this computer has it; null when one is gone meanwhile. */
export async function changeOf(api: Pick<AveApi, "chatRoute">, rows: readonly PlanRow[]): Promise<SetupChange | null> {
  const change: SetupChange = {};
  const add = ({ orchestrator, safetyFilter, ...rest }: SetupChange) => {
    Object.assign(change, rest);
    if (orchestrator) change.orchestrator = { ...change.orchestrator, ...orchestrator };
    if (safetyFilter) change.safetyFilter = { ...change.safetyFilter, ...safetyFilter };
  };
  for (const { state, set, pick } of rows) {
    if (state !== "change") continue;
    if (set) add(set);
    if (!pick) continue;
    const choice = choiceOfRow(pick.value);
    const result = choice && await api.chatRoute(choice);
    if (!result?.ok) return null;
    if (pick.field === "easy") add({ orchestrator: { easy: result.route } });
    else if (result.route.kind !== "api") return null;
    else {
      const { vendor, model, route } = result.route;
      add({ [pick.field]: { vendor, model, route } });
    }
  }
  return change;
}

const keysOf = <T extends object>(value: T) => Object.keys(value) as (keyof T)[];
const partOf = <T extends object>(whole: T, change: Partial<T>): Partial<T> =>
  Object.fromEntries(keysOf(change).map((key) => [key, whole[key]])) as Partial<T>;

/** The present values of everything a change touches, which is what undoes it. */
export function beforeOf(now: SetupNow, { orchestrator, safetyFilter, ...rest }: SetupChange): SetupChange {
  return {
    ...partOf(now, rest as Partial<SetupNow>),
    ...(rest.compaction !== undefined && now.oldCompaction ? { oldCompaction: now.oldCompaction } : {}),
    ...(orchestrator ? { orchestrator: partOf(now.orchestrator, orchestrator) } : {}),
    ...(safetyFilter ? { safetyFilter: partOf(now.safetyFilter, safetyFilter) } : {}),
  };
}

/** Whether the settings are still as a change left them. An undo after that would take back a later choice of the person. */
export const stillHolds = (now: SetupNow, change: SetupChange): boolean => sameChange(beforeOf(now, change), change);

/** Whether a change turns something on whose model is not there any more, such as an undo after the model was removed. */
export const lacksModel = (now: AgentSetupSource, { orchestrator, safetyFilter }: SetupChange, ready: { judge: boolean; filterJudge: boolean }): boolean =>
  (orchestrator?.mode === "by-task" && !(ready.judge && (orchestrator.easy ?? now.orchestrator.easy))) || (safetyFilter?.on === true && !ready.filterJudge);

/** Routes are compared by name: main may write the same one with its fields in another order. */
const sameChange = (a: SetupChange, b: SetupChange): boolean => {
  const plain = (_key: string, value: unknown) => value && typeof value === "object" && ("vendor" in value || "provider" in value)
    ? agentSetupModelOf(value as ChatRouteRef) : value ?? null;
  const text = ({ orchestrator = {}, safetyFilter = {}, ...rest }: SetupChange) =>
    [orchestrator, safetyFilter, rest].map((part) => JSON.stringify(Object.entries(part).sort(([x], [y]) => x < y ? -1 : 1), plain)).join("\n");
  return text(a) === text(b);
};

/** Writes a change, and what was there before when a part of it is refused. */
export async function writeOrPutBack(api: AveApi, change: SetupChange, before: SetupChange): Promise<string | null> {
  let refused: string | null;
  try {
    refused = await writeSetup(api, change);
  } catch (error) {
    await writeSetup(api, before);
    throw error;
  }
  if (refused !== null) await writeSetup(api, before);
  return refused;
}

/** Writes a change through the same calls as the rows of the page, so main refuses here what it refuses there. Answers null, or why
 * one part was refused. */
async function writeSetup(api: AveApi, change: SetupChange): Promise<string | null> {
  const { orchestrator, safetyFilter, compaction, oldCompaction, memoryManager, ...features } = change;
  if (safetyFilter) {
    const { settings } = await api.safetyFilter();
    const result = await api.safetyFilterSet({ ...settings, ...safetyFilter });
    if (!result.ok) return formatIpcError(result.error, undefined);
  }
  if (orchestrator) {
    const { settings } = await api.orchestrator();
    const result = await api.orchestratorSet({ ...settings, ...orchestrator });
    if (!result.ok) return formatIpcError(result.error, undefined);
    if (result.settings.mode === "by-task") announceModelByTaskOn();
  }
  const llm = {
    ...(oldCompaction ?? (compaction === undefined ? {} : { compactionModelSelection: compaction })),
    ...(memoryManager === undefined ? {} : { memoryManagerModelSelection: memoryManager }),
  };
  if (Object.keys(llm).length + Object.keys(features).length > 0) {
    requirePersistedResult(await api.updateSettings({ ...(Object.keys(llm).length ? { llm } : {}), ...(Object.keys(features).length ? { features } : {}) }));
  }
  return null;
}
