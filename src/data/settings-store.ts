import { proveRemoval, removeContent, replaceContentDocumentIf } from "../marketplace/content/removal.js";
import { normalizeMemoryEmbeddingConfig, normalizeWindowsMemoryEmbeddingConfig, type WindowsMemoryEmbeddingConfig } from '../shared/memory-embedding-config.js';
import { isSubAgentMaxRounds } from "../shared/subagent-policy.js";
import { isTelemetryLevel, telemetryLevel, telemetryLevelFlags, type TelemetryLevel } from "../shared/telemetry-policy.js";
import { isZoomLevel } from "../shared/app-zoom.js";
import { isDocumentOpenMode, type DocumentSettings } from "../shared/document-settings.js";
import { isEditorCommandSetting } from "../shared/editor-command.js";
import { isWorkBoardToolApprovalSurface, type WorkBoardSettings } from "../shared/work-board-types.js";
import {
  DEFAULT_CORP_CA_COMMON_NAME,
  normalizeCorpCaCommonName,
} from "../shared/corp-ca-common-name.js";
import { lstatSync, readdirSync, readFileSync, type BigIntStats } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { UUID_PATTERN } from "../shared/uuid.js";
import { aveHome, AveHomeConfigurationRefusedWriteError, isAveHomeConfigurationRefused } from "../shared/ave-home.js";
import { bindAveHomeAuthority, prepareAppSettingsDirectory, replaceAveHomeAuthorityFileIfAsync } from "../shared/ave-home-authority.js";
import { readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { writeAuthorityFileAtomicAtPath } from "../main/storage/feature-namespace.js";
import { ContentLedger, clearRepairedIdentities, collectRecoveryIdentities, absentLedgerInventory, contentInventoryAccounted, ledgerSettingsNames, hasSettingsRepairIntent, recordLegacySettingsSupersession, settingsRepairProof, settingsSelectionsResolve, updateRecoveryIdentities } from "../marketplace/content/ledger.js";
import { isCommittedAtomicWriteError } from "../lib/atomic-file.js";
import { CONTENT_INSTALL_ID, isSettingsContentKey } from "../shared/marketplace-content-key.js";
import { isRecord } from "../shared/is-record.js";
import { admitWindowsReparse, holdWindowsDirectory } from "../shared/windows-path-facts.js";
import { commitUnderAdmission } from "../shared/admission-commit.js";
import { isAveHomeConfigurationOwner } from "../shared/ave-home-configuration-access.js";
import { namedProviderKeys, replacedProviderKeys } from "./unused-provider-keys.js";
import { withInstalledStateMutation } from "../main/installed-state-mutation.js";
import {
  normalizeSidePanelSplitPercent,
  normalizeSidePanelWidth,
  normalizeSidebarWidth,
  normalizeFileTreeWidth,
} from "../shared/side-panel.js";
import { normalizeShutdownCleanupTimeoutMs } from "../shared/tool-timeout-policy.js";
import type { PricingOverride } from "../shared/pricing-overrides.js";
import { LlmProviderSettingsError } from "../shared/custom-provider.js";
import type { JudgeModelRef } from "../permissions/judge/judge-settings.js";
import { isCompactionModelSelection } from "../shared/compaction-model.js";
import { isMemoryManagerModelSelection } from "../shared/memory-manager-model.js";
import {
  sanitizePluginConfig,
  sanitizePluginConfigKey,
  sanitizePluginConfigPluginId,
  sanitizePluginConfigStorageId,
  type PluginConfigRecord,
} from "../shared/plugin-config.js";
import { DUE_SOON_KIND_KEY, type AlertSettings, type RetiredPluginConfigRecord } from "../shared/alerts-types.js";
import { normalizeDecisionModels, type DecisionModelEntry } from "../shared/decision-model.js";
import { normalizeOrchestratorSettings, type OrchestratorSettings } from "../shared/orchestrator.js";
import { normalizeSafetyFilterSettings, type SafetyFilterSettings } from "../shared/safety-filter.js";
import type { UpstreamProxySettings } from "../shared/upstream-proxy.js";
import {
  activeLlmRouteModel,
  getLlmVendorSettings,
  isRetiredLLMVendor,
  isRetiredLlmModelMarker,
  LLM_VENDORS,
  RETIRED_LLM_VENDOR_IDS,
  type LLMVendor,
  type LlmRouteRetirement,
  type RetiredLLMVendor,
  type LLMVendorSettingsMap,
  type LLMVendorSettings,
  type MarketplaceEligibleLLMVendor,
} from "../shared/llm-vendor-defaults.js";
import { resolveRouteModelRetirement, type LlmRouteProviderPreset } from "../shared/context-budget.js";
import type { ModelDeprecation } from "../shared/model-deprecation.js";
import { isAppearanceMode, isDarkSchemeId, isGlassTint, isLightSchemeId, isTerminalFontSize, isTerminalLineHeight, mergeTerminalBehavior, type AppearanceSettings } from "../shared/appearance-settings.js";
export type { AppearanceSettings } from "../shared/appearance-settings.js";
import {
  FONT_SIZE_SCALE_VALUES,
  type FontSizeScale,
  type AppearanceFontSettings,
  isValidFontFamilyOverride,
} from "../shared/appearance-font.js";
import {
  normalizeLocale,
  type Locale,
} from "../i18n/locale.js";
import { isSidebarState, type SidebarState } from "../shared/sidebar-state.js";
import { type InlineViewKey } from "../shared/view-key.js";
import type { ProjectLastView, ProjectSelection } from "../shared/project-identity.js";
import { normalizeSettingsTab, type SettingsTab } from "../shared/settings-tabs.js";
import {
  type LlmModelListCache,
} from "../shared/llm-model-list.js";
import type { ActiveChatRuntime, SubscriptionReasoningSpeed } from "../shared/subscription-runtime.js";
import {
  isProcessingDisplayLevel,
  type ProcessingDisplayLevel,
} from "../shared/processing-display-level.js";
import {
  isMarketplaceProviderPresetId,
  marketplaceProviderPresetIdFromSecretKey,
  marketplaceProviderPresetSecretKey,
  normalizeMarketplaceProviderPreset,
  type MarketplaceInstalledMessagingConnection,
  type MarketplaceInstalledProviderPreset,
} from "../shared/marketplace-package-assets.js";
import {
  normalizeAccelerator,
  globalShortcutBindingRefusal,
  applyShortcutBindingsPatch,
  normalizeShortcuts,
  shortcutPlatformOf,
  type ShortcutSettings,
  type ShortcutSettingsPatch,
} from "../shared/shortcuts.js";
import { createLogger } from "../lib/logger.js";
import type { MainLayoutSnapshot } from "../shared/main-layout.js";
import { SecretDocumentStore, type SecretDocumentIdentity, type SecretEncryption, type SecretPolicy } from "./secret-document-store.js";
import { DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES, isUnansweredCardCloseMinutes, unansweredCardCloseCarriedOver, type UnansweredCardCloseMinutes } from "../shared/unanswered-card-close.js";
import { readSettingsFileSync, secretsFilePath, settingsFilePath } from "./settings-file-path.js";
import { DEFAULT_SETTINGS } from "./settings-defaults.js";
import { isAddressSearchEngine, type AddressSearchEngine } from "../shared/browser-address.js";
import { ACCESSIBILITY_SIGNAL_SETTING_KEYS, isAccessibilitySignalMode, type AccessibilitySignalMode } from "../shared/accessibility-signals.js";
import {
  marketplaceProviderPresetSecretInvalidationIds,
  mergeLlmPatch,
  normalizeA2ARemote,
  normalizeActiveChatRuntime,
  normalizeAppearance,
  normalizeChat,
  normalizeDiagnostics,
  normalizeUpstreamProxy,
  normalizeFeatureFlags,
  isWorktreeSeedPatternList,
  WORKTREE_SEED_FIELDS,
  normalizeMarketplace,
  normalizeProjectRootList,
  normalizeProjectLabels,
  normalizeProjectSelection,
  normalizeRecentProjectRoots,
  normalizeLastViewByProject,
  normalizeHomeSeenAtByProject,
  normalizeHomeSeenAt,
  normalizeExpandedProjectRoots,
  SIDE_PANEL_SPLIT_KEYS,
  normalizeSystem,
  normalizeDocuments,
  normalizeWorkBoard,
  isWebViewPreferredFlow,
  normalizeWebView,
  normalizeWebSearch,
  normalizePrivacy,
  preserveInstalledProviderPresetMetadata,
  sanitizeStoredPluginConfigs,
  normalizeAlertSettings,
  normalizeRetiredPluginConfigs,
  isActiveViewKey,
  normalizeMainLayout,
  isCloseBehavior,
  normalizeTelemetry,
  acceptTelemetryText,
  TELEMETRY_TEXT_KEYS,
} from "./settings-normalization.js";
import {
  PATCHED_FIELD,
  acceptField,
  acceptNormalizedField,
  isBooleanValue,
} from "./settings-field-accept.js";
const log = createLogger("settings");
const isWindows = () => process.platform === "win32";

const SYSTEM_APP_MODE_REMOVED_MIGRATION = "system-app-mode-removed";
const BUILT_IN_DEFAULT_MODELS_CLEARED_MIGRATION = "built-in-default-models-cleared";
/** Fallback routes saved before the per-route "Use mid-conversation" mark served mid-conversation; this marks them so that continues. */
const FALLBACK_CHAIN_MID_CONVERSATION_MARKED_MIGRATION = "fallback-chain-mid-conversation-marked";

const IDLE_MEMORY_ON_BY_DEFAULT_MIGRATION = "idle-memory-on-by-default";
const DUE_SOON_ON_BY_DEFAULT_MIGRATION = "due-soon-on-by-default";
const MARKETPLACE_DEFAULT_MODEL_CLEARED_MIGRATION_PREFIX = "marketplace-default-model-cleared:";
/** Non-empty model defaults persisted by v0.14.0; independent of the live catalog. */
const REMOVED_BUILT_IN_DEFAULT_MODELS: Readonly<Partial<Record<LLMVendor, string>>> = Object.freeze({
  "openrouter": "anthropic/claude-sonnet-4.6",
  "deepseek": "deepseek-flash",
  "xai": "grok-4.20-0309-non-reasoning",
  "together": "Qwen/Qwen3.6-Plus",
  "fireworks": "accounts/fireworks/models/kimi-k2p6",
  "groq": "moonshotai/kimi-k2-instruct-0905",
  "poolside": "poolside/laguna-m.1",
  "cerebras": "zai-glm-4.7",
  "sambanova": "Meta-Llama-3.3-70B-Instruct",
  "nebius": "nvidia/nemotron-3-super-120b-a12b",
  "baseten": "deepseek-ai/DeepSeek-V4.1-Flash",
  "requesty": "openai/gpt-5.4",
  "litellm": "gpt-5.4",
  "huggingface": "MiniMaxAI/MiniMax-M2.5",
  "vercel-ai-gateway": "alibaba/qwen3.6-plus",
  "vercel-v0": "v0-1.5-md",
  "aihubmix": "gpt-5.4-mini",
  "hicap": "hicap-pro",
  "nous-research": "DeepHermes-3-Llama-3-3-70B-Preview",
  "huawei-cloud-maas": "DeepSeek-R1",
  "wandb": "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-FP8",
  "xiaomi": "mimo-v2.6-flash",
  "kilo": "gpt-5.4",
  "zai": "glm-5v-turbo",
  "zai-coding-plan": "glm-5.2",
  "qwen": "qwen-plus-latest",
  "qwen-code": "qwen3-coder-plus",
  "doubao": "doubao-1-5-pro-256k-250115",
  "mistral": "mistral-medium-latest",
  "moonshot": "kimi-k2-0905-preview",
  "asksage": "gpt-5.4-mini",
  "ollama": "llama3.3",
  "lmstudio": "local-model",
  "oca": "anthropic/claude-3-7-sonnet-20250219",
  "claude": "claude-sonnet-4-6",
  "openai": "gpt-5.4-mini",
  "gemini": "gemini-2.5-flash",
  "azure-foundry": "gpt-5.4-mini",
  "vertex-ai": "gemini-3.5-flash"
});
/** The value every saved vendor block carried before the default stopped being written. A stored `outputTokenLimit` of exactly this, without the `outputTokenLimitSetByUser` stamp this build writes with a user's value, is the default written back and is dropped on every load, so the route reports
 * `host-default`. Every load, not once behind a marker: a build from before the stamp, reinstalled through the updater's downgrade offer, writes 32000 into every block again, and a marker would then leave those values reading as the user's after the re-upgrade. See {@link withoutFossilOutputTokenLimits}. */
const FOSSIL_OUTPUT_TOKEN_LIMIT = 32_000;

/** The removed vendor a stored `llm` block still names: as its `provider` (a profile written before the removal), or as the marker an earlier load left. */
function retiredLlmProviderOf(rawLlm: unknown): RetiredLLMVendor | undefined {
  if (rawLlm === null || typeof rawLlm !== "object" || Array.isArray(rawLlm)) return undefined;
  const record = rawLlm as { provider?: unknown; retiredProvider?: unknown };
  if (isRetiredLLMVendor(record.provider)) return record.provider;
  return isRetiredLLMVendor(record.retiredProvider) ? record.retiredProvider : undefined;
}

/** Reconcile the blocking marker against the selected route and its current listing (design `model-capability-catalog.md` §6.1). */
function reconcileLlmModelRetirement(
  llm: LLMSettings,
  installedProviderPresets: readonly LlmRouteProviderPreset[],
): LLMSettings {
  if (isRetiredLLMVendor(llm.retiredProvider)) return llm;
  if (resolveRouteModelRetirement(llm, installedProviderPresets) === "unlisted") {
    return { ...llm, retiredProvider: { vendor: llm.provider, model: activeLlmRouteModel(llm), reason: "unlisted" } };
  }
  if (!llm.retiredProvider) return llm;
  const { retiredProvider: _retiredProvider, ...resolved } = llm;
  return resolved;
}

/** Every global one-time migration this build knows. Fresh-install and corrupt-recovery settings start with ALL of them marked applied: a state built from current defaults is by definition post-migration, and
 * seeding the markers closes the window where a user's first-session opt-out would be silently reverted by a migration re-run on the next boot. Market model migrations instead acquire a marker per id once it resolves. */
const KNOWN_MIGRATIONS: readonly string[] = [
  SYSTEM_APP_MODE_REMOVED_MIGRATION,
  BUILT_IN_DEFAULT_MODELS_CLEARED_MIGRATION,
  FALLBACK_CHAIN_MID_CONVERSATION_MARKED_MIGRATION,
  IDLE_MEMORY_ON_BY_DEFAULT_MIGRATION,
  DUE_SOON_ON_BY_DEFAULT_MIGRATION,
];

/**
 * Every save writes all flags, so a file from a version whose default was off holds `false` for both whether or not anyone looked.
 * Both off is therefore read as that old default. One on is a person's choice in that section, and both values stay.
 */
function withIdleMemoryOnByDefault(features: FeatureFlags): { features: FeatureFlags; chosen: boolean } {
  if (features.idlePreferenceRefresh === true || features.idleMemoryConsolidation === true) {
    return {
      features: {
        ...features,
        idlePreferenceRefresh: features.idlePreferenceRefresh === true,
        idleMemoryConsolidation: features.idleMemoryConsolidation === true,
      },
      chosen: true,
    };
  }
  return { features: { ...features, idlePreferenceRefresh: true, idleMemoryConsolidation: true }, chosen: false };
}

/**
 * Turn the built-in due-date reminder on where its old default is still stored untouched. Once its row was on screen
 * (`seenByUser`), off may be a choice and stays, as does an entry that a repair or a wider visibility switched off.
 */
function withDueSoonOnByDefault(alerts: AlertSettings): AlertSettings {
  const choice = alerts.kinds[DUE_SOON_KIND_KEY];
  if (!choice || choice.enabled || choice.seenByUser || choice.repaired || choice.escalated) return alerts;
  return { ...alerts, kinds: { ...alerts.kinds, [DUE_SOON_KIND_KEY]: { ...choice, enabled: true, osNotification: true } } };
}

/** Preserve an explicit worker-confinement boolean; when absent, derive it only from stored osToolSandbox === true.
 * Apply on every load so downgraded writers cannot leave a stale migration marker hiding the missing field. */
function withPluginWorkerConfinementSplit(features: FeatureFlags): { features: FeatureFlags; changed: boolean } {
  if (typeof features.pluginWorkerConfinement === "boolean") return { features, changed: false };
  return { features: { ...features, pluginWorkerConfinement: features.osToolSandbox === true }, changed: true };
}

function withoutBuiltInDefaultModels(llm: LLMSettings): LLMSettings {
  const vendors = { ...llm.vendors };
  for (const vendor of LLM_VENDORS) {
    const block = vendors[vendor];
    const removedDefault = REMOVED_BUILT_IN_DEFAULT_MODELS[vendor];
    if (block && removedDefault !== undefined && block.model === removedDefault) {
      vendors[vendor] = { ...block, model: "" };
    }
  }
  // The same removed defaults used to seed new fallback rows.
  const fallbackChain = llm.fallbackChain.map((entry) => {
    const removedDefault = REMOVED_BUILT_IN_DEFAULT_MODELS[entry.provider];
    return removedDefault !== undefined && entry.model === removedDefault
      ? { ...entry, model: "" }
      : entry;
  });
  return { ...llm, vendors, fallbackChain };
}

/** A market default used to be saved on preset selection. Resolve each preset independently: an unavailable entry must remain pending until registration.
 * Mark even a different or absent model, so a later explicit pick survives. On load, compare the original slot before model-id normalization trims it. */
function withoutMarketplaceDefaultModels(
  llm: LLMSettings,
  presets: readonly MarketplaceInstalledProviderPreset[],
  appliedMigrations: string[],
  modelsBeforeNormalization: unknown = llm.vendors["openai-compatible"]?.presetModels,
): LLMSettings {
  const storedModels = modelsBeforeNormalization !== null
    && typeof modelsBeforeNormalization === "object" && !Array.isArray(modelsBeforeNormalization)
    ? modelsBeforeNormalization as Record<string, unknown>
    : undefined;
  let next = llm;
  for (const preset of presets) {
    if (typeof preset.defaultModel !== "string" || !preset.defaultModel.trim()) continue;
    const marker = `${MARKETPLACE_DEFAULT_MODEL_CLEARED_MIGRATION_PREFIX}${preset.providerId}`;
    if (appliedMigrations.includes(marker)) continue;
    const block = next.vendors["openai-compatible"];
    const model = storedModels && Object.hasOwn(storedModels, preset.providerId)
      ? storedModels[preset.providerId]
      : block?.presetModels?.[preset.providerId];
    if (block && model === preset.defaultModel) {
      next = { ...next, vendors: { ...next.vendors, "openai-compatible": {
        ...block, presetModels: { ...block.presetModels, [preset.providerId]: "" },
      } } };
    }
    appliedMigrations.push(marker);
  }
  return next;
}

/** The stored `llm` object with every unstamped fossil default output limit removed, and whether one was. */
function withoutFossilOutputTokenLimits(stored: Record<string, any>): { stored: Record<string, any>; changed: boolean } {
  const llm = stored.llm;
  if (llm === null || typeof llm !== "object" || Array.isArray(llm)) return { stored, changed: false };
  const vendors = llm.vendors;
  if (vendors === null || typeof vendors !== "object" || Array.isArray(vendors)) return { stored, changed: false };
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [vendorId, block] of Object.entries(vendors as Record<string, unknown>)) {
    const fields = block !== null && typeof block === "object" && !Array.isArray(block) ? block as Record<string, unknown> : undefined;
    if (fields?.outputTokenLimit === FOSSIL_OUTPUT_TOKEN_LIMIT && fields.outputTokenLimitSetByUser !== true) {
      const { outputTokenLimit: _fossil, ...rest } = fields;
      next[vendorId] = rest;
      changed = true;
    } else {
      next[vendorId] = block;
    }
  }
  return changed ? { stored: { ...stored, llm: { ...llm, vendors: next } }, changed } : { stored, changed };
}

/** Endpoints a vendor's default `baseUrl` used to name, and the one it names now. Saved vendor blocks carry the default they were saved with, so a stored copy of a retired default is rewritten to the current one. Applied on every load, by exact value, not behind a one-time marker: a
 * retired default is never a choice the user made (Baseten's old host does not resolve), and an older build reinstalled after this one can write the old default back into a fresh block, which a marker would leave stranded. Any other value; a proxy, a regional host; is the user's and is kept. */
const RETIRED_VENDOR_BASE_URLS: Readonly<Partial<Record<LLMVendor, Readonly<Record<string, string>>>>> = {
  // model-api.baseten.co does not resolve; Baseten's Model APIs are served from inference.baseten.co (docs.baseten.co, Model APIs overview).
  baseten: { "https://model-api.baseten.co/v1": "https://inference.baseten.co/v1" },
  // Nebius AI Studio became Token Factory; the old host still resolves to the same service, so this rewrite keeps the
  // stored endpoint on the documented name rather than repairing a broken one (docs.tokenfactory.nebius.com/switch).
  nebius: { "https://api.studio.nebius.ai/v1": "https://api.tokenfactory.nebius.com/v1" },
};

