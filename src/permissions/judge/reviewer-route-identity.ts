// What a selected permission reviewer model runs on, as far as the chat's `llm` settings can move it. The Settings pipeline
// compares it before and after a patch to decide whether the reviewer must be re-wired; the app-control API compares it
// before and after a proposed chat-model write and refuses the write when it would differ.
import type { LLMSettings, MarketplaceSettings } from "../../data/settings-store.js";
import { systemSubagentCurrentRouteIdentity } from "../../engine/system-subagent-route.js";
import { judgeModelCatalogFrom } from "./judge-model-catalog.js";
import type { StoredJudgeModelRef } from "../permission-settings-store.js";

/** The reviewer model and chain-stage models the stored judge settings name (`readJudgeStoredModels`). */
export interface StoredJudgeModels {
  reviewer: StoredJudgeModelRef | null;
  stages: Array<StoredJudgeModelRef | null>;
}

export interface SelectedReviewerRouteState {
  /** Present when a reviewer model is selected: whether the catalogue offers it under these settings. */
  reviewerModelAvailable?: boolean;
  reviewerRoute?: ReturnType<typeof routeStateOf>;
  stageModelsAvailable?: Array<boolean | null>;
  stageModelRoutes?: Array<ReturnType<typeof routeStateOf> | null>;
}

function routeStateOf(
  llm: LLMSettings,
  installedProviderPresets: MarketplaceSettings["installedProviderPresets"],
  ref: StoredJudgeModelRef,
) {
  const preset = installedProviderPresets?.find((entry) => entry.providerId === ref.route?.marketplaceProviderPresetId);
  return {
    saved: ref.route ?? null,
    current: systemSubagentCurrentRouteIdentity(llm, installedProviderPresets, ref.vendor, ref.route?.marketplaceProviderPresetId),
    configuredModel: ref.vendor !== llm.provider ? llm.vendors?.[ref.vendor]?.model ?? null : null,
    presetPolicy: preset ? {
      requiresApiKey: preset.requiresApiKey,
      capabilities: preset.capabilities ?? null,
      trust: preset.trust ?? null,
    } : null,
  };
}

/**
 * The parts of `llm` a selected reviewer model (and each chain stage's own model) depends on: whether the catalogue still
 * offers it, and the route it would be called on. Empty when no model is selected, because the reviewer then follows the
 * chat route itself.
 */
export function selectedReviewerRouteState(
  llm: LLMSettings,
  installedProviderPresets: MarketplaceSettings["installedProviderPresets"],
  stored: StoredJudgeModels,
): SelectedReviewerRouteState {
  const catalog = judgeModelCatalogFrom({ ...llm, installedProviderPresets: installedProviderPresets ?? [] });
  const offered = (ref: StoredJudgeModelRef) => catalog.optionsFor(ref.vendor, ref.route).includes(ref.model);
  const reviewer = stored.reviewer;
  return {
    ...(reviewer ? {
      reviewerModelAvailable: offered(reviewer),
      reviewerRoute: routeStateOf(llm, installedProviderPresets, reviewer),
    } : {}),
    ...(stored.stages.some((stage) => stage !== null) ? {
      stageModelsAvailable: stored.stages.map((stage) => stage === null ? null : offered(stage)),
      stageModelRoutes: stored.stages.map((stage) => stage === null ? null : routeStateOf(llm, installedProviderPresets, stage)),
    } : {}),
  };
}
