/** Reviewer wiring follows the selected model or active chat identity; errors default to denial (docs/architecture/permission-policy-design.md).
 * Missing provider configuration retains host rule facts but leaves automatic review unavailable; reconfiguration restores model review. */
import {
  createRiskClassifier,
  RuleBasedRiskClassifier,
  type LlmCompletionResult,
  type LlmReviewerProvider,
  type RiskClassifier,
  type ReviewerSettings,
} from "../../permissions/reviewer/risk-classifier.js";
import {
  LlmApprovalSentenceSelector,
  UnavailableApprovalSentenceSelector,
  type ApprovalSentenceSelector,
} from "../../permissions/reviewer/approval-sentence-selector.js";
import { VerdictCache } from "../../permissions/reviewer/verdict-cache.js";
import { RecentlyDeniedStore } from "../../permissions/reviewer/recently-denied.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { permissionModeReviewerOverride } from "../../permissions/permission-mode-apply.js";
import {
  readPermissionSettings,
  type ReviewerSettingsBlock,
  type PermissionSettingsFile,
} from "../../permissions/permission-settings-store.js";
import type { LLMSettings } from "../../data/settings-store.js";
import type { LLMProvider, LLMVendor, StreamEvent, TokenUsage } from "../../engine/llm/types.js";
import { streamBackgroundCall } from "../../engine/background-usage.js";
import type { SubscriptionRuntimeId } from "../../shared/subscription-runtime.js";
import { createLogger } from "../../lib/logger.js";
import { MODEL_CALL_FUNCTION_IDS, type ModelCallFunctionId } from "../../engine/telemetry/model-call-ids.js";
import {
  LlmRationaleScopeReviewer,
  UnavailableRationaleScopeReviewer,
  type RationaleScopeReviewer,
} from "../../permissions/reviewer/rationale-scope-reviewer.js";

const log = createLogger("reviewer-wiring");

type StreamErrorCode = Extract<StreamEvent, { type: "error" }>["code"];

/** A stream error event raised to the reviewer; `code` carries the provider's terminal reason, such as a decline, to the retry policy. */
class ReviewerProviderError extends Error {
  constructor(message: string, readonly code: StreamErrorCode) {
    super(message);
    this.name = "ReviewerProviderError";
  }
}

/** Collect text and final usage from the streaming provider into one buffered reviewer response.
 * Each consumer (classifier, rationale review, sentence selector, judge) gets its own adapter naming its call class. */
export class LlmReviewerProviderAdapter implements LlmReviewerProvider {
  /** `llm` gives the settings of a separately chosen model, which name its price list; without it the chat settings apply. */
  constructor(
    private readonly provider: LLMProvider,
    readonly functionId: ModelCallFunctionId,
    private readonly llm?: () => LLMSettings,
  ) {}