/** The stored `llm` object with every retired default endpoint rewritten, and whether anything changed. */
function withCurrentVendorBaseUrls(stored: Record<string, any>): { stored: Record<string, any>; changed: boolean } {
  const llm = stored.llm;
  if (llm === null || typeof llm !== "object" || Array.isArray(llm)) return { stored, changed: false };
  const vendors = llm.vendors;
  if (vendors === null || typeof vendors !== "object" || Array.isArray(vendors)) return { stored, changed: false };
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [vendorId, block] of Object.entries(vendors as Record<string, unknown>)) {
    const retired = Object.hasOwn(RETIRED_VENDOR_BASE_URLS, vendorId) ? RETIRED_VENDOR_BASE_URLS[vendorId as LLMVendor] : undefined;
    const baseUrl = block !== null && typeof block === "object" && !Array.isArray(block)
      ? (block as Record<string, unknown>).baseUrl
      : undefined;
    if (retired && typeof baseUrl === "string" && Object.hasOwn(retired, baseUrl)) {
      next[vendorId] = { ...(block as Record<string, unknown>), baseUrl: retired[baseUrl] };
      changed = true;
    } else {
      next[vendorId] = block;
    }
  }
  return changed ? { stored: { ...stored, llm: { ...llm, vendors: next } }, changed } : { stored, changed };
}

export type { LLMVendor, LLMVendorSettings };
export { LLM_VENDORS };
export type { ShortcutSettings, ShortcutSettingsPatch };

export { settingsFilePath };

/** Read lazy vendor blocks through getLlmVendorSettings; provider defaults govern sampling and stale controls drop on write. */
/** One failover route. `midConversation` is the user's explicit choice that this route may serve after the first model turn. */
interface LlmFallbackEntry {
  provider: LLMVendor;
  model: string;
  midConversation?: true;
}

export interface LLMSettings {
  /** Saved summarizer destination and model. Null follows the current chat model. */
  compactionModelSelection?: JudgeModelRef | null;
  /** Saved memory manager destination and model (write decisions, retirement, pre-compaction harvest). Null follows the current chat model. */
  memoryManagerModelSelection?: JudgeModelRef | null;
  /** Legacy model id retained only when its stored route cannot be migrated. */
  compactionModel?: string;
  /** Legacy authentication route used only to migrate compactionModel. */
  compactionModelRoute?: string;
  /** Selects the execution boundary for new chat turns. API credentials and their provider/model
   * configuration remain under `provider` and `vendors` even while a subscription runtime is active. */
  activeChatRuntime: ActiveChatRuntime;
  provider: LLMVendor;
  /** Marketplace custom provider preset selected in the provider picker. Runtime still routes through
   * `openai-compatible`; this id preserves the user-visible preset identity, key namespace, and keyless policy. */
  marketplaceProviderPresetId?: string;
  vendors: LLMVendorSettingsMap;
  streamSmoothing: "none" | "word" | "char";
  /** Ordered failover routes. Each may serve before the conversation's first model turn; after it, only an entry the user marked
   * `midConversation` may, because a switch then drops the prior reasoning and cache. */
  fallbackChain: LlmFallbackEntry[];
  /** Last successful standard `/models` sync per provider/baseUrl. This keeps router catalogs (OpenRouter/free tiers, local gateways,
   * OpenAI-compatible endpoints) from collapsing back to the small built-in seed list after a settings remount or offline restart. */
  modelListCache: LlmModelListCache;
  /** Per-model price corrections for a deployment on negotiated rates. Empty means "use the published list prices". Affects
   * reported spend (the Usage tab and its CSV export); the same reach the `AVE_PRICING_OVERRIDE` variable this surfaces has always had. */
  pricingOverrides: PricingOverride[];
  /** Models the user pinned to the top of the model chooser, newest last. ONE list across every provider, not one per provider: pinning exists so a model a person reaches for daily is not buried in a several-hundred-entry catalogue, and a per-provider list would still make them find the provider first. Entries are model ids as the provider reports them.
   * Never trusted on read. A pinned id may name a model that has since left the catalogue, or one whose provider is no longer connected; the chooser intersects this list with what is actually available and shows the rest of it not at all. The id STAYS stored through that, so reconnecting a provider brings its pins back rather than silently dropping them. */
  pinnedModels: string[];
  /** Retired vendors or models leave the route unresolved and block paid API turns until the user chooses a replacement.
   * The model marker follows the current native listing. The removed vendor marker requires an explicit provider selection. */
  retiredProvider?: LlmRouteRetirement;
  /** Acknowledged notices for particular model ids and catalog deprecations. */
  dismissedModelDeprecations?: ModelDeprecation[];
  /** The model catalog refresh (design `model-capability-catalog.md` §7). Absent means the default, `"auto"`: once a day the host fetches the public models.dev document and caches
   * it for the next launch. `"off"` keeps the catalog to the last cached copy or the bundled snapshot. The `AVE_MODEL_CATALOG` pin and the managed policy file can also turn it off. */
  modelCatalogRefresh?: "auto" | "off";
  /** The model speed for a subscription runtime that `offersReasoningSpeed` (ChatGPT plan usage). Absent means
   * `DEFAULT_SUBSCRIPTION_REASONING_SPEED`. API-key routes keep their own per-vendor thinking budget and never read it. */
  subscriptionReasoningSpeed?: SubscriptionReasoningSpeed;
}

/** Patch shape for `SettingsService.patch()`. Vendor blocks are partial so a UI save touching a single vendor doesn't have to send every default or marketplace provider block. */
export interface LLMSettingsPatch {
  compactionModelSelection?: JudgeModelRef | null;
  memoryManagerModelSelection?: JudgeModelRef | null;
  compactionModel?: string;
  compactionModelRoute?: string;
  activeChatRuntime?: ActiveChatRuntime;
  provider?: LLMVendor;
  marketplaceProviderPresetId?: string;
  vendors?: Partial<Record<LLMVendor, Partial<LLMVendorSettings>>>;
  streamSmoothing?: "none" | "word" | "char";
  fallbackChain?: LlmFallbackEntry[];
  modelListCache?: LlmModelListCache;
  /** Merge acknowledgments instead of overwriting other windows' dismissals. */
  dismissedModelDeprecations?: ModelDeprecation[];
  pricingOverrides?: PricingOverride[];
  pinnedModels?: string[];
  modelCatalogRefresh?: "auto" | "off";
  subscriptionReasoningSpeed?: SubscriptionReasoningSpeed;
}

export interface ChatSettings {
  systemPrompt: string;
  autoCompact: boolean;
  /** Controls which model work items are visible inside transcript work groups. */
  processingDisplayLevel: ProcessingDisplayLevel;
  busyEnterMode?: "steer" | "queue";
  /** Tool rounds a sub-agent may run before `round-cap` suspends it. Any positive integer; no ceiling sits above it.
   * SubAgentRunner runs exactly this budget and the child ConversationLoop honours it, so the number in Settings is the number that runs. */
  subAgentMaxRounds: number;
  /** Host progress nudges report rounds, elapsed time, and failures at a policy-controlled cadence; zero disables them.
   * Nudges are transient wire guidance, with progress.nudge recording the decision rather than persisting stale numbers. */
  progressNudgeRounds: number;
  /** Interactive main chats on Anthropic's own endpoint ask for a one-hour prompt-cache lifetime on every breakpoint but
   * the newest, so a pause between turns longer than five minutes still reads the cache. A custom base URL, headless and
   * exec runs, unattended stages, routines and sub-agents always keep the provider's default five minutes. */
  promptCacheExtendedTtl: boolean;
}

/** A renderer patch named a field that is invalid at the live settings boundary. Disk recovery is deliberately different: malformed persisted settings
 * retain the legacy full-display default during `normalizeChat`. A live mutation must not silently replace a user's current valid preference with that default. */
class SettingsPatchValidationError extends Error {
  readonly code = "invalid-processing-display-level";

  constructor() {
    super("chat.processingDisplayLevel must be one of: tools, reasoning, full.");
    this.name = "SettingsPatchValidationError";
  }
}

/** A permissions patch names its one setting with a value that setting accepts, and nothing else. */
export function isPermissionsSettingsPatch(value: unknown): value is { unansweredCardCloseMinutes: UnansweredCardCloseMinutes } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const patch = value as Record<string, unknown>;
  return Object.keys(patch).join() === "unansweredCardCloseMinutes" && isUnansweredCardCloseMinutes(patch.unansweredCardCloseMinutes);
}

class UnansweredCardCloseSettingsError extends Error {
  readonly code = "invalid-unanswered-card-close";
  constructor() {
    super("The time after which an unanswered card closes must be 1, 5 or 10 minutes, or 0 for never.");
    this.name = "UnansweredCardCloseSettingsError";
  }
}

export interface A2ARemoteTargetSettings {
  targetAgentId: number;
  label: string;
  interfaceUrl: string;
  agentCardDigestSha256: string;
  trustKeyId: number;
  credentialBindingId: number;
  routePolicyVersion: number;
  routePolicyDigestSha256: string;
  intendedCredentialRevisionId: number;
  /** Main-owned ordered successor revisions used by explicit manual Replay actions. */
  replayCredentialRevisionIds: number[];
}

export interface A2ARemoteSettings {
  routeControlBaseUrl: string;
  /** Canonical public HTTPS origin advertised by the receiver Agent Card. */
  receiverPublicOrigin: string;
  outboundCallerGenerationId: string;
  receiverCallerGenerationId: string;
  extensionSpecDigestSha256: string;
  targets: A2ARemoteTargetSettings[];
  receiverMaxKeysPerGeneration: number;
}


/** Experimental feature flags; UI-toggleable, persisted to settings.json. Defaults are defined per flag in
 * settings-defaults.ts. Safe to add fields without migration; missing keys are treated as false at load time. */
export interface FeatureFlags {
  /** When true, idle IDLE_SCAN may send local preference/memory sources to the configured LLM to refresh user-preferences.md. Default true; when false, only the manual refresh runs. */
  idlePreferenceRefresh?: boolean;
  /** When true, idle IDLE_SCAN may send eligible active global and current explicit-project raw memories to the
   * configured LLM to update a derived long-term overview. Default true; when false, only the manual consolidation runs. */
  idleMemoryConsolidation?: boolean;
  /** When true, memory recall adds cosine similarity from the local embedding model (the memory map's model, run in its
   * inference child) to BM25. Default false: recall is lexical and the model is never loaded for it. */
  memoryRetrievalEmbeddings?: boolean;
  /** Review verified skill invocations at task or session completion. */
  automaticSkillMemory?: boolean;
  /** Allow a separate model request for main chat follow-ups. */
  suggestedRepliesEnabled?: boolean;
  /** When true, a queued background sub-agent Message may start a new parent turn while that exact parent
   * session is loaded and idle. Default false: the durable mailbox joins the user's next turn instead. */
  subAgentAutonomousWake?: boolean;
  /** Enables the A2A loopback route family on the shared 127.0.0.1 listener. Default false. The
   * boot lifecycle snapshots this value once; a settings change takes effect only after restart. */
  a2aLoopbackServer?: boolean;
  /** Enables outbound P4-5 remote A2A routing after restart. Independent of loopback. */
  a2aRemoteRouting?: boolean;
  /** Enables the P4-5 exact-replay receiver profile after restart. Independent of loopback. */
  a2aRemoteReceiver?: boolean;

  /** Legacy import evidence for tour-state; new completion is stored there only. */
  onboardingCompleted?: boolean;
  /** Controls host shells and workspace terminals only; worker confinement and approval policy remain independent.
   * Defaults on for macOS/Linux and off for Windows; unavailable settings activation warns, explicit macOS/Linux activation aborts, and Windows reports filesystem/network confinement only. */
  osToolSandbox?: boolean;
  includeEnclosingRepository?: boolean;
  sessionIndexingWithoutContainment?: boolean;
  /**
   * Plugin-worker confinement — when `true`, the processes extensions run
   * (plugin workers, out-of-process plugin children, plugin script hooks and
   * external MCP stdio servers) are spawned under the sandbox runtime. Separate from
   * {@link osToolSandbox} so that turning the shell sandbox on does not by
   * itself confine workers whose manifests under-declare their network
   * domains. Off by default; `loadSettings` derives it from a stored
   * `osToolSandbox: true` whenever a file lacks this boolean (one written by a
   * build that predates the split), so an existing opt-in stays on for both.
   *
   * `AVE_PLUGIN_WORKER_CONFINEMENT=1` is this setting's environment override
   * and, like `AVE_SANDBOX_ENABLED=1` for the shell sandbox, the explicit
   * fail-closed signal.
   */
  pluginWorkerConfinement?: boolean;
  /** Shell egress asks (proxy-egress PR 4): when a sandboxed Bash or PowerShell call connects to a host no grant covers, ask the person on the approval dock (Allow once / This
   * conversation / This workspace / Always, or Deny once). Off: such connections are denied without asking; granted hosts still work and plugin workers are unaffected. On by default. */
  shellEgressAsk?: boolean;
  isolatedCommandLocalPorts?: boolean;
  /** Git ignore patterns for copied files. Null marks a malformed stored field. */
  worktreeIncludeFiles?: string[] | null;
  /** Git ignore patterns for linked directories. Null marks a malformed stored field. */
  worktreeSymlinkFolders?: string[] | null;
}

/** §E2 Diagnostics bundle + production log retention settings. - includeCrashDumps: include raw crash-dump binaries in the bundle (opt-in). - logRetentionDays: retention window for `~/.ave/logs/`. Default
 * + clamp bounds come from the fs-free SOT `src/shared/log-retention.ts` (`LOG_RETENTION_DAYS`, which log-file-sink re-exports); this setting value drives the sink's boot-time prune (boot/services.ts). */
export interface DiagnosticsSettings {
  /** Include raw crash-dump binaries in the exported bundle. Default false. */
  includeCrashDumps: boolean;
  /** Retention window (days) for production log files. Default 7. */
  logRetentionDays: number;
}

export interface AppSettings {
  memoryEmbedding?: WindowsMemoryEmbeddingConfig;
  llm: LLMSettings;
  chat: ChatSettings;
  /** Host-owned P4-5 routing configuration. Secrets remain in SettingsService secret storage. */
  a2aRemote: A2ARemoteSettings;
  webSearch: WebSearchSettings;
  marketplace: MarketplaceSettings;
  routine: RoutineSettings;
  permissions?: { unansweredCardCloseMinutes: UnansweredCardCloseMinutes };
  privacy: PrivacySettings;
  updates: UpdateSettings;
  telemetry: TelemetrySettings;
  /** Where the sandbox egress proxy sends allowed connections next. Main-owned: written only through the permissions `upstreamProxySet`
   * channel (host renderer only) via `set`, never through `patch()`, and left out of the renderer snapshot. See `src/shared/upstream-proxy.ts`. */
  upstreamProxy: UpstreamProxySettings;
  /** Decision models the user added. Written only through the decision-model channels via `set`, never through `patch()`. */
  decisionModels: DecisionModelEntry[];
  /** Whether and how a new conversation gets its model by task. Written only through its own channel. */
  orchestrator: OrchestratorSettings;
  /** Which model reads outside tool results first, and what it holds back. */
  safetyFilter: SafetyFilterSettings;
  /** §E2; diagnostics bundle + log retention. */
  diagnostics: DiagnosticsSettings;
  /** Visual theme and UI preferences. */
  appearance: AppearanceSettings;
  /** §B1; external URL viewer policy (in-app BrowserWindow vs system browser). */
  webView: WebViewSettings;
  /** User-owned document opening policy; agent writes remain blocked by the settings-file floor. */
  documents: DocumentSettings;
  /** Work board display preferences. */
  workBoard: WorkBoardSettings;
  /** Window close-button behaviour (hide-to-tray vs quit). */
  system: SystemSettings;
  /** Global keyboard shortcuts (show/hide window toggle). */
  shortcuts: ShortcutSettings;
  /** Plugin settings reserved for non-trust UI preferences. Trust gates are host-owned. */
  plugins: PluginSettings;

  pluginConfigs: Record<string, PluginConfigRecord>;
  /** The user's per-kind choices for the alert kinds plugins declare, plus the master OS-notification switch. Written only by the alerts
   * service, never through `patch()`: a generic settings patch and the service's own write-back must not race. Shapes in `src/shared/alerts-types.ts`. */
  alerts: AlertSettings;
  /** The effective config a retired (revoked) plugin left behind, keyed by plugin id, so its
   * successors can inherit the user's choices. Written by the retirement paths, never through `patch()`. */
  retiredPluginConfigs: Record<string, RetiredPluginConfigRecord>;
  /** Experimental feature flags. All default false. */
  features?: FeatureFlags;
  /** Host-owned ids of one-time settings migrations already applied to this file. Never patched from the renderer; load and market registration append. */
  appliedMigrations?: string[];
}

export interface PluginSettings {}

/** User-configurable font preferences. `family`; `"system"` keeps the built-in HOST_FONT_STACK (default). Any other value MUST match `isValidFontFamilyOverride`; rejected values fall back to `"system"` at normalize time so a corrupt settings.json cannot break first paint. `sizeScale`; multiplicative on `1rem`. Discrete preset values keep the UI legible at every step (a
 * free slider would let users pick `0.4` and lock themselves out of the settings dialog). The values + validators live in `src/shared/appearance-font.ts` (a zero-import pure module) so the renderer preload can enforce the same contract on the frame-0 theme prime without pulling this store's `electron`/`node:fs` deps. Re-exported here so existing import sites stay unchanged. */
export {
  FONT_SIZE_SCALE_VALUES,
  type FontSizeScale,
  type AppearanceFontSettings,
  isValidFontFamilyOverride,
} from "../shared/appearance-font.js";

/** §B1; External URL viewer policy. `preferredFlow` decides whether external URLs (OAuth IdP, calendar webLinks, email open/compose URLs, etc.) are surfaced inside a host BrowserWindow ("in-app") or routed to the OS default browser ("system-browser"). SoT for the host. Plugins consume this via
 * `hostApi.openExternalUrl(...)`; see plan `.omc/plans/2026-05-04-external-url-viewer-policy.md`. Default `"in-app"` keeps plugin-owned auth and link flows inside Ave unless the plugin asks the host to open the system browser. Future enum extension reserved (e.g. `"ask-each-time"`). */
export type WebViewPreferredFlow = "in-app" | "system-browser";

export interface WebViewSettings {
  preferredFlow: WebViewPreferredFlow;
  /** Where browser address-row text that is not an address is sent (`../shared/browser-address.js`). */
  addressSearchEngine: AddressSearchEngine;
}

export type SystemCloseBehavior = "hide-to-tray" | "quit";

export interface SystemSettings {
  /** Accessibility signal modes (`../shared/accessibility-signals.js`): a short sound when an agent turn completes, when a
   * decision card waits for the user, and when a turn fails. The renderer plays them; turn-end OS notifications stay silent so
   * a background completion never sounds twice. Defaults "unfocused", "unfocused", "off". */
  signalTurnFinished?: AccessibilitySignalMode;
  signalApprovalNeeded?: AccessibilitySignalMode;
  signalTurnFailed?: AccessibilitySignalMode;
  closeBehavior: SystemCloseBehavior;
  /** Launch Ave automatically at OS login. Applied via `app.setLoginItemSettings({ openAtLogin })` (see
   * `src/main/startup-launch.ts`). Default `false`. No-op in dev (unpackaged) builds; the login item would point at the Electron dev binary. */
  launchAtStartup?: boolean;
  /** When launching at startup, start hidden (tray only) instead of showing the main window. The host applies this preference to
   * macOS login launches; Windows uses a --hidden launch argument. Default `false`. Only meaningful when `launchAtStartup` is `true`. */
  launchMinimized?: boolean;
  /** The notice that Ave tidies memory while the person is away: absent until they used Ave with it in the inbox (nothing is sent
   * before that), `false` from then on, `true` once they opened or cleared it. */
  idleMemoryNoticeSeen?: boolean;
  /** Opt-in loopback HTTP+SSE server for the CLI / automation surface (#1409 external API, #1436 lifecycle wiring). Default OFF; the app never opens a listener socket unless the user turns this on here OR the environment sets `AVE_LOCAL_API=1`.
   * When enabled, the server binds 127.0.0.1 on an ephemeral port and requires a per-boot bearer secret (persisted for the CLI under `~/.ave/local-api/`). Independent of every other flag: it only controls whether the aux transport is started. */
  localApiServer?: boolean;
  /** Whether hardware acceleration is enabled at launch. Software rendering still uses a separate display-compositor process. Changes take effect on the next launch because the runtime only accepts this choice before ready. Default is
   * platform-derived (`settings-defaults.ts`): OFF on Windows/Linux, where restricted corp/VDI drivers crash the GPU process and take the renderer with it; ON on macOS. `AVE_KEEP_GPU=1` overrides both; see `resolveHardwareAcceleration`. */
  hardwareAcceleration?: boolean;
  /** Whether to acquire the corporate root CA and inject it into the TLS stack. Applied ONLY at launch: injection has to precede the first outbound request,
   * which is before `SettingsService` exists, so the reader is `persisted-corp-ca.ts` and the control says "next launch". `AVE_SKIP_CORP_CA=1` forces this off. */
  corpCaEnabled?: boolean;
  /** Certificate common name to look for in the system trust store. Empty or absent means the default placeholder name, which is almost
   * never the right one; an organization whose CA is named anything else has to say so here. `AVE_CORP_CA_CN` supplies it instead when set. */
  corpCaCommonName?: string;
  /** Whether to log the certificate paths that are skipped rather than staying silent. Off by default. `AVE_CORP_CA_DEBUG=1` forces it on. */
  corpCaDebugLog?: boolean;
  /** How long the app may spend on its quit-time cleanup chain (stopping routines, plugins, and child processes, then flushing window state) before it stops waiting and exits anyway. Milliseconds; default 60_000, from `TOOL_TIMEOUT_POLICY.shutdownCleanupMs`.
   * Raising it buys a slow plugin or a large unsaved workspace more time to finish writing; lowering it makes quitting feel immediate at the cost of abandoning work still in flight. `AVE_SHUTDOWN_CLEANUP_TIMEOUT_MS` overrides it; see `resolveShutdownCleanupTimeoutMs`. */
  shutdownCleanupTimeoutMs?: number;
  /** Persisted width (px) of the docked ChatSidePanel workspace rail, set by the left-edge drag handle; the card plus its insets
   * (`SIDE_PANEL_MIN_RESERVE` is the floor). Durable shell-layout preference; bounded by the tile's range at drag time in the renderer. Default SIDE_PANEL_DEFAULT_WIDTH. */
  sidePanelWidth?: number;
  /** Persisted width (px) of the primary (left) navigation sidebar card, set by the inner-edge drag handle. Durable shell-layout preference;
   * clamped to [SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH] at drag time in the renderer. Default 232 (matches the historical expanded rail padding reserve). */
  sidebarWidth?: number;
  /** Explicit navigation visibility. Absent lets the renderer choose its width-dependent default. */
  sidebarState?: SidebarState;
  /** Persisted Files tree column width in pixels; clamped to the shared file-tree range. Default 300. */
  sidePanelFileTreeWidth?: number;
  /** Persisted TOP-pane percent of the workspace-rail vertical (list↕viewer) split, one field per tab kind whose body is a list-over-viewer layout (preview / subagent). A browser
   * tab is its address row and page only, so it has no split. Clamped to the [SIDE_PANEL_SPLIT_MIN_PERCENT, SIDE_PANEL_SPLIT_MAX_PERCENT] pane range at drag time in the renderer. Default 45. */
  sidePanelSplitPreviewPercent?: number;
  sidePanelSplitSubagentPercent?: number;
  /** Where the main window was when it last closed, so a restart resumes the user's location instead of always landing on home. Default "home". SoT for the value set: `../shared/view-key.js`. Validation here is
   * STRUCTURAL only; this process cannot know which plugins are installed, and a `plugin:<id>:<viewId>` key stays well-formed after its plugin is uninstalled. The renderer therefore re-checks a restored plugin key against the views it actually loaded before navigating there. */
  activeView?: InlineViewKey;
  /** The main window's pane layout when it last changed; panes, which show a terminal or web page, open side panels, and terminal/browser side tabs with their last directory or
   * address; restored at launch. Absent until the layout first changes. SoT for the shape and its rules: `../shared/main-layout.js`; a value that breaks any rule is refused whole. */
  mainLayout?: MainLayoutSnapshot;
  /** Which settings tab the panel was on, so restoring into `activeView: "settings"` lands on the page the
   * user left rather than the default one. Default "llm". SoT for the value set: `../shared/settings-tabs.js`. */
  settingsTab?: SettingsTab;
  /** Pinned project roots; pinned projects sort to the top of the sidebar's Projects tab. A lightweight preference list (not a project-domain
   * mutation), so it lives here rather than a dedicated IPC domain. Default empty. Normalized to a de-duplicated string array on read/write. */
  pinnedProjectRoots?: string[];
  /** Archived project roots; hidden from the Projects tab's default listing without being removed. Removal drops the workspace
   * root and its durable permission scope; archiving touches neither, which is exactly why the two are separate actions on the row. */
  archivedProjectRoots?: string[];
  /** User-chosen display names for project rows, keyed by `projectRootKey`. A label renames the ROW, never the folder on disk. */
  projectLabels?: Record<string, string>;
  /** Which project the window works in: every project, or one by its root. Absent until the user first chooses; the window then
   * starts in the 기본 프로젝트. SoT for the shape: `ProjectSelection` in `../shared/project-identity.js`. */
  projectSelection?: ProjectSelection;
  /** Recently used project roots for the project menu, most recent first, de-duplicated by root identity, at most ten. */
  recentProjectRoots?: string[];
  /** Where each project's window was last, keyed by `projectRootKey`, so switching back returns there. */
  lastViewByProject?: Record<string, ProjectLastView>;
  /** When the user last left each project's home (ISO), keyed by `projectRootKey`: the home's 자리 비운 사이 card sums what
   * happened since. Absent for a project whose home was never left: its first visit. */
  homeSeenAtByProject?: Record<string, string>;
  /** The same for the all-projects home. */
  homeSeenAtAll?: string;
  /** The all-projects view's open groups, by root identity. A group not listed is folded. */
  expandedProjectRoots?: string[];
}

/** Production release prep; Electron auto-update (electron-updater). `autoCheckEnabled` defaults to TRUE: only the background update *check* (metadata fetch) runs by default. Actual download +
 * install are always gated behind explicit user action in the update toast; there is no silent auto-install. Users who want zero network traffic for updates can flip this to false via the settings UI. */
export interface UpdateSettings {
  /** Background update-check enabled. Download/install still requires user action. */
  autoCheckEnabled: boolean;
  /** App version the user skipped. The updater hides only this exact version; a later version is shown again. */
  skippedVersion?: string;
}

/** Reporting defaults off; the normalized level controls crash, error and usage consent. */
export interface TelemetrySettings {
  /** Always present in normalized settings; optional at the legacy migration boundary. */
  level?: TelemetryLevel;
  enabled: boolean;
  endpoint?: string;
  crashReportEndpoint?: string;
  crashReportingEnabled?: boolean;
  /** True once the user records a telemetry choice in settings. */
  telemetryPromptAnswered?: boolean;
}

export interface PrivacySettings {
  /** The single switch for personal-data handling. On, it redacts the user's input before the turn reaches the provider, and masks PII in the tool output the renderer shows and in the audit entries the host writes. Off, none of those three surfaces touches
   * PII, and no PII detection is reported. It does not govern credential scrubbing: bearer tokens, API keys and private keys are removed from display, audit and log text in both states, because a leaked secret is a security defect rather than a preference. */
  piiRedactEnabled: boolean;
}

/** §7 Routine Engine settings; v2. Lenient parsing: unknown keys (including all prior routine fields such as enableWakeupRoutine, wakeupRoutinePrompt,
 * scheduleEntries, etc.) are silently accepted so dev machines with old settings.json do not crash at boot. No migration code; v1 keys are simply never read. */
export type RoutineSettings = Record<string, unknown>;

export interface WebSearchSettings {
  provider: "duckduckgo" | "tavily" | "serper";
}

/** The git marketplace's settings (design §16.2). Sources, pins and tokens live in
 * `~/.ave/marketplaces` and the secret store, not here. A source's or package's automatic-update switch (design §18.7.2). */
export type AutoUpdateSwitch = "on" | "off";

export interface MarketplaceSettings {
  /** Whether the renderer is told about package updates. Default true. */
  updateCheckEnabled?: boolean;
  /** Keep downloaded plugin artifacts under their pinned digest, so a reinstall of a version already fetched needs no network (design §7.5). Default true.
   * `AVE_MARKETPLACE_USE_CACHE`, when set, overrides this either way; it is the deployment-side kill switch and predates the setting. See `resolveKeepArtifacts`. */
  offlineCacheEnabled?: boolean;
  /** Periodic sync interval in milliseconds (design §7.3). Unset means 6 hours; a value below 15 minutes reads as 15 minutes; 0 turns the periodic sync off (boot and manual only). */
  updateCheckIntervalMs?: number;
  /** When true, canary/pre-release catalog entries are included in update notifications. Default false (stable only). */
  canaryOptIn?: boolean;
  /** Announcement banner ids the user has dismissed. Absent/empty until the first dismissal. The host
   * filters these out before pushing announcements to the renderer so a dismissed banner never reappears. */
  dismissedAnnouncementIds?: number[];
  /** Update versions the user skipped, keyed by a plugin's name or `kind:name` for other kinds. A skipped
   * update is hidden only while the offered version equals the stored one; the next version surfaces again. */
  skippedPluginUpdates?: Record<string, string>;
  /** The global automatic-update switch (design §18.7.2, §18.9). Unset means on; `false` turns automatic
   * updates off. Normalized here; the switch decides nothing until automatic apply is built (§18.10 F). */
  autoUpdate?: boolean;
  /** Per-source automatic-update switches, keyed by source id (`SOURCE_ID_RE`). An invalid id or value is dropped when read; the map is null-prototype. */
  autoUpdateSources?: Record<string, AutoUpdateSwitch>;
  /** Per-package automatic-update switches, keyed like `skippedPluginUpdates`
   * (`packageUpdateSkipKey`) and normalized with `normalizeSkippedPluginUpdateKey`; the map is null-prototype. */
  autoUpdatePackages?: Record<string, AutoUpdateSwitch>;
  /** Marketplace-installed provider packages. Defaults stay tiny; installed ids expand the provider picker without re-bundling every provider into the first-run surface. */
  installedProviderIds: MarketplaceEligibleLLMVendor[];
  /** User-installed OpenAI-compatible provider presets from Marketplace. */
  installedProviderPresets: MarketplaceInstalledProviderPreset[];
  /** Inert legacy language activation data, retained for settings compatibility. */
  installedLanguagePacks: Locale[];
  /** Messaging connections the owner installed, as the catalog declared them. Declarations only; the
   * credentials each one names are held by the connection itself in the encrypted secret store, never here. */
  installedMessagingConnections: MarketplaceInstalledMessagingConnection[];
  /** Windows main-owned selectors for settings-activated content. A null value retires a legacy ledger entry. */
  contentSelections?: Record<string, string | null>;
  /** A new address must never inherit the previous address's key, even across restart. */
  contentProviderKeyRevisions?: Record<string, string>;
}

type MarketplaceContentRecovery = import("../marketplace/content/ledger.js").MarketplaceContentRecovery;
type MarketplaceContentSelection = import("../marketplace/content/ledger.js").MarketplaceContentSelection;

const marketplaceLedgerPath = () => join(aveHome(), "packages", "ledger.json");

type SettingsRecovery = {
  bytes: Buffer | undefined;
  needsBackup: boolean;
  directory: BigIntStats | undefined;
  source?: "missing" | "readable";
  absentLedger?: "retained" | "unidentified";
};

/** The settings source the store read (parsed bytes, or none) as a recovery: a readable file is backed up under the `.recovery-` name. */
function recoveryFromSource(source: Pick<SettingsRecovery, "bytes" | "directory">): SettingsRecovery {
  return { ...source, needsBackup: source.bytes !== undefined, source: source.bytes === undefined ? "missing" : "readable" };
}

function malformedSelectionField(stored: Record<string, unknown>, marketplace: MarketplaceSettings, field: "contentSelections" | "contentProviderKeyRevisions"): boolean {
  return Object.hasOwn(stored, field) && !isDeepStrictEqual(stored[field], marketplace[field]);
}

function settingsBackups(settingsPath: string): string[] {
  const prefix = `${basename(settingsPath)}.`;
  return readdirSync(dirname(settingsPath))
    .filter((name) => name.startsWith(prefix) && /^(?:corrupt|recovery)-.+\.bak$/u.test(name.slice(prefix.length)))
    .map((name) => join(dirname(settingsPath), name));
}

/** A backup whose document or selections could not be read whole: the settings saved after it may lack selections that nothing else names. */
function hasDamagedSettingsBackup(settingsPath: string): boolean {
  try {
    return settingsBackups(settingsPath).some((path) => {
      const document: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!isRecord(document)) return true;
      const stored = isRecord(document.marketplace) ? document.marketplace : {};
      const marketplace = normalizeMarketplace({ ...stored });
      return malformedSelectionField(stored, marketplace, "contentSelections") || malformedSelectionField(stored, marketplace, "contentProviderKeyRevisions");
    });
  } catch {
    return true;
  }
}

function hasMarketplaceSelectionData(marketplace: MarketplaceSettings, ignoreEmptyMaps = false): boolean {
  return marketplace.installedProviderIds.length > 0
    || marketplace.installedProviderPresets.length > 0
    || marketplace.installedMessagingConnections.length > 0
    || (ignoreEmptyMaps
      ? Object.keys(marketplace.contentSelections ?? {}).length > 0 || Object.keys(marketplace.contentProviderKeyRevisions ?? {}).length > 0
      : marketplace.contentSelections !== undefined || marketplace.contentProviderKeyRevisions !== undefined);
}

function omitMarketplaceContent(marketplace: MarketplaceSettings, withheld: ReadonlyMap<string, string | null>): void {
  marketplace.installedProviderIds = marketplace.installedProviderIds.filter((id) => !withheld.has(`provider:${id}`));
  marketplace.installedProviderPresets = marketplace.installedProviderPresets.filter(({ providerId }) => !withheld.has(`provider:${providerId}`));
  marketplace.installedMessagingConnections = marketplace.installedMessagingConnections.filter(({ connectionId }) => !withheld.has(`messaging-connection:${connectionId}`));
  for (const key of withheld.keys()) {
    delete marketplace.contentSelections?.[key];
    if (key.startsWith("provider:")) delete marketplace.contentProviderKeyRevisions?.[key.slice("provider:".length)];
  }
}

type StageMarketplaceContent = (snapshot: AppSettings) => boolean;

export interface SettingsServiceOptions {
  sealLegacyMarketplace?: boolean;
  userDataPath: string;
  encryption: SecretEncryption;
  /** Host-owned policy, never inferred from NODE_ENV. */
  secretPolicy?: SecretPolicy;
  /** BCP-47 locale tag from the host OS (e.g. `app.getPreferredSystemLanguages()[0]`). Used only on a fresh install (no settings file) to seed the UI
   * language from the system rather than hard-coding English. Once the user has a settings file the stored value takes precedence; this field is ignored. */
  systemLocale?: string;
  /** The running app version. The load drops alert kind entries whose plugin has been absent for two minor releases (see
   * `normalizeAlertSettings`). Absent, a pre-release build, or anything but a stable `X.Y.Z` release; the resolver's `"unknown"` included; drops nothing. */
  appVersion?: string;
}

/** `current` with the listed provider presets as they were in `previous`: an entry that changed goes back, a removed one returns, one added since goes. */
function withProviderPresetsFrom(
  current: AppSettings,
  previous: AppSettings,
  providerIds: readonly string[],
): AppSettings {
  const listed = new Set(providerIds);
  const before = new Map(
    previous.marketplace.installedProviderPresets
      .filter((preset) => listed.has(preset.providerId))
      .map((preset) => [preset.providerId, preset]),
  );
  const presets: MarketplaceInstalledProviderPreset[] = [];
  for (const preset of current.marketplace.installedProviderPresets) {
    if (!listed.has(preset.providerId)) {
      presets.push(preset);
      continue;
    }
    const restored = before.get(preset.providerId);
    if (restored) presets.push(restored);
    before.delete(preset.providerId);
  }
  presets.push(...before.values());
  return {
    ...current,
    marketplace: normalizeMarketplace({ ...current.marketplace, installedProviderPresets: presets }),
  };
}

/**
 * The window layout as this run's settings load found it in the settings file, before anything was written. `read`: the file was read and holds
 * settings, and this is their layout, or none when they hold no layout. `unknown`: what the file holds is not known, so the run started on
 * defaults: no settings file (a fresh install), a file that could not be read or parsed or does not hold settings, or a stored layout (or the
 * system block that holds it) this build refused. Deleting what the saved layout does not name is safe on a `read` layout only.
 */
export type LoadedMainLayout =
  | { readonly kind: "read"; readonly layout: MainLayoutSnapshot | undefined }
  | { readonly kind: "unknown"; readonly reason: "no-file" | "unreadable" | "layout-refused" };

/** The window reads these once at its start and writes them back whole, so after an unread start that would replace the stored ones. */
const KEPT_AFTER_UNREAD_START = [
  "mainLayout", "pinnedProjectRoots", "archivedProjectRoots", "projectLabels", "recentProjectRoots", "lastViewByProject",
  "homeSeenAtByProject", "expandedProjectRoots",
] as const satisfies readonly (keyof SystemSettings)[];

/** What a read settings file holds of the layout: the stored system block and layout against what normalization kept of them. */
function mainLayoutAsStored(holdsSettings: boolean, storedSystem: unknown, normalized: MainLayoutSnapshot | undefined): LoadedMainLayout {
  if (!holdsSettings) return { kind: "unknown", reason: "unreadable" };
  if (storedSystem === undefined) return { kind: "read", layout: undefined };
  if (storedSystem === null || typeof storedSystem !== "object" || Array.isArray(storedSystem)) return { kind: "unknown", reason: "layout-refused" };
  const storedLayout = (storedSystem as { mainLayout?: unknown }).mainLayout;
  if (storedLayout === undefined) return { kind: "read", layout: undefined };
  return normalized === undefined ? { kind: "unknown", reason: "layout-refused" } : { kind: "read", layout: normalized };
}

/** Carries a change's admission to the step that saves it. */
export interface SettingsWriteAdmission {
  /** Stored fields that must change together under this admission. */
  readonly field: readonly [section: "features" | "memoryEmbedding", name: string, ...names: string[]];
  /** Checked in the step that writes the file. Anything but true keeps the change out of it. */
  readonly canCommit: () => boolean;
}

interface StagedSettingsWrite {
  admission: SettingsWriteAdmission;
  apply: (settings: AppSettings) => void;
  refuse: () => void;
}

function stageSettingsWrite(admission: SettingsWriteAdmission, value: object, refuse: () => void): StagedSettingsWrite {
  const [section, ...names] = admission.field;
  const fields = structuredClone(value) as Record<string, unknown>;
  return { admission, refuse, apply(settings) {
    let target = settings[section] as Record<string, unknown> | undefined;
    for (const name of names) {
      if (Object.hasOwn(fields, name)) {
        target ??= (settings[section] = {});
        target[name] = fields[name];
      } else {
        delete target?.[name];
      }
    }
  } };
}

/** The admission of a change no longer held when its save ran: the field is back to what is on disk. */
export class SettingsWriteRefusedError extends Error {
  constructor() { super("The settings change lost its admission before it was saved"); }
}

export class SettingsService {
  private readonly changeListeners = new Map<keyof AppSettings | "marketplaceContentRecoveryRequired", Set<() => void>>();
  private savedSkillMemoryGeneration: string | undefined;
  private providerConfigRevision = 0;
  private readonly secretGenerations = new Map<string, number>();
  private observedSecretFingerprint: string | null | "unreadable" | undefined;
  private observedSecretMutation: number | null = null;
  private secretMutationRegressed = false;
  private readonly leaseStateListeners = new Set<() => void>();