  async complete(params: {
    model: string;
    systemPrompt: string;
    userPrompt: string;
    abortSignal?: AbortSignal;
  }): Promise<LlmCompletionResult> {
    let text = "";
    let usage: TokenUsage | undefined;
    const stream = streamBackgroundCall(this.provider, {
      model: params.model,
      systemPrompt: params.systemPrompt,
      messages: [{ role: "user", content: params.userPrompt }],
      functionId: this.functionId,
      abortSignal: params.abortSignal,
    }, this.llm);
    for await (const event of stream) {
      if (params.abortSignal?.aborted) {
        throw new Error("reviewer LLM call aborted");
      }
      switch (event.type) {
        case "text_delta":
          text += event.text;
          break;
        case "text_replaced":
          text = event.text;
          break;
        case "message_complete":
          if (event.usage) usage = event.usage;
          break;
        case "error":
          throw new ReviewerProviderError(`reviewer provider error: ${event.error}`, event.code);
        default:
          // reasoning_delta / tool_call ignored; reviewer prompt never asks for tools and reasoning text is not used.
          break;
      }
    }
    // Streaming events supply no cost; reviewer telemetry accepts zero for later pricing.
    return {
      text,
      tokensIn: usage?.inputTokens ?? 0,
      tokensOut: usage?.outputTokens ?? 0,
      ...(usage?.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
      ...(usage?.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
      ...(usage?.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
      costUsd: 0,
    };
  }
}

/** The reviewer shares the selected chat identity and credentials; provider resolution may fail closed. */
export interface WireReviewerDeps {
  permissionManager: PermissionManager;
  /** The host's outbound transport; both reviewer adapters run on it. */
  networkFetch: typeof fetch;
  /** Defaults to readPermissionSettings; tests may override the reader. */
  readSettings?: () => ReviewerSettingsBlock | PermissionSettingsFile;
  /** Use the selected reviewer identity, or the active chat model. */
  readActiveLlm: () => ActiveReviewerLlmIdentity;
  /** An unset selection follows chat; an unavailable explicit selection must fail without substituting rules or another model. */
  selectedModel?: { label: string; available: boolean };
  /** The settings of an explicitly selected model's route, for the price of its calls. */
  selectedModelLlm?: () => LLMSettings;
  /** A null provider means unconfigured; wiring must fail closed. */
  streamProviderFor?: (vendor: string) => LLMProvider | null;
  /** Test-only cache path override. */
  verdictCachePath?: string;
  /** Optional display-history store; retained across reviewer rewiring. */
  recentlyDenied?: RecentlyDeniedStore;
  onRecentlyDeniedChanged?: (summary: { total: number }) => void;
}

/** Runtime mode may degrade from model review to rules; diagnostics consume it, but settings never persist it. */
export type RuntimeReviewerMode =
  | "disabled"
  | "llm"
  | "llm-degraded-to-rule"
  | "llm-model-unavailable"
  | "llm-settings-invalid";

export interface WireReviewerResult {
  classifier: RiskClassifier;
  rationaleScopeReviewer: RationaleScopeReviewer;
  /** Resolve approval sentences only onto pending scopes, using the reviewer identity; modes without a provider propose nothing. */
  approvalSentenceSelector: ApprovalSentenceSelector;
  cache: VerdictCache;
  recentlyDenied: RecentlyDeniedStore;
  /** Settings after normalization. */
  appliedSettings: ReviewerSettingsBlock;
  /** Runtime provider and model after following the active identity. */
  effectiveSettings: EffectiveReviewerSettings;
  /** May differ from persisted mode when model review degrades to rules. */
  runtimeMode: RuntimeReviewerMode;
}

export interface ActiveReviewerLlmIdentity {
  /** Transport identity partitions the verdict cache. */
  provider: LLMVendor | `subscription:${SubscriptionRuntimeId}`;
  marketplaceProviderPresetId?: string;
  model: string;
  baseUrl?: string;
  vertexProject?: string;
  vertexLocation?: string;
}

type EffectiveReviewerSettings = ReviewerSettingsBlock & {
  provider: string;
  model: string;
  marketplaceProviderPresetId?: string;
  baseUrl?: string;
  vertexProject?: string;
  vertexLocation?: string;
};

/** Rewiring replaces the classifier while reusing lock-protected backing files and renderer notifications; live rerun closures remain attached to their history store. */
export function wireReviewerAgent(deps: WireReviewerDeps): WireReviewerResult {
  const loadedSettings = (deps.readSettings ?? defaultReadSettings)();
  const storedSettings = "permissions" in loadedSettings ? loadedSettings.permissions.reviewer : loadedSettings;
  const runtimeModeOverride = permissionModeReviewerOverride(deps.permissionManager);
  const settings = runtimeModeOverride === undefined ? storedSettings : { ...storedSettings, mode: runtimeModeOverride };
  const settingsFault = "permissions" in loadedSettings ? loadedSettings.fault : null;
  const reviewerSettingsInvalid = settingsFault?.kind === "reviewer-mode-invalid" || settingsFault?.kind === "file-unreadable";
  const effectiveSettings = resolveEffectiveSettings(settings, deps);
  const cache = new VerdictCache(deps.verdictCachePath);
  const recentlyDenied = deps.recentlyDenied ?? deps.permissionManager.getRecentlyDenied()
    ?? new RecentlyDeniedStore(undefined, deps.onRecentlyDeniedChanged);

  let classifier: RiskClassifier;
  let rationaleScopeReviewer: RationaleScopeReviewer =
    new UnavailableRationaleScopeReviewer();
  let approvalSentenceSelector: ApprovalSentenceSelector =
    new UnavailableApprovalSentenceSelector();
  // Only model-to-rule degradation differs from persisted mode.
  let runtimeMode: RuntimeReviewerMode = settings.mode;
  let degradedToRule = false;
  let unavailableReason: string | undefined;
  if (reviewerSettingsInvalid) {
    runtimeMode = "llm-settings-invalid";
    unavailableReason = "Permission reviewer settings are invalid; choose llm or disabled in Permissions settings.";
    classifier = new RuleBasedRiskClassifier();
    log.warn("boot: permission reviewer settings are invalid; automatic review is unavailable");
  } else if (settings.mode === "disabled") {
    classifier = createRiskClassifier({ mode: settings.mode });
    log.info("boot: reviewer wired (mode=%s)", settings.mode);
  } else {
    // Catch only missing external provider configuration; reconfiguration restores model review.
    // Keep classifier construction and telemetry outside the catch so internal contract violations abort boot.
    let upstream: LLMProvider | undefined;
    const selectedModelUnavailable = (): void => {
      runtimeMode = "llm-model-unavailable";
      unavailableReason = `Selected permission reviewer model ${deps.selectedModel?.label} is unavailable`;
      log.warn({ model: deps.selectedModel?.label }, "boot: selected permission reviewer model is unavailable");
    };
    if (deps.selectedModel?.available === false) {
      selectedModelUnavailable();
    } else try {
      if (!effectiveSettings.model.trim()) {
        throw new ReviewerProviderUnconfiguredError("Permission reviewer model not configured.");
      }
      upstream = resolveReviewerProvider(effectiveSettings.provider, deps);
    } catch (err) {
      // Only ReviewerProviderUnconfiguredError may degrade; missing wiring dependencies must abort boot.
      if (!(err instanceof ReviewerProviderUnconfiguredError)) throw err;
      if (deps.selectedModel) {
        // An explicit model choice must work or fail clearly; never substitute another classifier.
        selectedModelUnavailable();
      } else {
        degradedToRule = true;
        runtimeMode = "llm-degraded-to-rule";
        unavailableReason = "Permission reviewer provider is not configured; automatic review is unavailable.";
        log.warn(
          { provider: effectiveSettings.provider, error: (err as Error).message },
          "boot: reviewer mode=llm requested but provider could not be wired; automatic review is unavailable. " +
            "Rule classification supplies host facts only. Reviewer auto-heals to llm once an LLM " +
            "provider/API key is configured (login or Intelligence settings re-fires wiring).",
        );
      }
    }
    if (upstream) {
      const reviewerSettings: ReviewerSettings = {
        mode: "llm",
        provider: new LlmReviewerProviderAdapter(upstream, MODEL_CALL_FUNCTION_IDS.reviewer, deps.selectedModelLlm),
        model: effectiveSettings.model,
        fallbackOnError: settings.fallbackOnError,
      };
      classifier = createRiskClassifier(reviewerSettings);
      rationaleScopeReviewer = new LlmRationaleScopeReviewer(
        new LlmReviewerProviderAdapter(upstream, MODEL_CALL_FUNCTION_IDS.rationaleReview, deps.selectedModelLlm),
        effectiveSettings.model,
        deps.selectedModel ? undefined : () => deps.permissionManager.isChatRuntimeReviewerHeld(),
      );
      approvalSentenceSelector = new LlmApprovalSentenceSelector(
        new LlmReviewerProviderAdapter(upstream, MODEL_CALL_FUNCTION_IDS.selector, deps.selectedModelLlm),
        effectiveSettings.model,
      );
      log.info(
        "boot: reviewer wired (mode=llm provider=%s model=%s fallback=%s)",
        effectiveSettings.provider,
        effectiveSettings.model,
        settings.fallbackOnError,
      );
    } else {
      classifier = new RuleBasedRiskClassifier();
    }
  }

  deps.permissionManager.setReviewer({
    classifier,
    cache,
    verdictCacheEnabled: !effectiveSettings.provider.startsWith("subscription:"),
    followsChat: deps.selectedModel === undefined,
    recentlyDenied,
    degradedToRule,
    ...(runtimeMode === "llm" ? { model: `${effectiveSettings.provider}/${effectiveSettings.model}` } : {}),
    ...(unavailableReason !== undefined ? { unavailableReason } : {}),
    cacheScope: {
      // Partition by runtime mode so healed model review cannot reuse verdicts produced by degraded rules.
      mode: runtimeMode,
      provider: effectiveSettings.provider,
      model: effectiveSettings.model,
      fallbackOnError: settings.fallbackOnError,
      // Endpoint or project changes must invalidate verdicts from another upstream deployment.
      providerBaseUrl: effectiveSettings.baseUrl ?? null,
      marketplaceProviderPresetId: effectiveSettings.marketplaceProviderPresetId ?? null,
      vertexProject: effectiveSettings.vertexProject ?? null,
      vertexLocation: effectiveSettings.vertexLocation ?? null,
    },
  });
  return {
    classifier,
    rationaleScopeReviewer,
    approvalSentenceSelector,
    cache,
    recentlyDenied,
    appliedSettings: settings,
    effectiveSettings,
    runtimeMode,
  };
}

function defaultReadSettings(): PermissionSettingsFile {
  return readPermissionSettings();
}

/** Resolve identity in every mode because judge wiring and cache scopes also consume it. */
function resolveEffectiveSettings(
  settings: ReviewerSettingsBlock,
  deps: WireReviewerDeps,
): EffectiveReviewerSettings {
  const active = deps.readActiveLlm();
  return {
    ...settings,
    provider: active.provider,
    ...(active.marketplaceProviderPresetId !== undefined
      ? { marketplaceProviderPresetId: active.marketplaceProviderPresetId }
      : {}),
    model: active.model,
    ...(active.baseUrl !== undefined ? { baseUrl: active.baseUrl } : {}),
    ...(active.vertexProject !== undefined ? { vertexProject: active.vertexProject } : {}),
    ...(active.vertexLocation !== undefined ? { vertexLocation: active.vertexLocation } : {}),
  };
}

/** Only missing external provider configuration permits degradation; internal wiring errors must propagate. */
export class ReviewerProviderUnconfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewerProviderUnconfiguredError";
  }
}

/** Missing provider configuration may degrade; missing streamProviderFor violates the wiring contract and must abort boot. */
function resolveReviewerProvider(
  provider: string,
  deps: WireReviewerDeps,
): LLMProvider {
  if (!deps.streamProviderFor) {
    throw new Error(
      `Permission reviewer wiring: settings.reviewer.mode='llm' but no streamProviderFor supplied. ` +
      `Boot caller must provide a provider factory (atomic cutover — no silent fallback).`,
    );
  }
  const upstream = deps.streamProviderFor(provider);
  if (!upstream) {
    throw new ReviewerProviderUnconfiguredError(
      `Permission reviewer wiring: reviewer provider '${provider}' is not configured. ` +
      `Add an API key for ${provider} or change reviewer mode.`,
    );
  }
  return upstream;
}