  getProviderConfigRevision(): number { return this.providerConfigRevision; }
  getSecretGeneration(key: string): number {
    // Every issuance/use samples shared file identity. Unchanged metadata reuses its verified bytes; another writer's replacement forces a read.
    const fingerprint = this.readSecretFingerprint();
    if (this.observedSecretFingerprint === undefined) {
      this.observedSecretFingerprint = fingerprint;
    } else if (fingerprint !== this.observedSecretFingerprint) {
      this.observedSecretFingerprint = fingerprint;
      this.secretStatesChanged(this.secretGenerations.keys());
    }
    if (!this.secretGenerations.has(key)) this.secretGenerations.set(key, 0);
    return this.secretGenerations.get(key)!;
  }
  private readSecretFingerprint(): string | null | "unreadable" {
    try { return this.identityFingerprint(this.secretStore.identity()); } catch { return "unreadable"; }
  }
  private identityFingerprint(identity: SecretDocumentIdentity | null): string | null | "unreadable" {
    const mutation = identity?.mutation ?? null;
    // A previously observed writer counter cannot disappear or move backwards.
    if (this.observedSecretMutation !== null && (mutation === null || mutation < this.observedSecretMutation)) {
      this.secretMutationRegressed = true;
      return "unreadable";
    }
    if (this.secretMutationRegressed) return "unreadable";
    if (mutation !== null) this.observedSecretMutation = mutation;
    return identity === null ? null : `${mutation ?? "legacy"}:${identity.fingerprint}`;
  }
  isSecretIdentityUsable(): boolean { return this.observedSecretFingerprint !== "unreadable"; }
  onLeaseStateChanged(listener: () => void): () => void {
    this.leaseStateListeners.add(listener);
    return () => { this.leaseStateListeners.delete(listener); };
  }
  private notifyLeaseState(): void {
    for (const listener of this.leaseStateListeners) {
      try { listener(); } catch (error) { log.warn({ error }, "lease state listener failed"); }
    }
  }
  private providerConfigChanged(): void {
    this.providerConfigRevision += 1;
    this.notifyLeaseState();
  }
  private secretStateChanged(key: string): void {
    this.secretStatesChanged([key]);
  }
  private secretStatesChanged(keys: Iterable<string>): void {
    const changed = new Set(keys);
    if (changed.size === 0) return;
    for (const key of changed) this.secretGenerations.set(key, (this.secretGenerations.get(key) ?? 0) + 1);
    this.notifyLeaseState();
  }
  private pendingMarketplaceContent?: MarketplaceContentRecovery;
  private readonly managedMarketplace: boolean;
  /** The load found a recovery marker and did not settle it: a save under a hold stores one again. */
  private loadedMarker = false;
  /** Why the file is there but could not be read. A damaged file is read, so it sets nothing here. */
  private readFailure: unknown;
  private marketplaceSelection!: MarketplaceContentSelection["status"];
  #committedMarketplaceSelectors: MarketplaceSettings["contentSelections"];
  private contentRepair = new Map<string, string | null>();
  private recoveryRecord?: ReadonlySet<string>;
  private settingsSource?: Pick<SettingsRecovery, "bytes" | "directory">;
  private settingsRecovery?: SettingsRecovery;
  /** Where this start kept the damaged settings file that it reset. Set by the first save, which replaces that file. */
  private damagedCopy?: string;
  private readonly settingsPath: string;
  private readonly secretsPath: string;
  private readonly secretStore: SecretDocumentStore;
  private settings!: AppSettings;
  /** The settings last written to disk (or loaded): what memory returns to when a save fails. */
  private saved!: AppSettings;
  /** What the load found of the window layout on disk; later writes do not change it. */
  private mainLayoutAsLoaded!: LoadedMainLayout;
  /** The start could not read the file, so the window holds defaults of {@link KEPT_AFTER_UNREAD_START} until the restart. */
  private startUnread = false;
  /** Writes whose change is in memory but not yet on disk (see `commit`). */
  private unsaved: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    staged?: StagedSettingsWrite;
    marketplaceContent?: StageMarketplaceContent;
    validateMarketplaceContent?: () => void;
  }> = [];
  private saving = false;
  /** Provider-preset keys left next to an address they were not entered for: their deletion failed and so did the
   * save that put their old address back. This process never hands them out, and deletes them once a save lands again. */
  private readonly withheldSecretKeys = new Set<string>();
  /** Provider-preset keys whose old address is being saved back. They are not handed out until that save lands; if it fails they are withheld. */
  private readonly restoringSecretKeys = new Set<string>();
  /** Provider-preset keys with an invalidation in flight (saved or not, deletion unsettled), counted. */
  private readonly invalidatingSecretKeys = new Map<string, number>();
  /** Keys entered again while an invalidation of them was in flight, with the preset they were entered next to: that is their address now. */
  private readonly reenteredSecretKeys = new Map<string, MarketplaceInstalledProviderPreset | undefined>();
  /** Re-entered keys whose new value is written: the only ones read while their invalidation runs. */
  private readonly writtenReentries = new Set<string>();

  constructor(private readonly options: SettingsServiceOptions) {
    this.managedMarketplace = isWindows() || options.sealLegacyMarketplace === true;
    const dir = resolve(options.userDataPath);
    prepareAppSettingsDirectory(dir);
    this.settingsPath = settingsFilePath();
    this.secretsPath = secretsFilePath(dir);
    this.secretStore = new SecretDocumentStore({
      path: this.secretsPath,
      policy: options.secretPolicy ?? "packaged",
      encryption: options.encryption,
      onCommittedSecretsChanged: (keys, before, after) => {
        // Fence leases at the file swap; awaited callers can resume only after lock release.
        const changed = new Set(keys);
        if (this.observedSecretMutation !== null
          && (before?.mutation === null || before?.mutation === undefined
            || before.mutation < this.observedSecretMutation)) this.secretMutationRegressed = true;
        if (this.observedSecretFingerprint !== undefined
          && this.observedSecretFingerprint !== (before === null ? null : `${before.mutation ?? "legacy"}:${before.fingerprint}`)) {
          for (const key of this.secretGenerations.keys()) changed.add(key);
        }
        this.observedSecretFingerprint = this.identityFingerprint(after);
        this.secretStatesChanged(changed);
      },
    });
    this.load();
  }

  /** Takes the values from disk, at the start and when a file that could not be read is back. */
  private load(): void {
    const { options } = this;
    let absentInventory: boolean | undefined;
    if (this.managedMarketplace) {
      const path = marketplaceLedgerPath();
      const snapshot = ContentLedger.settingsSnapshot(path, { status: "missing", settingsPath: this.settingsPath }, this);
      this.pendingMarketplaceContent = snapshot.settingsJournal;
      absentInventory = snapshot.absentInventory;
      this.captureRecovery(path, absentInventory, new Map());
    }
    const { settings: loaded, writeBack: needsWriteBack, mainLayout, marketplaceSelection } = this.loadSettings(
      options.appVersion, options.systemLocale, options.sealLegacyMarketplace === true, absentInventory,
    );
    this.settings = loaded;
    this.saved = structuredClone(loaded);
    this.marketplaceSelection = marketplaceSelection;
    if (this.settingsRecovery?.absentLedger && this.pendingMarketplaceContent?.kind === "unavailable" && this.pendingMarketplaceContent.retainedPayload) {
      this.pendingMarketplaceContent = undefined;
    }
    this.mainLayoutAsLoaded = structuredClone(mainLayout);
    // Migration write-back (appearance schema, one-time markers): persist so the next load is clean.
    if (needsWriteBack) {
      void this.commit().catch(() => { /* best-effort — next load re-migrates */ });
    }
  }

  /** Fails with the read error while the values in memory are defaults because the file could not be read. */
  assertRead(): void {
    if (this.readFailure !== undefined) throw this.readFailure;
  }

  /** Loads a file that could not be read, once it can be, and tells the observers what changed. False while it still cannot be read. */
  async readAgain(stopped: () => boolean): Promise<boolean> {
    if (this.readFailure === undefined) return true;
    this.startUnread = true;
    // Asks without blocking; the load itself runs once.
    try {
      if (!(await lstat(this.settingsPath)).isFile()) return false;
      await readFile(this.settingsPath);
    } catch { return false; }
    if (stopped()) return false;
    const { readFailure, settings: before } = this;
    this.readFailure = undefined;
    try { this.load(); }
    catch (error) {
      this.readFailure = readFailure;
      throw error;
    }
    if (this.readFailure !== undefined) return false;
    for (const key of this.changeListeners.keys()) {
      if (key === "marketplaceContentRecoveryRequired" || !isDeepStrictEqual(before[key], this.settings[key])) this.notifySavedChange(key);
    }
    return true;
  }

  async migrateSecrets(): Promise<boolean> {
    return this.secretStore.migrate();
  }

  /** Delete the API key stored for each removed vendor ({@link RETIRED_LLM_VENDOR_IDS}). Nothing can use it: the vendor's service is gone and no
   * route reads the key. Runs on every boot and writes only while a key remains, so a failed delete is retried next boot and never fails the boot. */
  async deleteRetiredLlmVendorApiKeys(): Promise<void> {
    for (const vendor of RETIRED_LLM_VENDOR_IDS) {
      try {
        const proof = await proveRemoval({
          kind: "record", key: `llm.apiKey.${vendor}`,
          read: () => this.secretStore.identity(),
          erase: (key) => this.deleteSecret(key),
        }, () => RETIRED_LLM_VENDOR_IDS.some((id) => id === vendor));
        if (proof) await removeContent(proof);
      } catch {
        // A secret-store exception can contain credential material.
        log.warn("retired vendor %s API key delete failed; retrying next boot", vendor);
      }
    }
  }

  /** Delete the stored keys of removed marketplace providers and of addresses they no longer use. Runs after a saved removal and on every start,
   * so a failed or interrupted delete is retried next start and never fails the removal. */
  async deleteUnusedProviderKeys(): Promise<void> {
    try {
      for (const name of this.unusedProviderKeys()) {
        if (!await this.secretStore.has(name)) continue;
        const proof = await proveRemoval({
          kind: "record", key: name,
          read: () => this.secretStore.identity(),
          erase: async (key) => { await this.secretStore.delete(key); },
        }, () => this.unusedProviderKeys().includes(name));
        if (proof) await removeContent(proof);
      }
    } catch (error) {
      // A secret-store exception can contain credential material.
      const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).name;
      log.warn("unused provider key delete failed (%s); retrying next start", reason);
    }
  }

  /** A deleted key cannot be brought back: none is unused while the settings or the installed packages are in doubt, or while a copy set aside names it. */
  private unusedProviderKeys(): string[] {
    const source = this.settingsSource?.bytes;
    const selection = this.getSavedMarketplaceContentSelection();
    if (!this.managedMarketplace || !isAveHomeConfigurationOwner() || !source || selection.status !== "verified"
      || !this.settingsRecoverySourceMatches(source)) return [];
    const { states, settingsRevisions } = ContentLedger.settingsSnapshot(marketplaceLedgerPath(), selection, this);
    if (!states.every((state) => state.state === "settled" ? !state.pendingRollback : state.state === "removed")) return [];
    const replaced = replacedProviderKeys(settingsRevisions, selection.selections);
    if (replaced.length === 0) return [];
    try {
      const documents = [source.toString("utf8"), ...settingsBackups(this.settingsPath).map((path) => readFileSync(path, "utf8"))];
      const named = new Set(documents.flatMap(namedProviderKeys));
      return replaced.filter((name) => !named.has(name));
    } catch {
      // What cannot be read whole may name any of them.
      return [];
    }
  }

  getSettingsFilePath(): string {
    return this.settingsPath;
  }

  getAll(): AppSettings {
    const settings = structuredClone(this.settings);
    settings.marketplace = this.visibleMarketplace(settings.marketplace);
    return settings;
  }

  private visibleMarketplace(marketplace: MarketplaceSettings, selection?: MarketplaceContentSelection): MarketplaceSettings {
    if (!this.managedMarketplace) return marketplace;
    if (this.saved && selection === undefined) {
      const { installedProviderIds, installedProviderPresets, installedMessagingConnections, contentSelections, contentProviderKeyRevisions } = this.saved.marketplace;
      marketplace = { ...marketplace, installedProviderIds, installedProviderPresets, installedMessagingConnections, contentSelections, contentProviderKeyRevisions };
    }
    const { hold, states } = ContentLedger.settingsSnapshot(
      marketplaceLedgerPath(), selection ?? this.getSavedMarketplaceContentSelection(), this,
    );
    if (hold) return {
      ...marketplace,
      installedProviderIds: [],
      installedProviderPresets: [],
      installedMessagingConnections: [],
      contentSelections: undefined,
      contentProviderKeyRevisions: undefined,
    };
    const hidden = new Map<string, null>();
    for (const outcome of states) {
      if (outcome.state === "settled" || outcome.state === "removed") continue;
      const key = `${outcome.target.kind}:${outcome.target.name}`;
      if (isSettingsContentKey(key)) hidden.set(key, null);
    }
    if (hidden.size > 0) {
      marketplace = structuredClone(marketplace);
      omitMarketplaceContent(marketplace, hidden);
    }
    return marketplace;
  }

  /** Preserve settings evidence even if an editor submitted only the visible marketplace entries. */
  private preservePendingMarketplaceContent(next: MarketplaceSettings, prior = this.settings.marketplace, selections?: MarketplaceSettings["contentSelections"]): void {
    const pending = this.pendingMarketplaceContent;
    if (!pending) return;
    if (pending.kind === "unavailable") {
      next.installedProviderIds = prior.installedProviderIds;
      next.installedProviderPresets = prior.installedProviderPresets;
      next.installedMessagingConnections = prior.installedMessagingConnections;
      return;
    }
    if (selections?.[`${pending.kind}:${pending.name}`]) return;
    const preserve = <T>(items: T[], previous: T[], id: (item: T) => string) => items.filter((item) => id(item) !== pending.name)
      .concat(previous.filter((item) => id(item) === pending.name));
    if (pending.kind === "provider") {
      next.installedProviderIds = preserve(next.installedProviderIds, prior.installedProviderIds, (id) => id);
      next.installedProviderPresets = preserve(next.installedProviderPresets, prior.installedProviderPresets, ({ providerId }) => providerId);
    } else {
      next.installedMessagingConnections = preserve(next.installedMessagingConnections, prior.installedMessagingConnections, ({ connectionId }) => connectionId);
    }
  }

  /** The window layout as the settings file held it when this run loaded it ({@link LoadedMainLayout}), whatever has been written since. */
  loadedMainLayout(): LoadedMainLayout {
    return structuredClone(this.mainLayoutAsLoaded);
  }

  private isMarketplaceSelectionUnavailable(): boolean {
    return this.managedMarketplace && this.marketplaceSelection === "unavailable";
  }

  private assertSavedSettingsReadable(): void {
    if (this.isMarketplaceSelectionUnavailable()) {
      throw new Error("Marketplace content recovery required for settings save");
    }
    this.assertRead();
  }

  private captureRecovery(
    path: string, inventory: boolean | undefined, previous = this.contentRepair, ...marketplaces: MarketplaceSettings[]
  ): void {
    const { repair, record } = collectRecoveryIdentities(path, previous, inventory === true, ...marketplaces);
    this.contentRepair = repair;
    this.recoveryRecord = inventory !== undefined && record && [...repair.keys()].some((key) => !record.has(key))
      ? updateRecoveryIdentities(path, { add: repair.keys() }) : record;
  }
  private assertMarketplaceContentRecovered(selections?: NonNullable<MarketplaceSettings["contentSelections"]>, validate?: () => void): void {
    this.assertSavedSettingsReadable();
    const pending = this.pendingMarketplaceContent;
    if ((pending && (pending.kind === "unavailable" || selections === undefined
      || !validate && Object.hasOwn(selections, `${pending.kind}:${pending.name}`)))
      || (this.contentRepair.size > 0 && !validate && (!selections
        || Object.keys(selections).some((key) => this.contentRepair.has(key))))) {
      throw new Error("Marketplace content recovery required for selection");
    }
  }

  assertMarketplaceContentSelectionChange(kind: "provider" | "messaging-connection", name: string): void {
    const key = `${kind}:${name}`;
    if (this.managedMarketplace && this.contentRepair.has(key)) {
      const record = updateRecoveryIdentities(marketplaceLedgerPath());
      if (!record || (!this.recoveryRecord || this.recoveryRecord.has(key)) && !record.has(key)) {
        throw new Error("Recovery identities unavailable");
      }
    }
    const pending = this.pendingMarketplaceContent;
    const pendingKey = pending && pending.kind !== "unavailable" ? `${pending.kind}:${pending.name}` : undefined;
    if ((!this.contentRepair.has(key) && pendingKey !== key) || this.isMarketplaceSelectionUnavailable()) {
      this.assertMarketplaceContentRecovered({ [key]: null });
    }
  }

  private readonly heldSettingsRepairProof = (key: string): string | undefined => {
    const pending = this.pendingMarketplaceContent;
    const pendingKey = pending && pending.kind !== "unavailable" ? `${pending.kind}:${pending.name}` : undefined;
    const source = this.settingsRecovery ?? this.settingsSource;
    const path = marketplaceLedgerPath();
    if (!this.managedMarketplace || (!this.contentRepair.has(key) && pendingKey !== key)
      || !source || !this.settingsRecoverySourceMatches(source.bytes)
      || pending?.kind === "unavailable" || this.settingsRecovery?.absentLedger === "retained" && absentLedgerInventory(path, this.getSavedMarketplaceContentSelection()) !== false
      || updateRecoveryIdentities(path) === undefined) return;
    if (this.settingsRecovery && isWindows()) {
      try {
        const directory = lstatSync(dirname(this.settingsPath), { bigint: true, throwIfNoEntry: false });
        if (!directory?.isDirectory() || directory.dev !== source.directory?.dev || directory.ino !== source.directory?.ino) return;
      } catch {
        return;
      }
    }
    return settingsRepairProof(this.settingsPath, key);
  };

  prepareHeldSettingsRepair(key: string): void {
    const proof = this.heldSettingsRepairProof(key);
    if (!proof) {
      throw new Error("Marketplace content recovery required for selection");
    }
    const path = marketplaceLedgerPath();
    const written = updateRecoveryIdentities(path, { add: [key] });
    this.recoveryRecord = written ?? updateRecoveryIdentities(path);
    if (!written?.has(key) || this.heldSettingsRepairProof(key) !== proof) {
      throw new Error("Marketplace content recovery required for selection");
    }
    if (this.settingsRecovery) this.settingsRecovery.absentLedger = undefined;
    this.marketplaceSelection = "verified";
  }

  getSavedMarketplaceContentSelection(): MarketplaceContentSelection {
    const pending = this.pendingMarketplaceContent;
    const hold = this.settingsRecovery?.absentLedger;
    const repairProof = this.managedMarketplace && (pending && pending.kind !== "unavailable" || this.contentRepair.size > 0)
      ? { repairProof: this.heldSettingsRepairProof } : {};
    if (this.managedMarketplace && this.recoveryRecord === undefined) return { status: "unavailable", repair: this.contentRepair };
    if (hold) return { status: "unavailable", ...(hold === "retained" && { retainedPayload: true }), repair: this.contentRepair, ...repairProof };
    if (pending?.kind === "unavailable" || this.marketplaceSelection === "unavailable") return {
      status: "unavailable", retainedPayload: pending?.kind === "unavailable" ? pending.retainedPayload : undefined,
      ...(this.contentRepair.size > 0 || this.recoveryRecord === undefined && isWindows()
        ? { repair: this.contentRepair } : {}),
      ...repairProof,
    };
    const selections = this.managedMarketplace ? this.#committedMarketplaceSelectors : this.saved.marketplace.contentSelections;
    if (!selections && this.marketplaceSelection === "missing") return { status: "missing", settingsPath: this.settingsPath };
    return {
      status: "verified",
      selections: structuredClone(selections ?? {}),
      settingsPath: this.settingsPath,
      declaredKeys: [
        ...this.saved.marketplace.installedProviderPresets.map(({ providerId }) => `provider:${providerId}`),
        ...this.saved.marketplace.installedMessagingConnections.map(({ connectionId }) => `messaging-connection:${connectionId}`),
      ],
      ...repairProof,
      ...(this.contentRepair.size > 0 || isWindows() && this.recoveryRecord === undefined
        ? { repair: this.contentRepair } : {}),
    };
  }

  /** Whether a package that is still installed is hidden because its files could not be verified. A removed one is not. */
  isMarketplaceContentWithheld(kind: "provider" | "messaging-connection", name: string): boolean {
    if (!this.managedMarketplace) return false;
    const { hold, states } = ContentLedger.settingsSnapshot(marketplaceLedgerPath(), this.getSavedMarketplaceContentSelection(), this);
    const own = (item: { kind: string; name: string }) => item.kind === kind && item.name === name;
    // A hold hides every package, also one whose record cannot be read.
    return states.some((entry) => entry.state !== "settled" && entry.state !== "removed" && own(entry.target))
      || (hold && !states.some((entry) => entry.state === "removed" && entry.retained.some(own)));
  }

  get<K extends keyof AppSettings>(key: K): AppSettings[K] {
    return structuredClone(key === "marketplace" ? this.visibleMarketplace(this.settings.marketplace) as AppSettings[K] : this.settings[key]);
  }

  getSaved<K extends keyof AppSettings>(key: K): AppSettings[K] {
    return structuredClone(key === "marketplace" ? this.visibleMarketplace(this.saved.marketplace) as AppSettings[K] : this.saved[key]);
  }

  getSavedSkillMemoryGeneration(): string | undefined {
    return this.savedSkillMemoryGeneration;
  }

  async set<K extends keyof AppSettings>(key: K, value: AppSettings[K], admission?: SettingsWriteAdmission): Promise<void> {
    const persist = async () => {
      if (key === "marketplace") this.assertMarketplaceContentRecovered();
      let refused = false;
      if (admission) {
        if (key !== admission.field[0] || !value || typeof value !== "object") throw new SettingsWriteRefusedError();
        await this.commit(stageSettingsWrite(admission, value, () => { refused = true; }));
      } else {
        this.settings[key] = value;
        if (key === "llm" || key === "marketplace") this.providerConfigChanged();
        await this.commit();
      }
      if (refused) throw new SettingsWriteRefusedError();
      for (const listener of key === "features" ? [] : this.changeListeners.get(key) ?? []) {
        try { listener(); } catch (error) { log.warn({ error }, "settings change listener failed"); }
      }
    };
    return key === "marketplace" ? withInstalledStateMutation(persist) : persist();
  }

  getDamagedCopy(): string | undefined {
    return this.damagedCopy;
  }

  /** Observes writes after they reach disk. Callbacks must not block the writer. */
  onChanged(key: keyof AppSettings | "marketplaceContentRecoveryRequired", listener: () => void): () => void {
    let listeners = this.changeListeners.get(key);
    if (!listeners) this.changeListeners.set(key, (listeners = new Set()));
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  async patch(
    partial: Partial<Omit<
      AppSettings,
      | "llm" | "chat" | "marketplace" | "shortcuts" | "telemetry" | "appliedMigrations"
      | "alerts" | "retiredPluginConfigs" | "upstreamProxy" | "appearance" | "documents" | "memoryEmbedding" | "decisionModels" | "orchestrator" | "safetyFilter" | "permissions"
    >> & {
      // Each of the two permission settings is saved on its own.
      permissions?: Partial<NonNullable<AppSettings["permissions"]>>;
      // Each document setting is saved on its own.
      documents?: Partial<DocumentSettings>;
      appearance?: Partial<Omit<AppearanceSettings, "terminalFont" | "terminal">> & {
        terminalFont?: Partial<AppearanceSettings["terminalFont"]>;
        terminal?: Partial<AppearanceSettings["terminal"]>;
      };
      marketplace?: Partial<MarketplaceSettings>;
      llm?: LLMSettingsPatch;
      chat?: Partial<ChatSettings>;
      shortcuts?: ShortcutSettingsPatch;
      // Field by field, like the blocks above: the telemetry surface writes one switch or one address at a time,
      // and demanding the whole block would make every such write a read-modify-write the caller could get wrong.
      telemetry?: Partial<TelemetrySettings>;
    },
    options: { admission?: SettingsWriteAdmission; notifyLlmListeners?: boolean; validateMarketplaceContent?: () => void } = {},
  ): Promise<AppSettings> {
    return partial.marketplace
      ? withInstalledStateMutation(() => this.patchSettings(partial, options))
      : this.patchSettings(partial, options);
  }

  private async patchSettings(
    partial: Parameters<SettingsService["patch"]>[0],
    { admission, notifyLlmListeners = false, validateMarketplaceContent }: NonNullable<Parameters<SettingsService["patch"]>[1]>,
  ): Promise<AppSettings> {
    if (this.startUnread && partial.system) {
      const system = { ...partial.system };
      for (const key of KEPT_AFTER_UNREAD_START) delete system[key];
      partial = { ...partial, system };
    }
    const featurePatch = partial.features;
    if (featurePatch) {
      for (const key of WORKTREE_SEED_FIELDS) {
        if (Object.hasOwn(featurePatch, key) && !isWorktreeSeedPatternList(featurePatch[key])) {
          throw new Error(`Invalid features.${key}: expected a list of strings`);
        }
      }
    }
    if (partial.chat?.subAgentMaxRounds !== undefined && !isSubAgentMaxRounds(partial.chat.subAgentMaxRounds)) throw new Error("Invalid sub-agent round budget");
    if (partial.telemetry?.level !== undefined && !isTelemetryLevel(partial.telemetry.level)) throw new Error("Invalid telemetry level");
    const terminalFontPatch = partial.appearance?.terminalFont;
    if (terminalFontPatch && Object.prototype.hasOwnProperty.call(terminalFontPatch, "family") && !isValidFontFamilyOverride(terminalFontPatch.family)) {
      throw new Error("Invalid terminal font family");
    }
    // Refused before anything is written: the settings page would otherwise show the value it sent as saved.
    if (partial.appearance?.terminal !== undefined) {
      mergeTerminalBehavior({ ...this.settings.appearance.terminal }, partial.appearance.terminal, (field) => { throw new Error(field === null ? "Invalid terminal settings: not a set of fields" : `Invalid terminal setting: ${field}`); });
    }
    const chatPatch = partial.chat;
    if (
      chatPatch
      && typeof chatPatch === "object"
      && !Array.isArray(chatPatch)
      && Object.prototype.hasOwnProperty.call(chatPatch, "processingDisplayLevel")
      && !isProcessingDisplayLevel(chatPatch.processingDisplayLevel)
    ) {
      throw new SettingsPatchValidationError();
    }
    if (partial.permissions !== undefined && !isPermissionsSettingsPatch(partial.permissions)) throw new UnansweredCardCloseSettingsError();
    // Validated before anything is applied, so a refused rebind leaves the whole patch unapplied.
    const nextShortcutBindings = partial.shortcuts?.bindings === undefined
      ? undefined
      : applyShortcutBindingsPatch(this.settings.shortcuts, partial.shortcuts.bindings, shortcutPlatformOf(process.platform));
    const previousSettings = structuredClone(this.settings);
    const contentPatch = partial.marketplace?.contentSelections !== undefined
      ? partial.marketplace : undefined;
    if (partial.marketplace?.contentProviderKeyRevisions !== undefined) this.assertMarketplaceContentRecovered();
    if (contentPatch) this.assertMarketplaceContentRecovered(contentPatch.contentSelections, validateMarketplaceContent);
    const marketplacePatch = contentPatch ? undefined : partial.marketplace;
    const nextMarketplace = marketplacePatch
      ? normalizeMarketplace({
          ...this.settings.marketplace,
          ...marketplacePatch,
        })
      : this.settings.marketplace;
    if (marketplacePatch) {
      if (hasMarketplaceSelectionData(nextMarketplace)) this.assertSavedSettingsReadable();
      if (this.contentRepair.size > 0) omitMarketplaceContent(nextMarketplace, this.contentRepair);
      this.preservePendingMarketplaceContent(nextMarketplace);
      nextMarketplace.installedProviderPresets = preserveInstalledProviderPresetMetadata(
        this.settings.marketplace.installedProviderPresets,
        nextMarketplace.installedProviderPresets,
      );
    }
    const providerPresetSecretInvalidationIds = marketplacePatch
      ? marketplaceProviderPresetSecretInvalidationIds(
          this.settings.marketplace.installedProviderPresets,
          nextMarketplace.installedProviderPresets,
        )
      : [];
    if (partial.llm) {
      if (partial.llm.fallbackChain?.some((entry) => Object.hasOwn(entry, "midConversation") && entry.midConversation !== true)) {
        throw new Error("Invalid fallback chain entry");
      }
      if (Object.hasOwn(partial.llm, "compactionModelSelection")
        && (!isCompactionModelSelection(partial.llm.compactionModelSelection)
          || (partial.llm.compactionModelSelection !== null && !partial.llm.compactionModelSelection?.route))) {
        throw new Error("Invalid compaction model selection");
      }
      if (Object.hasOwn(partial.llm, "memoryManagerModelSelection")
        && (!isMemoryManagerModelSelection(partial.llm.memoryManagerModelSelection)
          || (partial.llm.memoryManagerModelSelection !== null && !partial.llm.memoryManagerModelSelection?.route))) {
        throw new Error("Invalid memory manager model selection");
      }
      const nextLlm = mergeLlmPatch(
        this.settings.llm,
        partial.llm,
        nextMarketplace.installedProviderPresets,
      );
      if (getLlmVendorSettings(nextLlm.vendors, "openai-compatible").wire
        !== getLlmVendorSettings(this.settings.llm.vendors, "openai-compatible").wire) {
        for (const [key, entry] of Object.entries(nextLlm.modelListCache)) {
          if (entry.vendor === "openai-compatible" && !entry.credentialScope) delete nextLlm.modelListCache[key];
        }
      }
      this.settings.llm = nextLlm;
    }
    if (partial.chat) this.settings.chat = normalizeChat({ ...this.settings.chat, ...partial.chat });
    if (partial.a2aRemote) this.settings.a2aRemote = normalizeA2ARemote({ ...this.settings.a2aRemote, ...partial.a2aRemote });
    if (partial.webSearch) this.settings.webSearch = normalizeWebSearch(partial.webSearch, this.settings.webSearch, PATCHED_FIELD);
    if (marketplacePatch) {
      this.settings.marketplace = nextMarketplace;
      const normalizedLlm = mergeLlmPatch(
        this.settings.llm,
        {},
        nextMarketplace.installedProviderPresets,
      );
      this.settings.llm = normalizedLlm;
      this.settings.llm = withoutMarketplaceDefaultModels(
        this.settings.llm,
        nextMarketplace.installedProviderPresets,
        this.settings.appliedMigrations ??= [],
      );
    }
    if (partial.llm || marketplacePatch) {
      this.settings.llm = reconcileLlmModelRetirement(this.settings.llm, nextMarketplace.installedProviderPresets);
      if (marketplacePatch
        || Object.keys(partial.llm ?? {}).some((key) => key !== "dismissedModelDeprecations")
        || !isDeepStrictEqual(previousSettings.llm.retiredProvider, this.settings.llm.retiredProvider)) {
        this.providerConfigChanged();
      }
    }
    if (partial.routine) {
      this.settings.routine = { ...this.settings.routine, ...partial.routine };
    }
    if (partial.permissions) {
      this.settings.permissions = { unansweredCardCloseMinutes: partial.permissions.unansweredCardCloseMinutes };
    }
    if (partial.privacy) {
      this.settings.privacy = normalizePrivacy(partial.privacy, this.settings.privacy, PATCHED_FIELD);
    }
    if (partial.plugins) {
      this.settings.plugins = { ...this.settings.plugins, ...partial.plugins };
    }
    if (partial.updates) {
      this.settings.updates = { ...this.settings.updates, ...partial.updates };
    }
    if (partial.telemetry) {
      // Field-level validation (mirrors `system`/`diagnostics`). These fields decide whether the app talks to a remote host at all, so a malformed payload must not be able to
      // persist one; and an `enabled` that is not a boolean would be read as OFF by `enabled !== true`, silently meaning the opposite of what a truthy-looking value suggests.
      const nextTelemetry: TelemetrySettings = { ...this.settings.telemetry };
      acceptField(
        nextTelemetry, "enabled", partial.telemetry.enabled,
        isBooleanValue, "telemetry", PATCHED_FIELD,
      );
      acceptField(
        nextTelemetry, "crashReportingEnabled", partial.telemetry.crashReportingEnabled,
        isBooleanValue, "telemetry", PATCHED_FIELD,
      );
      acceptField(
        nextTelemetry, "telemetryPromptAnswered", partial.telemetry.telemetryPromptAnswered,
        isBooleanValue, "telemetry", PATCHED_FIELD,
      );
      for (const key of TELEMETRY_TEXT_KEYS) {
        acceptTelemetryText(nextTelemetry, key, partial.telemetry[key], PATCHED_FIELD);
      }
      if (partial.telemetry.level !== undefined) {
        nextTelemetry.level = partial.telemetry.level;
        Object.assign(nextTelemetry, telemetryLevelFlags(partial.telemetry.level));
      } else if (partial.telemetry.enabled !== undefined || partial.telemetry.crashReportingEnabled !== undefined) {
        nextTelemetry.level = telemetryLevel({ enabled: nextTelemetry.enabled, crashReportingEnabled: nextTelemetry.crashReportingEnabled });
      }
      this.settings.telemetry = nextTelemetry;
    }
    if (partial.diagnostics) {
      // Field-level validation (mirrors `system`/`features`): an invalid includeCrashDumps or out-of-range logRetentionDays is coerced/dropped so a
      // malformed renderer/IPC payload can never persist an unsafe value. normalizeDiagnostics clamps retention to [1,365] and drops non-booleans.
      this.settings.diagnostics = normalizeDiagnostics({
        ...this.settings.diagnostics,
        ...partial.diagnostics,
      });
    }
    if (partial.appearance) {
      const patch = partial.appearance as unknown as Record<string, unknown>;
      const nextAppearance: AppearanceSettings = { ...this.settings.appearance, schemaVersion: 3 };
      acceptField(nextAppearance, "mode", patch.mode, isAppearanceMode, "appearance", PATCHED_FIELD);
      acceptField(nextAppearance, "darkScheme", patch.darkScheme, isDarkSchemeId, "appearance", PATCHED_FIELD);
      acceptField(nextAppearance, "lightScheme", patch.lightScheme, isLightSchemeId, "appearance", PATCHED_FIELD);
      acceptField(nextAppearance, "glassTint", patch.glassTint, isGlassTint, "appearance", PATCHED_FIELD);
      acceptField(nextAppearance, "zoomLevel", patch.zoomLevel, isZoomLevel, "appearance", PATCHED_FIELD);
      if ("language" in patch) nextAppearance.language = normalizeLocale(patch.language);
      const fontPatch = patch.font;
      if (fontPatch && typeof fontPatch === "object" && !Array.isArray(fontPatch)) {
        const font = fontPatch as Record<string, unknown>;
        const mergedFont: AppearanceFontSettings = { ...this.settings.appearance.font };
        if (isValidFontFamilyOverride(font.family)) mergedFont.family = font.family;
        if (typeof font.sizeScale === "number" && (FONT_SIZE_SCALE_VALUES as readonly number[]).includes(font.sizeScale)) mergedFont.sizeScale = font.sizeScale as FontSizeScale;
        nextAppearance.font = mergedFont;
      }
      const terminalFontPatch = patch.terminalFont;
      if (terminalFontPatch && typeof terminalFontPatch === "object" && !Array.isArray(terminalFontPatch)) {
        const font = terminalFontPatch as Record<string, unknown>;
        const mergedFont = { ...this.settings.appearance.terminalFont };
        acceptField(mergedFont, "family", font.family, isValidFontFamilyOverride, "appearance.terminalFont", PATCHED_FIELD);
        acceptField(mergedFont, "size", font.size, isTerminalFontSize, "appearance.terminalFont", PATCHED_FIELD);
        acceptField(mergedFont, "lineHeight", font.lineHeight, isTerminalLineHeight, "appearance.terminalFont", PATCHED_FIELD);
        nextAppearance.terminalFont = mergedFont;
      }
      if (patch.terminal !== undefined) {
        const merged = { ...this.settings.appearance.terminal };
        mergeTerminalBehavior(merged, patch.terminal, (field) => { throw new Error(field === null ? "Invalid terminal settings: not a set of fields" : `Invalid terminal setting: ${field}`); });
        nextAppearance.terminal = merged;
      }
      this.settings.appearance = nextAppearance;
    }
    if (partial.documents && typeof partial.documents === "object" && !Array.isArray(partial.documents)) {
      const nextDocuments = { ...this.settings.documents };
      acceptField(nextDocuments, "openMode", partial.documents.openMode, isDocumentOpenMode, "documents", PATCHED_FIELD);
      acceptField(nextDocuments, "editorCommand", partial.documents.editorCommand, isEditorCommandSetting, "documents", PATCHED_FIELD);
      this.settings.documents = nextDocuments;
    }
    if (partial.workBoard && typeof partial.workBoard === "object" && !Array.isArray(partial.workBoard)) {
      const nextWorkBoard = { ...this.settings.workBoard };
      acceptField(nextWorkBoard, "toolApprovalSurface", partial.workBoard.toolApprovalSurface, isWorkBoardToolApprovalSurface, "workBoard", PATCHED_FIELD);
      this.settings.workBoard = nextWorkBoard;
    }
    if (partial.webView) {
      // Field-level validation (mirrors `system`/`shortcuts`): an out-of-enum `preferredFlow` is dropped and the existing preference kept, instead of persisting a
      // value that only the *next* load would reject. The accepted value set is owned by `isWebViewPreferredFlow` so the load path and this path can never drift apart.
      const nextWebView: WebViewSettings = { ...this.settings.webView };
      const rawFlow = partial.webView.preferredFlow;
      acceptField(nextWebView, "preferredFlow", rawFlow, isWebViewPreferredFlow, "webView", PATCHED_FIELD);
      acceptField(nextWebView, "addressSearchEngine", partial.webView.addressSearchEngine, isAddressSearchEngine, "webView", PATCHED_FIELD);
      this.settings.webView = nextWebView;
    }
    if (partial.system) {
      // Field-level validation (mirrors `appearance` pattern): invalid `closeBehavior` is silently dropped so an existing valid preference is
      // not clobbered by a malformed renderer / IPC payload. The disk-load path's `normalizeSystem` still backfills missing fields with defaults.
      const next: SystemSettings = { ...this.settings.system };
      acceptField(next, "closeBehavior", partial.system.closeBehavior, isCloseBehavior, "system", PATCHED_FIELD);
      const rawLocalApi = partial.system.localApiServer;
      acceptField(next, "localApiServer", rawLocalApi, isBooleanValue, "system", PATCHED_FIELD);
      const rawHardwareAcceleration = partial.system.hardwareAcceleration;
      acceptField(next, "hardwareAcceleration", rawHardwareAcceleration, isBooleanValue, "system", PATCHED_FIELD);
      // Corporate CA group; same validate-at-the-boundary shape. The common name is the only one that is not a boolean, and it is the only value here that reaches a child
      // process (`security` on macOS, PowerShell on Windows), so a value that is not a name is dropped at this boundary rather than carried to the process that searches for it.
      const rawCorpCaEnabled = partial.system.corpCaEnabled;
      acceptField(next, "corpCaEnabled", rawCorpCaEnabled, isBooleanValue, "system", PATCHED_FIELD);
      const rawCorpCaDebugLog = partial.system.corpCaDebugLog;
      acceptField(next, "corpCaDebugLog", rawCorpCaDebugLog, isBooleanValue, "system", PATCHED_FIELD);
      const rawCorpCaCommonName = partial.system.corpCaCommonName;
      if (rawCorpCaCommonName !== undefined) {
        const normalized = normalizeCorpCaCommonName(rawCorpCaCommonName);
        if (normalized !== null) {
          next.corpCaCommonName = normalized;
        } else if (rawCorpCaCommonName === "") {
          // Clearing the field is a real choice: it means "use the default".
          next.corpCaCommonName = DEFAULT_CORP_CA_COMMON_NAME;
        } else {
          log.warn("system.corpCaCommonName patch ignored (not a usable certificate name)");
        }
      }
      for (const key of Object.values(ACCESSIBILITY_SIGNAL_SETTING_KEYS)) {
        acceptField(next, key, partial.system[key], isAccessibilitySignalMode, "system", PATCHED_FIELD);
      }
      // Launch-at-startup + launch-minimized booleans (same validate-at- boundary pattern as localApiServer: invalid → keep prior value).
      const rawLaunchAtStartup = partial.system.launchAtStartup;
      acceptField(next, "launchAtStartup", rawLaunchAtStartup, isBooleanValue, "system", PATCHED_FIELD);
      acceptField(next, "idleMemoryNoticeSeen", partial.system.idleMemoryNoticeSeen, isBooleanValue, "system", PATCHED_FIELD);
      const rawLaunchMinimized = partial.system.launchMinimized;
      acceptField(next, "launchMinimized", rawLaunchMinimized, isBooleanValue, "system", PATCHED_FIELD);
      acceptNormalizedField(
        next,
        "shutdownCleanupTimeoutMs",
        partial.system.shutdownCleanupTimeoutMs,
        normalizeShutdownCleanupTimeoutMs,
        "system",
        PATCHED_FIELD,
      );
      acceptNormalizedField(
        next, "sidePanelWidth", partial.system.sidePanelWidth,
        normalizeSidePanelWidth, "system", PATCHED_FIELD,
      );
      acceptNormalizedField(
        next, "sidebarWidth", partial.system.sidebarWidth,
        normalizeSidebarWidth, "system", PATCHED_FIELD,
      );
      acceptNormalizedField(
        next, "sidePanelFileTreeWidth", partial.system.sidePanelFileTreeWidth,
        normalizeFileTreeWidth, "system", PATCHED_FIELD,
      );
      // Per-tab vertical split percents; each normalized independently through the shared clamp so an
      // out-of-range or non-finite value is ignored while a valid sibling is preserved (mirrors the width path above).
      for (const key of SIDE_PANEL_SPLIT_KEYS) {
        acceptNormalizedField(
          next, key, partial.system[key],
          normalizeSidePanelSplitPercent, "system", PATCHED_FIELD,
        );
      }
      acceptField(next, "sidebarState", partial.system.sidebarState, isSidebarState, "system", PATCHED_FIELD);
      acceptField(next, "activeView", partial.system.activeView, isActiveViewKey, "system", PATCHED_FIELD);
      acceptNormalizedField(next, "projectSelection", partial.system.projectSelection, normalizeProjectSelection, "system", PATCHED_FIELD);
      acceptNormalizedField(next, "recentProjectRoots", partial.system.recentProjectRoots, normalizeRecentProjectRoots, "system", PATCHED_FIELD);
      acceptNormalizedField(next, "lastViewByProject", partial.system.lastViewByProject, normalizeLastViewByProject, "system", PATCHED_FIELD);
      acceptNormalizedField(next, "homeSeenAtByProject", partial.system.homeSeenAtByProject, normalizeHomeSeenAtByProject, "system", PATCHED_FIELD);
      acceptNormalizedField(next, "homeSeenAtAll", partial.system.homeSeenAtAll, normalizeHomeSeenAt, "system", PATCHED_FIELD);
      acceptNormalizedField(next, "expandedProjectRoots", partial.system.expandedProjectRoots, normalizeExpandedProjectRoots, "system", PATCHED_FIELD);
      // The reason only is logged on refusal (`normalizeMainLayout`): the value holds page addresses that may carry tokens. A refused patch keeps the saved layout.
      const patchedLayout = normalizeMainLayout(partial.system.mainLayout);
      if (patchedLayout) next.mainLayout = patchedLayout;
      const rawSettingsTab = partial.system.settingsTab;
      if (rawSettingsTab !== undefined) {
        // `normalizeSettingsTab` folds retired ids onto their replacements and anything unrecognized onto the default, so there is no "ignored" arm.
        next.settingsTab = normalizeSettingsTab(rawSettingsTab);
      }
      const rawArchivedProjectRoots = partial.system.archivedProjectRoots;
      if (Array.isArray(rawArchivedProjectRoots)) {
        next.archivedProjectRoots = normalizeProjectRootList(rawArchivedProjectRoots);
      } else if (rawArchivedProjectRoots !== undefined) {
        log.warn(
          `system.archivedProjectRoots patch ignored (received ${JSON.stringify(rawArchivedProjectRoots)}), keeping %s`,
          this.settings.system.archivedProjectRoots,
        );
      }
      if (partial.system.projectLabels !== undefined) {
        next.projectLabels = normalizeProjectLabels(partial.system.projectLabels);
      }
      const rawPinnedProjectRoots = partial.system.pinnedProjectRoots;
      if (Array.isArray(rawPinnedProjectRoots)) {
        next.pinnedProjectRoots = normalizeProjectRootList(rawPinnedProjectRoots);
      } else if (rawPinnedProjectRoots !== undefined) {
        log.warn(
          `system.pinnedProjectRoots patch ignored (received ${JSON.stringify(rawPinnedProjectRoots)}), keeping %s`,
          this.settings.system.pinnedProjectRoots,
        );
      }
      this.settings.system = next;
    }
    if (partial.shortcuts) {
      // Field-level validation: an invalid accelerator is dropped (previous value preserved) rather than clobbering the
      // existing binding; mirrors the `system`/`appearance` per-field patch discipline. `enabled` is a plain boolean gate.
      const nextShortcuts: ShortcutSettings = { ...this.settings.shortcuts };
      const rawToggle = partial.shortcuts.toggleWindow;
      if (rawToggle === null) {
        nextShortcuts.toggleWindow = null;
      } else if (rawToggle !== undefined) {
        const accel = normalizeAccelerator(rawToggle);
        if (accel !== null && globalShortcutBindingRefusal(accel, shortcutPlatformOf(process.platform)) === null) {
          nextShortcuts.toggleWindow = accel;
        } else {
          log.warn(
            `shortcuts.toggleWindow patch ignored (received ${JSON.stringify(rawToggle)}), keeping %s`,
            this.settings.shortcuts.toggleWindow,
          );
        }
      }
      const rawEnabled = partial.shortcuts.enabled;
      acceptField(nextShortcuts, "enabled", rawEnabled, isBooleanValue, "shortcuts", PATCHED_FIELD);
      if (nextShortcutBindings !== undefined) nextShortcuts.bindings = nextShortcutBindings;
      this.settings.shortcuts = nextShortcuts;
    }
    if (partial.pluginConfigs) {
      const sanitized: Record<string, PluginConfigRecord> = {};
      for (const [pluginId, config] of Object.entries(partial.pluginConfigs)) {
        const safePluginId = sanitizePluginConfigPluginId(pluginId);
        sanitized[safePluginId] = sanitizePluginConfig(config);
      }
      this.settings.pluginConfigs = { ...this.settings.pluginConfigs, ...sanitized };
    }
    let refused = false;
    let staged: StagedSettingsWrite | undefined;
    if (partial.features) {
      const features = normalizeFeatureFlags(partial.features);
      if (admission?.field[0] === "features") {
        staged = stageSettingsWrite(admission, features, () => { refused = true; });
        for (const name of admission.field.slice(1)) Reflect.deleteProperty(features, name);
      }
      this.settings.features = {
        ...this.settings.features,
        ...features,
      };
    }
    if (contentPatch) {
      await this.commit(staged, (snapshot) => {
        validateMarketplaceContent?.();
        const marketplace = normalizeMarketplace({
          ...snapshot.marketplace,
          ...contentPatch,
          contentSelections: { ...snapshot.marketplace.contentSelections, ...contentPatch.contentSelections },
        });
        this.preservePendingMarketplaceContent(marketplace, snapshot.marketplace, contentPatch.contentSelections);
        applyMarketplacePresets(snapshot, marketplace);
        return validateMarketplaceContent !== undefined;
      }, validateMarketplaceContent);
    } else {
      await this.commitPresetKeyInvalidation(previousSettings, providerPresetSecretInvalidationIds, staged);
    }
    for (const key of ["llm", "permissions", "appearance", "shortcuts", "telemetry"] as const) {
      if (!partial[key]) continue;
      // Interactive settings writers already publish their own guarded updates.
      if (key === "llm" && !notifyLlmListeners) continue;
      for (const listener of this.changeListeners.get(key) ?? []) {
        try { listener(); } catch (error) { log.warn({ error }, "settings change listener failed"); }
      }
    }
    if (refused) throw new SettingsWriteRefusedError();
    return this.getAll();
  }

  async installMarketplaceProviderPreset(
    preset: MarketplaceInstalledProviderPreset,
    contentSelections?: MarketplaceSettings["contentSelections"],
    validateMarketplaceContent?: () => void,
    credentialRevision?: string | null,
  ): Promise<AppSettings> {
    const normalized = normalizeMarketplaceProviderPreset(preset);
    if (!normalized) {
      throw new Error("Invalid marketplace provider preset.");
    }
    return this.replaceMarketplaceProviderPresets((current) => [
      ...current.filter((item) => item.providerId !== normalized.providerId),
      normalized,
    ], contentSelections, validateMarketplaceContent, credentialRevision);
  }

  async uninstallMarketplaceProviderPreset(
    providerId: string,
    contentSelections?: MarketplaceSettings["contentSelections"],
    validateMarketplaceContent?: () => void,
  ): Promise<AppSettings> {
    if (!isMarketplaceProviderPresetId(providerId)) {
      throw new Error("Invalid marketplace provider preset id.");
    }
    return this.replaceMarketplaceProviderPresets(
      (current) => current.filter((item) => item.providerId !== providerId), contentSelections, validateMarketplaceContent,
    );
  }

  private async replaceMarketplaceProviderPresets(
    replace: (current: readonly MarketplaceInstalledProviderPreset[]) => MarketplaceInstalledProviderPreset[],
    contentSelections?: MarketplaceSettings["contentSelections"],
    validateMarketplaceContent?: () => void,
    credentialRevision?: string | null,
  ): Promise<AppSettings> {
    return withInstalledStateMutation(async () => {
      if (contentSelections) this.assertMarketplaceContentRecovered(contentSelections, validateMarketplaceContent);
      else if (this.contentRepair.size > 0) this.assertMarketplaceContentRecovered();
      else this.assertSavedSettingsReadable();
      const prepare = (previous: MarketplaceSettings) => {
        const marketplace = normalizeMarketplace({
          ...previous,
          installedProviderPresets: replace(previous.installedProviderPresets),
          ...(contentSelections ? { contentSelections: { ...previous.contentSelections, ...contentSelections } } : {}),
        });
        this.preservePendingMarketplaceContent(marketplace, previous, contentSelections);
        const invalidated = marketplaceProviderPresetSecretInvalidationIds(
          previous.installedProviderPresets, marketplace.installedProviderPresets,
        );
        return { marketplace, invalidated };
      };
      if (contentSelections) {
        await this.commit(undefined, (snapshot) => {
          validateMarketplaceContent?.();
          const { marketplace } = prepare(snapshot.marketplace);
          const providerId = Object.keys(contentSelections)[0]?.slice("provider:".length);
          if (providerId && credentialRevision !== undefined) {
            const references = { ...marketplace.contentProviderKeyRevisions };
            if (credentialRevision === null) delete references[providerId];
            else references[providerId] = credentialRevision;
            marketplace.contentProviderKeyRevisions = references;
          } else if (providerId && !marketplace.installedProviderPresets.some((preset) => preset.providerId === providerId)) {
            delete marketplace.contentProviderKeyRevisions?.[providerId];
          }
          applyMarketplacePresets(snapshot, marketplace);
          return validateMarketplaceContent !== undefined;
        }, validateMarketplaceContent);
      } else {
        const previousSettings = structuredClone(this.settings);
        const { marketplace, invalidated } = prepare(this.settings.marketplace);
        applyMarketplacePresets(this.settings, marketplace);
        this.providerConfigChanged();
        await this.commitPresetKeyInvalidation(previousSettings, invalidated);
      }
      return this.getAll();
    });
  }

  marketplaceProviderCredentialRevision(preset: MarketplaceInstalledProviderPreset, installId: string): string | null {
    if (this.contentRepair.has(`provider:${preset.providerId}`)) return installId;
    const previous = this.saved.marketplace.installedProviderPresets.find(({ providerId }) => providerId === preset.providerId);
    if (!previous || marketplaceProviderPresetSecretInvalidationIds([previous], [preset]).length > 0) return installId;
    return this.saved.marketplace.contentProviderKeyRevisions?.[preset.providerId] ?? null;
  }

  /** Save the change just made in memory, then delete the preset keys it invalidated (`providerIds`: presets that moved or went). Called
   * right after the change, so its part before the first await; the applied snapshot and the in-flight count; sees memory holding this change. */
  private async commitPresetKeyInvalidation(
    previousSettings: AppSettings,
    providerIds: readonly string[],
    staged?: StagedSettingsWrite,
  ): Promise<void> {
    if (providerIds.length === 0) {
      await this.commit(staged);
      return;
    }
    const appliedSettings = structuredClone(this.settings);
    const keys = providerIds.map(marketplaceProviderPresetSecretKey);
    for (const key of keys) this.invalidatingSecretKeys.set(key, (this.invalidatingSecretKeys.get(key) ?? 0) + 1);
    this.secretStatesChanged(keys);
    try {
      await this.commit(staged);
      await this.deleteMarketplaceProviderPresetSecretsAtomically(
        previousSettings,
        appliedSettings,
        providerIds,
      );
    } finally {
      for (const key of keys) {
        const left = (this.invalidatingSecretKeys.get(key) ?? 1) - 1;
        if (left > 0) {
          this.invalidatingSecretKeys.set(key, left);
        } else {
          this.invalidatingSecretKeys.delete(key);
          this.reenteredSecretKeys.delete(key);
          this.writtenReentries.delete(key);
        }
      }
      this.secretStatesChanged(keys);
    }
  }

  private async deleteMarketplaceProviderPresetSecretsAtomically(
    previousSettings: AppSettings,
    appliedSettings: AppSettings,
    providerIds: readonly string[],
  ): Promise<void> {
    try {
      await this.deleteMarketplaceProviderPresetSecrets(providerIds, appliedSettings);
    } catch (err) {
      // Atomic secret deletion leaves the old document intact on rejection; avoid reading encrypted secrets when encryption is unavailable.
      // Rollback only unchanged presets still bound to retained keys, preserving concurrent successful writes and withholding ambiguous keys.
      const presetIn = (settings: AppSettings, providerId: string) =>
        settings.marketplace.installedProviderPresets.find((preset) => preset.providerId === providerId);
      // A key entered again meanwhile belongs to the preset it was entered next to: it is never moved back, and stays usable while the preset is still that one.
      const restorable = providerIds.filter((providerId) =>
        !this.enteredForApplied(providerId, appliedSettings)
        && this.invalidatingSecretKeys.get(marketplaceProviderPresetSecretKey(providerId)) === 1
        && isDeepStrictEqual(presetIn(this.settings, providerId), presetIn(appliedSettings, providerId)));
      const withheldKeys: string[] = [];
      for (const providerId of providerIds) {
        if (restorable.includes(providerId)) continue;
        const key = marketplaceProviderPresetSecretKey(providerId);
        if (
          this.enteredForApplied(providerId, appliedSettings)
          && isDeepStrictEqual(this.reenteredSecretKeys.get(key), presetIn(this.settings, providerId))
        ) {
          continue;
        }
        this.withheldSecretKeys.add(key);
        withheldKeys.push(key);
      }
      this.secretStatesChanged(withheldKeys);
      // Until the old addresses are back on disk their keys are held back, so nothing that runs when a failed rollback puts memory back on the new addresses can pair them.
      const keys = restorable.map(marketplaceProviderPresetSecretKey);
      for (const key of keys) this.restoringSecretKeys.add(key);
      this.secretStatesChanged(keys);
      this.settings = restorable.length === providerIds.length && isDeepStrictEqual(this.settings, appliedSettings)
        ? previousSettings
        : withProviderPresetsFrom(this.settings, previousSettings, restorable);
      this.providerConfigChanged();
      await this.commit().then(
        () => {
          for (const key of keys) this.restoringSecretKeys.delete(key);
          this.secretStatesChanged(keys);
        },
        (rollbackErr: Error) => {
          log.warn(
            "settings rollback after provider preset secret deletion failure failed: %s",
            rollbackErr.message,
          );
          for (const key of keys) {
            this.restoringSecretKeys.delete(key);
            this.withheldSecretKeys.add(key);
          }
          this.secretStatesChanged(keys);
        },
      );
      throw err;
    }
  }

  /** Whether the key was entered again next to the preset this change applied. */
  private enteredForApplied(providerId: string, appliedSettings: AppSettings): boolean {
    const key = marketplaceProviderPresetSecretKey(providerId);
    return this.reenteredSecretKeys.has(key) && isDeepStrictEqual(
      this.reenteredSecretKeys.get(key),
      appliedSettings.marketplace.installedProviderPresets.find((preset) => preset.providerId === providerId),
    );
  }

  private async deleteMarketplaceProviderPresetSecrets(
    providerIds: readonly string[],
    appliedSettings: AppSettings,
  ): Promise<void> {
    // A key entered again next to the preset this change applied is that preset's; one entered next to another preset is not spared.
    const keys = providerIds
      .filter((providerId) => !this.enteredForApplied(providerId, appliedSettings))
      .map((id) => this.providerContentCredentialKey(marketplaceProviderPresetSecretKey(id)));
    if (keys.length === 0) return;
    const selected = () => providerIds.every((id) => {
      const presetIn = (settings: AppSettings) => settings.marketplace.installedProviderPresets.find(({ providerId }) => providerId === id);
      return isDeepStrictEqual(presetIn(this.saved), presetIn(appliedSettings))
        && isDeepStrictEqual(presetIn(this.settings), presetIn(appliedSettings))
        && !this.contentRepair.has(`provider:${id}`);
    });
    const proof = await proveRemoval({
      kind: "record", key: this.secretStore.path,
      read: () => this.secretStore.identity(),
      erase: async () => { await this.secretStore.deleteMany(keys); },
    }, selected);
    if (!proof) throw new Error("Provider credential retirement evidence changed");
    await removeContent(proof);
    this.secretStatesChanged(keys);
  }

  async replaceLlm(llm: LLMSettings): Promise<AppSettings> {
    const replacement = structuredClone(llm);
    this.settings.llm = reconcileLlmModelRetirement({
      ...replacement,
      activeChatRuntime: normalizeActiveChatRuntime(replacement.activeChatRuntime),
    }, this.settings.marketplace.installedProviderPresets);
    this.providerConfigChanged();
    await this.commit();
    return this.getAll();
  }

  getPluginConfig(pluginId: string): PluginConfigRecord {
    const safePluginId = sanitizePluginConfigStorageId(pluginId);
    return structuredClone(this.settings.pluginConfigs[safePluginId] ?? {});
  }

  async setPluginConfig(pluginId: string, config: unknown): Promise<PluginConfigRecord> {
    const safePluginId = sanitizePluginConfigStorageId(pluginId);
    const sanitizedConfig = sanitizePluginConfig(config);
    this.settings.pluginConfigs = {
      ...this.settings.pluginConfigs,
      [safePluginId]: sanitizedConfig,
    };
    await this.commit();
    return structuredClone(sanitizedConfig);
  }

  async deletePluginConfig(pluginId: string): Promise<void> {
    // Defaults hold no options of any extension: "nothing to delete" would leave the saved ones for good.
    this.assertRead();
    const safePluginId = sanitizePluginConfigPluginId(pluginId);
    if (!(safePluginId in this.settings.pluginConfigs)) return;
    const next = { ...this.settings.pluginConfigs };
    delete next[safePluginId];
    this.settings.pluginConfigs = next;
    await this.commit();
  }

  /** Encrypt and store a secret value such as an API key. */
  async setSecret(key: string, value: string, options?: { requireEncrypted?: boolean }): Promise<void> {
    // Entered for the preset shown now, while an invalidation may be moving it: recorded at once,
    // so a rollback or deletion running while the key is written already leaves it with that preset.
    const invalidating = this.invalidatingSecretKeys.has(key);
    if (invalidating) {
      const enteredFor = this.settings.marketplace.installedProviderPresets.find(
        (preset) => marketplaceProviderPresetSecretKey(preset.providerId) === key,
      );
      this.reenteredSecretKeys.set(key, structuredClone(enteredFor));
      this.writtenReentries.delete(key);
      this.secretStateChanged(key);
    }
    try {
      await this.secretStore.set(this.providerContentCredentialKey(key), value, options);
    } catch (err) {
      if (invalidating) {
        // The invalidation may have kept its preset, or skipped the old key, for this entry: whatever
        // the store holds now is not known to be that preset's, so it is withheld until entered again.
        this.reenteredSecretKeys.delete(key);
        this.withheldSecretKeys.add(key);
        this.secretStateChanged(key);
      }
      throw err;
    }
    this.withheldSecretKeys.delete(key);
    if (this.reenteredSecretKeys.has(key)) this.writtenReentries.add(key);
    // Bookkeeping can change readability after the store's file-swap notification.
    this.secretStateChanged(key);
  }

  /** Decrypt and return a stored secret value. `forConversationRoute`: the read is for a conversation on a model of its own. */
  async getSecret(key: string, options?: { forConversationRoute?: boolean }): Promise<string | null> {
    const fenced = () => this.isRetiredLlmCredential(key, options?.forConversationRoute);
    if (fenced() || !this.secretReadable(key)) return null;
    try {
      const credentialKey = this.providerContentCredentialKey(key);
      const value = await this.secretStore.get(credentialKey);
      // Readability may change while decryption is pending; re-check so a withheld key is never handed out.
      return fenced() || !this.secretReadable(key) || credentialKey !== this.providerContentCredentialKey(key) ? null : value;
    } catch (err) {
      log.warn("secret read failed: %s", (err as Error).message);
      throw err;
    }
  }

  /** `getSecret` for each key, from one read of the committed secret document. */
  async getSecrets(keys: readonly string[]): Promise<Map<string, string | null>> {
    const credentialKeys = new Map<string, string>();
    for (const key of keys) {
      if (!this.isRetiredLlmCredential(key) && this.secretReadable(key)) credentialKeys.set(key, this.providerContentCredentialKey(key));
    }
    let values = new Map<string, string | null>();
    if (credentialKeys.size > 0) {
      try {
        values = await this.secretStore.getMany([...new Set(credentialKeys.values())]);
      } catch (err) {
        log.warn("secret read failed: %s", (err as Error).message);
        throw err;
      }
    }
    return new Map(keys.map((key) => {
      const credentialKey = credentialKeys.get(key);
      // As in getSecret: readability may change while decryption is pending.
      const readable = credentialKey !== undefined && !this.isRetiredLlmCredential(key) && this.secretReadable(key)
        && credentialKey === this.providerContentCredentialKey(key);
      return [key, readable ? values.get(credentialKey) ?? null : null];
    }));
  }

  /** Security-sensitive consumers that must reject legacy `plain:` secret entries. */
  async getEncryptedSecret(key: string): Promise<string | null> {
    if (this.isRetiredLlmCredential(key) || !this.secretReadable(key)) return null;
    const credentialKey = this.providerContentCredentialKey(key);
    const value = await this.secretStore.getEncrypted(credentialKey);
    return this.isRetiredLlmCredential(key) || !this.secretReadable(key) || credentialKey !== this.providerContentCredentialKey(key) ? null : value;
  }

  /** Settings may offer a saved credential for an explicit provider choice without retrieving it. */
  async hasStoredSecret(key: string): Promise<boolean> {
    const credentialKey = this.providerContentCredentialKey(key);
    return this.secretReadable(key) && await this.secretStore.has(credentialKey) && this.secretReadable(key) && credentialKey === this.providerContentCredentialKey(key);
  }

  /** The disconnected model picker may ask about many vendors. Check candidates in order and revalidate each live binding. */
  async hasAnyStoredSecret(keys: readonly string[]): Promise<boolean> {
    const requested = keys.filter(key => this.secretReadable(key))
      .map(key => ({ key, credential: this.providerContentCredentialKey(key) }));
    if (!requested.length) return false;
    const stored = new Set(this.secretStore.storedCandidates(requested.map(item => item.credential)));
    for (const { key, credential } of requested) {
      if (stored.has(credential) && credential === this.providerContentCredentialKey(key) && await this.hasStoredSecret(key)) return true;
    }
    return false;
  }

  async deleteSecret(key: string): Promise<void> {
    await this.secretStore.delete(this.providerContentCredentialKey(key));
    this.withheldSecretKeys.delete(key);
    this.secretStateChanged(key);
  }

  private isRetiredLlmCredential(key: string, forConversationRoute = false): boolean {
    const { retiredProvider } = this.settings.llm;
    // An unlisted model stops only what runs on it; a conversation on its own route has its own retirement check.
    if (forConversationRoute && isRetiredLlmModelMarker(retiredProvider)) return false;
    // Cover every host consumer before a credential is retrieved. An accepted provider choice releases this fence.
    return Boolean(retiredProvider)
      && (key.startsWith("llm.apiKey.") || key.startsWith("llm.marketplaceProvider."));
  }

  private providerContentCredentialKey(key: string, marketplace = this.saved.marketplace): string {
    if (!this.managedMarketplace) return key;
    const id = marketplaceProviderPresetIdFromSecretKey(key);
    const revision = id ? marketplace.contentProviderKeyRevisions?.[id] : undefined;
    return typeof revision === "string" ? `${key}.${revision}` : key;
  }

  /** Whether a stored key may be handed out. A preset key being invalidated may be the old address's; only a
   * value entered again, written, and next to the preset it was entered for is read until the invalidation settles. */
  private secretReadable(key: string): boolean {
    const providerId = marketplaceProviderPresetIdFromSecretKey(key);
    if (this.managedMarketplace && key.startsWith("llm.marketplaceProvider.") && !providerId) return false;
    if (providerId) {
      const visible = this.visibleMarketplace(this.saved.marketplace);
      if (this.managedMarketplace && !visible.installedProviderPresets.some((preset) => preset.providerId === providerId)) return false;
    }
    if (this.withheldSecretKeys.has(key) || this.restoringSecretKeys.has(key)) return false;
    if (!this.invalidatingSecretKeys.has(key)) return true;
    return this.writtenReentries.has(key) && isDeepStrictEqual(
      this.reenteredSecretKeys.get(key),
      this.settings.marketplace.installedProviderPresets.find(
        (preset) => marketplaceProviderPresetSecretKey(preset.providerId) === key,
      ),
    );
  }

  /** Delete the withheld keys (see `withheldSecretKeys`). A key entered again while this runs may go too, which fails closed: it is asked for again. */
  private async deleteWithheldSecrets(): Promise<void> {
    const keys = [...this.withheldSecretKeys];
    try {
      await this.secretStore.deleteMany(keys.map((key) => this.providerContentCredentialKey(key)));
      for (const key of keys) {
        this.withheldSecretKeys.delete(key);
      }
      this.secretStatesChanged(keys);
    } catch (err) {
      log.warn("withheld provider preset key deletion failed: %s", (err as Error).message);
    }
  }

  /** Whether a secret written now would actually be encrypted at rest. A surface that stores a user credential
   * must check this before offering to, rather than discovering it as a failure after the user has committed. */
  async isSecretStorageEncrypted(): Promise<boolean> {
    return this.secretStore.canStoreEncrypted();
  }

  async deletePluginSecrets(pluginId: string, keys: Iterable<string>): Promise<number> {
    const safePluginId = sanitizePluginConfigPluginId(pluginId);
    const storageKeys: string[] = [];
    for (const key of keys) {
      const safeKey = sanitizePluginConfigKey(key);
      storageKeys.push(`plugin.${safePluginId}.${safeKey}`);
    }
    const deleted = await this.secretStore.deleteMany(storageKeys);
    this.secretStatesChanged(storageKeys);
    return deleted;
  }

  // Historical note: hasApiKey() only checked the single `llm.apiKey` key, while the IPC handler uses vendor-specific `llm.apiKey.<vendor>`
  // secrets. Presence checks name the exact vendor key through `hasStoredSecret(...)` so they cannot return false for configured credentials.

  private loadSettings(
    appVersion: string | undefined,
    systemLocale: string | undefined,
    sealLegacyMarketplace: boolean,
    absentInventory: boolean | undefined,
  ): { settings: AppSettings; writeBack: boolean; mainLayout: LoadedMainLayout; marketplaceSelection: MarketplaceContentSelection["status"] } {
    const managed = this.managedMarketplace;
    const pending = this.pendingMarketplaceContent;
    const retained = absentInventory === true;
    const absentRecoveryNeeded = () => absentInventory !== undefined
      && (retained || this.contentRepair.size > 0 || this.recoveryRecord === undefined);
    let recoveryDirectory: BigIntStats | undefined;
    const missing = () => {
      // Another program is replacing the file; defaults are for a start that found none.
      if (this.startUnread) throw new Error("The settings file is missing while it is read again.");
      const defaults = structuredClone(DEFAULT_SETTINGS);
      defaults.appearance.language = normalizeLocale(systemLocale);
      defaults.appliedMigrations = [...KNOWN_MIGRATIONS];
      if (managed) {
        this.settingsSource = { bytes: undefined, directory: recoveryDirectory };
        const { states } = ContentLedger.settingsSnapshot(marketplaceLedgerPath(), { status: "missing" }, this);
        const { removed } = ledgerSettingsNames(marketplaceLedgerPath());
        for (const state of states) {
          if (state.state !== "withheld-ambiguous") continue;
          const key = `${state.target.kind}:${state.target.name}`;
          if (isSettingsContentKey(key) && !removed.has(key)) this.contentRepair.set(key, null);
        }
      }
      const recovery = managed && (absentRecoveryNeeded() || this.contentRepair.size > 0 || this.recoveryRecord === undefined);
      if (managed && sealLegacyMarketplace && !recovery && !pending) {
        settingsSelectionsResolve(marketplaceLedgerPath(), this.settingsPath, defaults.marketplace, {}, true);
      }
      if (recovery) this.settingsRecovery = {
        bytes: undefined, needsBackup: false, directory: recoveryDirectory, source: "missing",
        absentLedger: retained ? "retained" : undefined,
      };
      return { settings: defaults, writeBack: retained, mainLayout: { kind: "unknown", reason: "no-file" }, marketplaceSelection: recovery ? "unavailable" : "missing" } as const;
    };
    let raw: string | Buffer | undefined;
    const unreadable = (corruptDocument = false) => {
      this.settingsSource = undefined;
      if (managed && corruptDocument) {
        for (const key of ledgerSettingsNames(marketplaceLedgerPath()).listed) if (!this.contentRepair.has(key)) this.contentRepair.set(key, null);
      }
      this.settingsRecovery = corruptDocument && Buffer.isBuffer(raw)
        ? { bytes: raw, needsBackup: true, directory: recoveryDirectory, absentLedger: retained ? "retained" : undefined }
        : undefined;
      const defaults = structuredClone(DEFAULT_SETTINGS);
      defaults.appearance.language = normalizeLocale(systemLocale);
      defaults.appliedMigrations = [...KNOWN_MIGRATIONS];
      return { settings: defaults, writeBack: false, mainLayout: { kind: "unknown", reason: "unreadable" }, marketplaceSelection: "unavailable" } as const;
    };
    try {
      if (managed) recoveryDirectory = lstatSync(dirname(this.settingsPath), { bigint: true, throwIfNoEntry: false });
      const bytes = readSettingsFileSync(this.settingsPath);
      raw = managed ? bytes : bytes.toString("utf8");
      let rawParsed: unknown;
      try {
        rawParsed = JSON.parse(raw.toString()) as unknown;
      } catch {
        return unreadable(true);
      }
      const holdsSettings = isRecord(rawParsed);
      if (managed && !holdsSettings) return unreadable(true);
      const stored = holdsSettings
        ? rawParsed as Record<string, any>
        : {};
      if (Buffer.isBuffer(raw)) this.settingsSource = { bytes: raw, directory: recoveryDirectory };
      const appliedMigrations = Array.isArray(stored.appliedMigrations)
        ? stored.appliedMigrations.filter((m): m is string => typeof m === "string")
        : [];
      let migrationWriteBack = false;
      // Normalization drops the retired risk toggle; persist the cleanup without changing other features.
      if (stored.features !== null && typeof stored.features === "object"
        && Object.hasOwn(stored.features, "hostClassifiesRisk")) migrationWriteBack = true;
      // The retired percent is consumed by normalizeSystem, then the next save retains only the pixel width.
      if (stored.system !== null && typeof stored.system === "object"
        && Object.hasOwn(stored.system, "sidePanelSplitFilePercent")) migrationWriteBack = true;

      if (stored.system !== null && typeof stored.system === "object"
        && Object.hasOwn(stored.system, "sidebarActiveTab")) migrationWriteBack = true;

      // The system normalizer drops the removed field; persist that cleanup once so it also leaves the saved file.
      if (!appliedMigrations.includes(SYSTEM_APP_MODE_REMOVED_MIGRATION)) {
        appliedMigrations.push(SYSTEM_APP_MODE_REMOVED_MIGRATION);
        migrationWriteBack = true;
      }

      let parsed = stored;

      const withoutFossils = withoutFossilOutputTokenLimits(parsed);
      if (withoutFossils.changed) {
        parsed = withoutFossils.stored;
        migrationWriteBack = true;
      }

      const currentBaseUrls = withCurrentVendorBaseUrls(parsed);
      if (currentBaseUrls.changed) {
        parsed = currentBaseUrls.stored;
        migrationWriteBack = true;
      }

      const rawLlm = parsed.llm;
      const storedCustom = rawLlm?.vendors?.["openai-compatible"];
      if (storedCustom && !Object.hasOwn(storedCustom, "wire")) migrationWriteBack = true;
      let llm = mergeLlmPatch(
        DEFAULT_SETTINGS.llm,
        rawLlm !== null && typeof rawLlm === "object" && !Array.isArray(rawLlm)
          ? rawLlm as LLMSettingsPatch
          : {},
        undefined,
      );
      // Clear before retirement detection: the old built-in model alone must not keep an otherwise unconfigured route.
      if (!appliedMigrations.includes(BUILT_IN_DEFAULT_MODELS_CLEARED_MIGRATION)) {
        llm = withoutBuiltInDefaultModels(llm);
        appliedMigrations.push(BUILT_IN_DEFAULT_MODELS_CLEARED_MIGRATION);
        migrationWriteBack = true;
      }
      // Owner decision: routes already in the chain keep serving mid-conversation; routes added after this load start unmarked.
      if (!appliedMigrations.includes(FALLBACK_CHAIN_MID_CONVERSATION_MARKED_MIGRATION)) {
        llm = { ...llm, fallbackChain: llm.fallbackChain.map((entry) => ({ ...entry, midConversation: true as const })) };
        appliedMigrations.push(FALLBACK_CHAIN_MID_CONVERSATION_MARKED_MIGRATION);
        migrationWriteBack = true;
      }
      // A profile still naming a removed vendor (RETIRED_LLM_VENDOR_IDS): the merge above has already moved `provider` to the default, because
      // the id is no longer a vendor. Record the move so it is not silent, and keep a marker from an earlier load until the user picks a provider.
      const retiredProvider = retiredLlmProviderOf(rawLlm);
      if (retiredProvider) {
        llm = { ...llm, retiredProvider };
        if (isRetiredLLMVendor((rawLlm as { provider?: unknown }).provider)) migrationWriteBack = true;
      }
      const marketplaceParsed: Record<string, unknown> = { ...(parsed.marketplace ?? {}) };
      const pluginConfigs = sanitizeStoredPluginConfigs(parsed.pluginConfigs);
      // Unknown routine keys are preserved in storage but never read by current code.
      const normalizedRoutine: RoutineSettings = {
        ...(parsed.routine as Record<string, unknown> | undefined ?? {}),
      };

      const onDisk = parsed.appearance as Record<string, unknown> | null | undefined;
      // Persist normalized appearance so retired or invalid fields are repaired once.
      let needsAppearanceWriteBack = !!onDisk && typeof onDisk === "object" && onDisk.schemaVersion !== 3;

      const marketplace = normalizeMarketplace(marketplaceParsed);
      this.#committedMarketplaceSelectors = structuredClone(marketplace.contentSelections);
      let marketplaceSelection: MarketplaceContentSelection["status"] = "verified";
      const storedMarker: unknown = managed ? stored.marketplaceContentRecoveryRequired : undefined;
      // Older versions stored a bare marker for any save under a hold. Unless the settings were damaged, a complete inventory settles it, in
      // the file too: ignoring it would bring the hold back. Beside an incomplete one it can be all that holds, so it stays.
      const settledMarker = storedMarker === true && this.recoveryRecord !== undefined
        && !hasDamagedSettingsBackup(this.settingsPath) && contentInventoryAccounted(marketplaceLedgerPath());
      if (settledMarker) migrationWriteBack = true;
      const marker = settledMarker ? undefined : storedMarker;
      this.loadedMarker = marker !== undefined;
      const markerEntries = isRecord(marker) ? Object.entries(marker) : [];
      const validMarkerEntries = markerEntries.filter(([key, id]) =>
        isSettingsContentKey(key) && (id === null || typeof id === "string" && CONTENT_INSTALL_ID.test(id)));
      // Listed by the ledger, neither selected nor declared: the selection was lost, so the item is named instead of dropped.
      const declared = new Set([...Object.keys(marketplace.contentSelections ?? {}),
        ...[...marketplace.installedProviderIds, ...marketplace.installedProviderPresets.map((preset) => preset.providerId)].map((id) => `provider:${id}`),
        ...marketplace.installedMessagingConnections.map(({ connectionId }) => `messaging-connection:${connectionId}`)]);
      const unselected = managed && absentInventory === undefined && !pending
        ? ledgerSettingsNames(marketplaceLedgerPath()).listed.filter((key) => !declared.has(key)) : [];
      const repair = Array.isArray(marker) && marker.length > 0 && marker.every(isSettingsContentKey)
        ? Object.fromEntries(marker.map((key) => [key, null]))
        : markerEntries.length > 0 && validMarkerEntries.length === markerEntries.length
          ? marker as Record<string, string | null>
          : marker === true && unselected.length > 0 && contentInventoryAccounted(marketplaceLedgerPath())
            ? Object.fromEntries(unselected.map((key) => [key, null])) : undefined;
      const hasRecoveryMarker = marker !== undefined;
      const malformedReferences = managed && malformedSelectionField(marketplaceParsed, marketplace, "contentProviderKeyRevisions");
      const malformed = malformedReferences || managed && malformedSelectionField(marketplaceParsed, marketplace, "contentSelections");
      const path = managed ? marketplaceLedgerPath() : "";
      const markerKeys = new Map(Object.entries(repair ?? {}));
      const rejectedNames = repair ? [] : Array.isArray(marker) ? marker.filter(isSettingsContentKey) : validMarkerEntries.map(([key]) => key);
      if (malformedReferences) {
        for (const name of Object.keys(marketplace.contentProviderKeyRevisions ?? {})) {
          const key = `provider:${name}`;
          if (isSettingsContentKey(key)) rejectedNames.push(key);
        }
      }
      for (const key of rejectedNames) if (!markerKeys.has(key)) markerKeys.set(key, null);
      const absentRecovery = managed && absentInventory !== undefined
        && (absentRecoveryNeeded() || markerKeys.size > 0 || marker === true || malformed && hasMarketplaceSelectionData(marketplace, true)
          || Object.keys(marketplace.contentSelections ?? {}).length > 0);
      if (absentRecovery || rejectedNames.length > 0) {
        for (const [key, value] of this.contentRepair) if (!markerKeys.has(key)) markerKeys.set(key, value);
        this.captureRecovery(path, absentRecovery ? false : undefined, markerKeys, marketplace);
      }
      const derived = this.contentRepair;
      const hold = retained ? "retained" : absentRecovery && derived.size === 0 ? "unidentified" : undefined;
      const invalidMetadata = malformed && !(absentRecovery && derived.size > 0);
      const invalid = managed && !invalidMetadata && !hold && pending?.kind !== "unavailable"
        ? settingsSelectionsResolve(path, this.settingsPath, marketplace, marketplaceParsed,
          sealLegacyMarketplace && !hasRecoveryMarker && this.recoveryRecord !== undefined,
          absentRecovery ? [...derived.keys()] : repair && Object.keys(repair), this.recoveryRecord)
        : undefined;
      for (const key of unselected) invalid?.add(key);
      if (hold || invalidMetadata || invalid === null || hasRecoveryMarker && (!repair && !absentRecovery || !invalid)) {
        marketplaceSelection = "unavailable";
      }
      let loadedRepair = derived;
      let resolvedRecordKeys: string[] = [];
      if (Buffer.isBuffer(raw)) {
        if (!absentRecovery && invalid && marketplaceSelection === "verified") {
          if (this.recoveryRecord?.size) {
            if (this.settingsRecoverySourceMatches(raw)) {
              resolvedRecordKeys = [...this.recoveryRecord].filter((key) => !invalid.has(key));
            } else {
              for (const key of this.recoveryRecord) invalid.add(key);
            }
          }
          loadedRepair = new Map([...derived].filter(([key]) => invalid.has(key)));
        }
        const sanitized = !hasMarketplaceSelectionData(marketplace, !!absentRecovery && !hold);
        const replacement = (repair || marker === true) && sanitized
          && isDeepStrictEqual(marketplaceParsed, marketplace);
        if (hold) {
          this.settingsRecovery = { bytes: raw, needsBackup: !replacement, directory: recoveryDirectory, absentLedger: hold, source: "readable" };
        } else if (marketplaceSelection === "verified" && invalid?.size) {
          loadedRepair = new Map([...invalid].map((key) => {
            const selected = marketplace.contentSelections?.[key];
            return [key, absentRecovery || derived.has(key) ? repair?.[key] ?? derived.get(key) ?? null
              : selected === undefined ? repair?.[key] ?? null : selected];
          }));
          const original = structuredClone(marketplace);
          omitMarketplaceContent(marketplace, loadedRepair);
          const needsBackup = absentRecovery ? !replacement
            : !repair || [...invalid].some((key) => !Object.hasOwn(repair, key)) || !isDeepStrictEqual(marketplace, original);
          this.settingsRecovery = { bytes: raw, needsBackup, directory: recoveryDirectory, source: "readable" };
        } else if (marker === true && sanitized && !malformed && invalid !== null) {
          this.settingsRecovery = { bytes: raw, needsBackup: false, directory: recoveryDirectory, source: "readable" };
        }
      }
      if (hold || loadedRepair.size) log.warn({ packages: [...loadedRepair.keys()] }, "Marketplace content withheld");
      const selection: MarketplaceContentSelection = marketplaceSelection === "unavailable" ? { status: "unavailable" } : {
        status: "verified", selections: this.#committedMarketplaceSelectors ?? {}, repair: loadedRepair,
      };
      if (managed && selection.status === "verified") {
        this.pendingMarketplaceContent = ContentLedger.settingsSnapshot(path, selection, this).settingsJournal;
      }
      const visibleMarketplace = this.visibleMarketplace(marketplace, selection);
      const providerPresets = visibleMarketplace.installedProviderPresets;
      const normalizedLlm = mergeLlmPatch(
        llm,
        {},
        providerPresets,
      );
      llm = normalizedLlm;
      if (rawLlm?.compactionModel && llm.compactionModelSelection !== undefined) {
        migrationWriteBack = true;
      }

      const appearance = normalizeAppearance(parsed.appearance, (field) => log.warn(`Invalid appearance setting: ${field}`), systemLocale);
      if (typeof onDisk?.language === "string" && onDisk.language !== appearance.language) {
        log.warn("replaced an unsupported saved locale with %s", appearance.language);
      }
      needsAppearanceWriteBack ||= !!onDisk && JSON.stringify(onDisk) !== JSON.stringify(appearance);

      let normalizedFeatures = normalizeFeatureFlags(parsed.features);

      // The sandbox split: `osToolSandbox` used to confine shells AND workers. Written back, so the worker side
      // of an existing opt-in is the user's own value from here on and a later shell default flip cannot reach it.
      const split = withPluginWorkerConfinementSplit(normalizedFeatures);
      if (split.changed) {
        normalizedFeatures = split.features;
        migrationWriteBack = true;
      }

      let alerts = normalizeAlertSettings(parsed.alerts, appVersion);
      if (!appliedMigrations.includes(DUE_SOON_ON_BY_DEFAULT_MIGRATION)) {
        alerts = withDueSoonOnByDefault(alerts);
        appliedMigrations.push(DUE_SOON_ON_BY_DEFAULT_MIGRATION);
        migrationWriteBack = true;
      }
      let idleMemoryChosen = false;
      if (!appliedMigrations.includes(IDLE_MEMORY_ON_BY_DEFAULT_MIGRATION)) {
        const idle = withIdleMemoryOnByDefault(normalizedFeatures);
        normalizedFeatures = idle.features;
        idleMemoryChosen = idle.chosen;
        appliedMigrations.push(IDLE_MEMORY_ON_BY_DEFAULT_MIGRATION);
        migrationWriteBack = true;
      }

      const migrationsBeforeMarketDefaults = appliedMigrations.length;
      llm = withoutMarketplaceDefaultModels(
        llm,
        providerPresets,
        appliedMigrations,
        rawLlm?.vendors?.["openai-compatible"]?.presetModels,
      );
      llm = reconcileLlmModelRetirement(llm, providerPresets);
      if (rawLlm?.dismissedModelDeprecations !== undefined
        && !isDeepStrictEqual(rawLlm.dismissedModelDeprecations, llm.dismissedModelDeprecations)) migrationWriteBack = true;
      if (appliedMigrations.length !== migrationsBeforeMarketDefaults) migrationWriteBack = true;

      if ((parsed.webSearch?.provider as unknown) === "google") {
        parsed = { ...parsed, webSearch: { provider: "duckduckgo" } };
        migrationWriteBack = true;
      }
      const savedPermissions = parsed.permissions as { unansweredCardCloseMinutes?: unknown; ownerAwayAutoSkipMinutes?: unknown } | undefined;
      // The older setting leaves the file with the first write after it was read.
      if (savedPermissions && Object.hasOwn(savedPermissions, "ownerAwayAutoSkipMinutes")) migrationWriteBack = true;
      const result: AppSettings = {
        memoryEmbedding: isWindows()
          ? normalizeWindowsMemoryEmbeddingConfig(parsed.memoryEmbedding)
          : normalizeMemoryEmbeddingConfig(parsed.memoryEmbedding),
        llm,
        chat: normalizeChat(parsed.chat),
        a2aRemote: normalizeA2ARemote(parsed.a2aRemote),
        webSearch: normalizeWebSearch(parsed.webSearch),
        marketplace: hold ? visibleMarketplace : marketplace,
        routine: normalizedRoutine,
        permissions: {
          // A choice the person has made stays. A file without one takes what its older setting carries over, which is
          // "never close" when that is absent too (owner decisions 2027-01-02). The older setting is written no more.
          unansweredCardCloseMinutes: isUnansweredCardCloseMinutes(savedPermissions?.unansweredCardCloseMinutes) ? savedPermissions.unansweredCardCloseMinutes
            : savedPermissions && Object.hasOwn(savedPermissions, "unansweredCardCloseMinutes") ? DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES
            : unansweredCardCloseCarriedOver(savedPermissions?.ownerAwayAutoSkipMinutes),
        },
        privacy: normalizePrivacy(parsed.privacy),
        updates: { ...DEFAULT_SETTINGS.updates, ...parsed.updates },
        telemetry: normalizeTelemetry(parsed.telemetry),
        upstreamProxy: normalizeUpstreamProxy(parsed.upstreamProxy),
        decisionModels: normalizeDecisionModels(parsed.decisionModels),
        orchestrator: normalizeOrchestratorSettings(parsed.orchestrator),
        safetyFilter: normalizeSafetyFilterSettings(parsed.safetyFilter),
        diagnostics: normalizeDiagnostics(parsed.diagnostics),
        appearance,
        webView: normalizeWebView(parsed.webView),
        documents: normalizeDocuments(parsed.documents),
        workBoard: normalizeWorkBoard(parsed.workBoard),
        system: { ...normalizeSystem(parsed.system), ...(idleMemoryChosen ? { idleMemoryNoticeSeen: true } : {}) },
        shortcuts: normalizeShortcuts(parsed.shortcuts, DEFAULT_SETTINGS.shortcuts, shortcutPlatformOf(process.platform), (dropped) => {
          log.warn(`shortcuts.bindings: dropped ${dropped.length} stored rebind(s) this build refuses: ${JSON.stringify(dropped)}`);
        }),
        plugins: {},
        pluginConfigs: { ...DEFAULT_SETTINGS.pluginConfigs, ...pluginConfigs },
        alerts,
        retiredPluginConfigs: normalizeRetiredPluginConfigs(parsed.retiredPluginConfigs),
        features: { ...DEFAULT_SETTINGS.features, ...normalizedFeatures },
        appliedMigrations,
      };
      if (Object.hasOwn(parsed, "skillMemoryGeneration")) {
        const generation: unknown = parsed.skillMemoryGeneration;
        this.savedSkillMemoryGeneration = typeof generation === "string" && UUID_PATTERN.test(generation)
          ? generation : randomUUID();
      }
      const loaded = {
        settings: result,
        // Any save of a document under recovery stores the recovery marker, and a stored marker outlives the reason for it. A migration alone
        // must not do that, nor save in the middle of a repair: it applies in memory until a start without recovery or the person's own save.
        writeBack: (this.settingsRecovery ? hasRecoveryMarker : marketplaceSelection === "verified")
          && (needsAppearanceWriteBack || migrationWriteBack),
        mainLayout: mainLayoutAsStored(holdsSettings, parsed.system, result.system.mainLayout),
        marketplaceSelection,
      };
      // Keep the captured identities until every loader step has succeeded and the source still matches.
      resolvedRecordKeys = resolvedRecordKeys.filter((key) => !hasSettingsRepairIntent(path, key));
      if (resolvedRecordKeys.length && Buffer.isBuffer(raw)) {
        if (!this.settingsRecoverySourceMatches(raw)) return unreadable();
        this.recoveryRecord = updateRecoveryIdentities(path, { clear: resolvedRecordKeys }) ?? updateRecoveryIdentities(path);
      }
      this.contentRepair = loadedRepair;
      return loaded;
    } catch (error) {
      if (error instanceof LlmProviderSettingsError) throw error;
      if (raw === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return missing();
      this.readFailure = error;
      return unreadable();
    }
  }

  /** Save the change the caller just made in memory. A change applies to memory when the call is made, so a read and the write built from it stay atomic. Saves run one at a time, each writing memory as it is when the save starts; changes made while one waits on the file lock go
   * in the next. When a save fails, memory returns to what is on disk and every write not on disk fails with it; the failed save's and the ones made on top of it; so the process never runs on settings that are not on disk, and no write reports success for a change that is gone. */
  private commit(staged?: StagedSettingsWrite, marketplaceContent?: StageMarketplaceContent, validateMarketplaceContent?: () => void): Promise<void> {
    const done = new Promise<void>((resolve, reject) => {
      this.unsaved.push({ resolve, reject, staged, marketplaceContent, validateMarketplaceContent });
    });
    void this.drain();
    return done;
  }

  private async drain(): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    try {
      while (this.unsaved.length > 0) {
        const batch = this.unsaved.splice(0);
        const snapshot = structuredClone(this.settings);
        let recovery = this.settingsRecovery;
        let profile: Awaited<ReturnType<typeof holdWindowsDirectory>>;
        const wasUnavailable = this.isMarketplaceSelectionUnavailable();
        const notice = () => {
          const view = this.getSavedMarketplaceContentSelection();
          if (view.status !== "missing" && (view.repair || view.status === "unavailable" && view.retainedPayload)) {
            return { status: view.status, keys: [...view.repair?.keys() ?? []].sort() };
          }
        };
        let reportedNotice = this.managedMarketplace ? notice() : undefined;
        const notifyRecovery = () => {
          const current = notice();
          if (!isDeepStrictEqual(reportedNotice, current)) {
            reportedNotice = current;
            this.notifySavedChange("marketplaceContentRecoveryRequired");
          }
        };
        try {
          let repair = this.contentRepair;
          let hold = recovery?.absentLedger;
          if (this.managedMarketplace) {
            const path = marketplaceLedgerPath();
            const retained = absentLedgerInventory(path, this.getSavedMarketplaceContentSelection());
            const previousPresets = this.saved.marketplace.installedProviderPresets;
            if (retained !== undefined) {
              const { marketplace } = this.saved;
              const knownLoss = retained || repair.size > 0 || Object.keys(marketplace.contentSelections ?? {}).length > 0;
              this.captureRecovery(path, retained, repair, ...(knownLoss ? [marketplace] : []));
              if (!knownLoss && this.contentRepair.size) this.captureRecovery(path, false, this.contentRepair, marketplace);
              repair = this.contentRepair;
              if (retained || repair.size > 0 || this.recoveryRecord === undefined) {
                if (retained) hold = "retained";
                else if (repair.size === 0) hold = "unidentified";
                if (hold) this.marketplaceSelection = "unavailable";
                this.saved.marketplace = this.visibleMarketplace(this.saved.marketplace, hold ? { status: "unavailable" } : undefined);
                if (!recovery && this.settingsSource) {
                  recovery = recoveryFromSource(this.settingsSource);
                }
                if (recovery) {
                  recovery.absentLedger = hold;
                  this.settingsRecovery = recovery;
                } else {
                  throw new Error("Marketplace content recovery required for settings save");
                }
              }
            } else {
              this.recoveryRecord = updateRecoveryIdentities(path);
              const pending = this.pendingMarketplaceContent;
              const additional = [...this.recoveryRecord ?? []].filter((key) => !repair.has(key)
                && !(pending && pending.kind !== "unavailable" && key === `${pending.kind}:${pending.name}`));
              if (additional.length > 0) {
                const { marketplace } = this.saved;
                const trustedSource = this.settingsSource && this.settingsRecoverySourceMatches(this.settingsSource.bytes);
                const invalid = !trustedSource || this.isMarketplaceSelectionUnavailable() ? null : settingsSelectionsResolve(
                  path, this.settingsPath, marketplace, JSON.parse(JSON.stringify(marketplace)), false, [], additional,
                );
                const unresolved = additional.filter((key) => !invalid || invalid.has(key));
                if (unresolved.length > 0) {
                  repair = new Map(repair);
                  for (const key of unresolved) repair.set(key, null);
                  this.contentRepair = repair;
                  if (!recovery && this.settingsSource) {
                    recovery = recoveryFromSource(this.settingsSource);
                    this.settingsRecovery = recovery;
                  }
                }
              }
            }
            if (hold) {
              snapshot.marketplace = this.visibleMarketplace(snapshot.marketplace, { status: "unavailable" });
            }
            if (repair.size) {
              omitMarketplaceContent(this.saved.marketplace, repair);
              omitMarketplaceContent(this.settings.marketplace, repair);
              omitMarketplaceContent(snapshot.marketplace, repair);
            }
            if (!wasUnavailable && this.isMarketplaceSelectionUnavailable()
              || !isDeepStrictEqual(previousPresets, this.saved.marketplace.installedProviderPresets)) this.providerConfigChanged();
            notifyRecovery();
          }
          const contentWrites = batch.flatMap(({ marketplaceContent }) => marketplaceContent ? [marketplaceContent] : []);
          if ((hold || recovery?.absentLedger) && contentWrites.length) throw new Error("Marketplace content recovery required for selection");
          if (recovery && isWindows()) {
            const path = dirname(this.settingsPath);
            if (recovery.directory?.isDirectory()) profile = await holdWindowsDirectory(path);
            const directory = lstatSync(path, { bigint: true, throwIfNoEntry: false });
            if (!profile?.isHeld() || admitWindowsReparse(profile.facts) !== true || !directory?.isDirectory()
              || directory.dev !== recovery.directory?.dev || directory.ino !== recovery.directory?.ino) {
              throw new Error("Recovery directory could not be verified");
            }
          }
          if (recovery?.needsBackup && recovery.bytes) {
            if (!this.settingsRecoverySourceMatches(recovery.bytes)) this.refuseRecoverySource();
            // A readable file is held for marketplace content recovery, not because it is damaged.
            const backup = `${this.settingsPath}.${recovery.source === "readable" ? "recovery" : "corrupt"}-${randomUUID()}.bak`;
            await writeAuthorityFileAtomicAtPath(backup, recovery.bytes, {
              validate: () => {
                if (isWindows() && !profile?.isHeld()) throw new Error("Recovery directory could not be verified");
              },
              publish() {},
            });
            recovery.needsBackup = false;
            this.settingsRecovery ??= recovery;
            if (recovery.source !== "readable") this.damagedCopy = backup;
            log.warn({ backup }, "Backed up settings for recovery");
          }
          // A retry must prove that a previously admitted switch is still authorized.
          const admitted = this.applyAdmittedWrites(batch, snapshot);
          let validatedContent = contentWrites.length > 0;
          for (const stage of contentWrites) validatedContent = stage(snapshot) && validatedContent;
          const content = contentWrites.length > 0 ? structuredClone({
            marketplace: snapshot.marketplace, llm: snapshot.llm, appliedMigrations: snapshot.appliedMigrations,
          }) : undefined;
          const featuresChanged = !isDeepStrictEqual(this.saved.features, snapshot.features);
          const publish = () => {
            for (const write of admitted) write.apply(this.settings);
            if (content) {
              Object.assign(this.settings, content);
              if (this.contentRepair.size) omitMarketplaceContent(this.settings.marketplace, this.contentRepair);
            }
            this.saved = snapshot;
            if (hold) this.settings.marketplace = this.visibleMarketplace(this.settings.marketplace, { status: "unavailable" });
            if (content) queueMicrotask(() => this.providerConfigChanged());
          };
          if (recovery && isWindows() && !profile?.isHeld()) throw new Error("Recovery directory could not be verified");
          await this.saveSettings(snapshot, recovery, repair, hold, content || hold ? publish : undefined, validatedContent, () => {
            if (recovery && isWindows() && !profile?.isHeld()) throw new Error("Recovery directory could not be verified");
            for (const write of batch) write.validateMarketplaceContent?.();
            for (const { admission } of admitted) {
              if (admission.canCommit() !== true) throw new SettingsWriteRefusedError();
            }
          });
          if (!content && !hold) publish();
          if (profile) await profile.release();
          if (featuresChanged) this.notifySavedChange("features");
          if (this.withheldSecretKeys.size > 0) void this.deleteWithheldSecrets();
          for (const write of batch) write.resolve();
        } catch (err) {
          if (profile) await profile.release();
          this.settings = structuredClone(this.saved);
          this.providerConfigChanged();
          for (const write of [...batch, ...this.unsaved.splice(0)]) write.reject(err);
        } finally {
          if (this.managedMarketplace) notifyRecovery();
        }
      }
    } finally {
      this.saving = false;
    }
  }

  private notifySavedChange(key: keyof AppSettings | "marketplaceContentRecoveryRequired"): void {
    for (const listener of this.changeListeners.get(key) ?? []) {
      try {
        void Promise.resolve(listener()).catch(error => log.warn({ error }, "settings change listener failed"));
      } catch (error) { log.warn({ error }, "settings change listener failed"); }
    }
  }

  private applyAdmittedWrites(batch: readonly { staged?: StagedSettingsWrite }[], snapshot: AppSettings): StagedSettingsWrite[] {
    const fields = new Map<string, { latest?: StagedSettingsWrite; earlier: StagedSettingsWrite[] }>();
    for (const write of batch) {
      const { staged } = write;
      if (staged === undefined) continue;
      const key = staged.admission.field.join(".");
      const entry = fields.get(key) ?? { latest: undefined, earlier: [] };
      try {
        commitUnderAdmission(() => { if (staged.admission.canCommit() !== true) throw new SettingsWriteRefusedError(); }, () => {
          entry.latest = staged;
          entry.earlier.push(staged);
        });
      } catch {
        entry.latest = undefined;
        staged.refuse();
      }
      fields.set(key, entry);
    }
    const admitted: StagedSettingsWrite[] = [];
    for (const { latest, earlier } of fields.values()) {
      if (latest) { latest.apply(snapshot); admitted.push(latest); }
      else for (const write of earlier) write.refuse();
    }
    return admitted;
  }

  private settingsRecoverySourceMatches(bytes: Buffer | undefined): boolean {
    try {
      const entry = lstatSync(this.settingsPath, { throwIfNoEntry: false });
      if (bytes === undefined) return entry === undefined;
      if (!entry?.isFile() || entry.nlink !== 1) return false;
      const input = readAveHomeInputSync(this.settingsPath, { requireRegularFile: true });
      return input.status === "trusted" && input.bytes.equals(bytes);
    } catch {
      return false;
    }
  }

  /** The file of a refused home cannot be proved unchanged either: then the refusal is the answer, with what to do about it. */
  private refuseRecoverySource(): never {
    bindAveHomeAuthority(this.settingsPath)();
    if (isAveHomeConfigurationRefused(aveHome())) throw new AveHomeConfigurationRefusedWriteError(this.settingsPath);
    throw new Error("Settings changed during recovery");
  }

  private async saveSettings(
    settings: AppSettings, recovery: SettingsRecovery | undefined, identities: ReadonlyMap<string, string | null>,
    hold: SettingsRecovery["absentLedger"], publish?: () => void, validatedContent = false, validatePublication?: () => void,
  ): Promise<void> {
    const repair = new Map(identities);
    if (!recovery || (repair.size === 0 && hasMarketplaceSelectionData(settings.marketplace))) this.assertSavedSettingsReadable();
    const wasOff = this.saved.features?.automaticSkillMemory === false;
    const isOff = settings.features?.automaticSkillMemory === false;
    // Fence old evidence at the settings commit, even if journal cleanup fails or the host exits.
    const skillMemoryGeneration = isOff && !wasOff
      ? randomUUID()
      : this.savedSkillMemoryGeneration ?? (wasOff || isOff ? randomUUID() : undefined);
    const previous = this.saved.marketplace.contentSelections;
    const selectionChanges = publish && !hold
      ? Object.entries(settings.marketplace.contentSelections ?? {}).filter(([key, id]) => id !== previous?.[key])
      : [];
    for (const [key, id] of selectionChanges) if (id !== null) repair.delete(key);
    if (repair.size > 0) omitMarketplaceContent(settings.marketplace, repair);
    const held = repair.size > 0 || !!hold || !!recovery && !recovery.absentLedger && this.isMarketplaceSelectionUnavailable();
    const marker = repair.size ? Object.fromEntries(repair) : held && (this.loadedMarker || hasDamagedSettingsBackup(this.settingsPath)) ? true : undefined;
    const body = JSON.stringify({ ...settings, skillMemoryGeneration, marketplaceContentRecoveryRequired: marker }, null, 2);
    const repaired = selectionChanges.filter(([key, id]) => id !== null && this.recoveryRecord?.has(key)).map(([key]) => key);
    const pending = this.pendingMarketplaceContent;
    const pendingKey = pending && pending.kind !== "unavailable" ? `${pending.kind}:${pending.name}` : undefined;
    const resolvesPending = pendingKey !== undefined && repaired.includes(pendingKey);
    const verify = (keys: string[]) => {
      const invalid = settingsSelectionsResolve(marketplaceLedgerPath(), this.settingsPath, settings.marketplace,
        JSON.parse(body).marketplace, false, [], keys);
      return invalid !== null && keys.every((key) => !invalid.has(key));
    };
    if (selectionChanges.length > 0 && (!validatedContent || !verify(selectionChanges.map(([key]) => key)))) {
      throw new Error("Marketplace content repair selection could not be verified");
    }
    const bytes = Buffer.from(body);
    const committed = () => {
      if (recovery) {
        // Promote a held selection only if the ledger is still absent at publication.
        const recoveredHold = hold && absentLedgerInventory(marketplaceLedgerPath(), this.getSavedMarketplaceContentSelection()) === false
          && this.recoveryRecord !== undefined ? repair.size ? undefined : "unidentified" : hold;
        if (hold) this.marketplaceSelection = recoveredHold ? "unavailable" : "verified";
        if (!recoveredHold && recovery.source && this.recoveryRecord !== undefined) this.marketplaceSelection = "verified";
        recovery.absentLedger = recoveredHold;
        recovery.bytes = bytes;
        recovery.source = "readable";
      }
      this.settingsRecovery = held ? recovery : undefined;
      this.contentRepair = repair;
      this.#committedMarketplaceSelectors = structuredClone(settings.marketplace.contentSelections);
      this.savedSkillMemoryGeneration = skillMemoryGeneration;
      if (this.managedMarketplace) this.settingsSource = { bytes, directory: recovery?.directory ?? this.settingsSource?.directory };
      if (resolvesPending) this.pendingMarketplaceContent = undefined;
      publish?.();
      if (resolvesPending) queueMicrotask(() => this.notifySavedChange("marketplaceContentRecoveryRequired"));
    };
    if (recovery || selectionChanges.length > 0) {
      const source = recovery ?? this.settingsSource;
      const sourceBytes = source?.bytes;
      try {
        let receiptCurrent: (() => boolean) | undefined;
        const replaced = await replaceContentDocumentIf(this.settingsPath, body,
          () => {
            if (source === undefined || !this.settingsRecoverySourceMatches(sourceBytes) || receiptCurrent?.() === false) return false;
            validatePublication?.();
            return true;
          }, undefined,
          selectionChanges.length === 0 ? undefined : async (identity, stagePath, beforeDiscard) => {
            receiptCurrent = await recordLegacySettingsSupersession(marketplaceLedgerPath(), this.settingsPath,
              Object.fromEntries(selectionChanges), identity, stagePath, beforeDiscard);
          }, committed);
        if (!replaced) this.refuseRecoverySource();
      } catch (error) {
        if (!isCommittedAtomicWriteError(error)) throw error;
        if (!this.settingsRecoverySourceMatches(bytes) || !verify(selectionChanges.map(([key]) => key))) {
          this.marketplaceSelection = "unavailable";
          throw error;
        }
        log.warn({ err: error }, "Settings committed. Durability check failed");
        return;
      }
    } else {
      await replaceAveHomeAuthorityFileIfAsync(this.settingsPath, body, () => {
        validatePublication?.();
        return true;
      }, undefined, undefined, committed);
    }
    const cleared = repaired.filter((key) => !hasSettingsRepairIntent(marketplaceLedgerPath(), key));
    if (cleared.length) {
      const record = await clearRepairedIdentities(marketplaceLedgerPath(), cleared);
      if (record) this.recoveryRecord = record;
    }
  }

}

function applyMarketplacePresets(settings: AppSettings, marketplace: MarketplaceSettings): void {
  settings.marketplace = marketplace;
  const normalizedLlm = mergeLlmPatch(settings.llm, {}, marketplace.installedProviderPresets);
  settings.llm = reconcileLlmModelRetirement(
    withoutMarketplaceDefaultModels(normalizedLlm, marketplace.installedProviderPresets, settings.appliedMigrations ??= []),
    marketplace.installedProviderPresets,
  );
}

/** Merge a partial LLM patch onto a base settings block. Per-vendor entries inside `partial.vendors` are deep-merged with the corresponding existing block, materializing only the providers touched by the user or selected as active. The long-tail provider
 * defaults live in `LLM_VENDOR_DEFAULTS` and are read through `getLlmVendorSettings()` instead of being persisted for every fresh install. Unknown vendor ids in `partial.vendors` are ignored; the active provider must be one of LLM_VENDORS, validated below. */
