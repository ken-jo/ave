import { DEFAULT_ORCHESTRATOR_SETTINGS } from "../shared/orchestrator.js";
import { DEFAULT_SAFETY_FILTER_SETTINGS } from "../shared/safety-filter.js";
import {
  DEFAULT_CORP_CA_COMMON_NAME,
} from "../shared/corp-ca-common-name.js";
import { SUBAGENT_MAX_ROUNDS_DEFAULT } from "../shared/subagent-policy.js";
import { DEFAULT_ADDRESS_SEARCH_ENGINE } from "../shared/browser-address.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import {
  SIDE_PANEL_DEFAULT_WIDTH,
  SIDE_PANEL_SPLIT_DEFAULT_PERCENT,
  SIDEBAR_DEFAULT_WIDTH,
  FILE_TREE_DEFAULT_WIDTH,
} from "../shared/side-panel.js";
import {
  DEFAULT_LLM_VENDOR,
  freshVendorBlocks,
} from "../shared/llm-vendor-defaults.js";
import { DEFAULT_APPEARANCE } from "../shared/appearance-settings.js";
import { DEFAULT_ACCESSIBILITY_SIGNAL_MODES } from "../shared/accessibility-signals.js";
import { DEFAULT_LOCALE } from "../i18n/index.js";
import { DEFAULT_OWNER_AWAY_AUTO_SKIP_MINUTES } from "../shared/owner-away-permission.js";
import { DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES } from "../shared/unanswered-card-close.js";
import { DEFAULT_PROCESSING_DISPLAY_LEVEL } from "../shared/processing-display-level.js";
import { normalizeSettingsTab } from "../shared/settings-tabs.js";
import { LOG_RETENTION_DAYS } from "../shared/log-retention.js";
import { DEFAULT_UPSTREAM_PROXY } from "../shared/upstream-proxy.js";
import { DEFAULT_SUBSCRIPTION_REASONING_SPEED } from "../shared/subscription-runtime.js";
import type { AppSettings } from "./settings-store.js";

export const DEFAULT_SETTINGS: AppSettings = {
  llm: {
    compactionModelSelection: null,
    memoryManagerModelSelection: null,
    compactionModel: "",
    compactionModelRoute: "",
    activeChatRuntime: { kind: "api" },
    provider: DEFAULT_LLM_VENDOR,
    vendors: freshVendorBlocks(),
    streamSmoothing: "none",
    fallbackChain: [],
    modelListCache: {},
    pricingOverrides: [],
    pinnedModels: [],
    modelCatalogRefresh: "auto",
    subscriptionReasoningSpeed: DEFAULT_SUBSCRIPTION_REASONING_SPEED,
  },
  chat: {
    systemPrompt:
      "You are Ave, an agent that works beside the user across the web, the terminal, and their files. You provide accurate, helpful answers grounded in the user's documents and context. Respond in the user's language.",
    autoCompact: true,
    busyEnterMode: "steer",
    processingDisplayLevel: DEFAULT_PROCESSING_DISPLAY_LEVEL,
    // Tool rounds a sub-agent may run before it hits `round-cap` and suspends. Run as configured; no ceiling narrows it. Exposed because the right budget depends on the
    // work: a deep multi-repo review needs far more rounds than a single-file lookup, and guessing wrong shows up as an agent that stops mid-investigation with partial output.
    subAgentMaxRounds: SUBAGENT_MAX_ROUNDS_DEFAULT,
    // Assistant rounds between host progress notifications inside one turn. Ten is short enough that a run which stopped converging is told so
    // while it still has budget to change approach, and long enough that a normal three-or-four-round turn never sees one. `0` turns them off.
    progressNudgeRounds: 10,
    // One-hour prompt-cache lifetime on Anthropic's own endpoint for interactive chats, so a pause between turns longer
    // than five minutes still reads the conversation from cache. A custom base URL, headless and exec runs, routines and
    // sub-agents keep five minutes, and the hour counts only when the provider reports a one-hour write.
    promptCacheExtendedTtl: true,
  },
  a2aRemote: {
    routeControlBaseUrl: "",
    receiverPublicOrigin: "",
    outboundCallerGenerationId: "",
    receiverCallerGenerationId: "",
    extensionSpecDigestSha256: "",
    targets: [],
    receiverMaxKeysPerGeneration: 100,
  },
  webSearch: {
    provider: "duckduckgo",
  },
  marketplace: {
    // No catalog URL or API key: packages come from git marketplaces (src/marketplace/), whose sources live in ~/.ave/marketplaces/.
    installedProviderIds: [],
    installedProviderPresets: [],
    installedLanguagePacks: [],
    installedMessagingConnections: [],
    // Both default ON, which is what the pre-setting env-only resolvers did when their variables were unset; i.e. on every packaged install.
    updateCheckEnabled: true,
    offlineCacheEnabled: true,
  },
  routine: {},
  permissions: { ownerAwayAutoSkipMinutes: DEFAULT_OWNER_AWAY_AUTO_SKIP_MINUTES, unansweredCardCloseMinutes: DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES },
  privacy: {
    piiRedactEnabled: false,
  },
  updates: {
    autoCheckEnabled: true,
  },
  telemetry: {
    level: "off",
    enabled: false,
    crashReportingEnabled: false,
  },
  upstreamProxy: { ...DEFAULT_UPSTREAM_PROXY },
  decisionModels: [],
  orchestrator: DEFAULT_ORCHESTRATOR_SETTINGS,
  safetyFilter: DEFAULT_SAFETY_FILTER_SETTINGS,
  diagnostics: {
    // Raw crash-dump binaries excluded by default; metadata-only in the bundle.
    includeCrashDumps: false,
    // From the fs-free retention SOT (src/shared/log-retention.ts), the same constant log-file-sink
    // re-exports as LOG_RETENTION_DAYS; one literal, no drift between the boot-time prune window and this default.
    logRetentionDays: LOG_RETENTION_DAYS,
  },
  appearance: { ...DEFAULT_APPEARANCE, language: DEFAULT_LOCALE },
  documents: { openMode: "direct", editorCommand: "" },
  workBoard: { toolApprovalSurface: "chat" },
  webView: {
    preferredFlow: "in-app",
    addressSearchEngine: DEFAULT_ADDRESS_SEARCH_ENGINE,
  },
  system: {
    signalTurnFinished: DEFAULT_ACCESSIBILITY_SIGNAL_MODES.turnFinished,
    signalApprovalNeeded: DEFAULT_ACCESSIBILITY_SIGNAL_MODES.approvalNeeded,
    signalTurnFailed: DEFAULT_ACCESSIBILITY_SIGNAL_MODES.turnFailed,
    closeBehavior: "hide-to-tray",
    // Opt-in loopback API server; OFF by default (also enabled by env AVE_LOCAL_API=1). #1409/#1436.
    localApiServer: false,
    // Staged by platform, matching the pre-setting behaviour exactly: the GPU process is what crashes on restricted Windows/Linux corp+VDI
    // drivers, and macOS has never shown that failure. The setting exists so a user whose machine is fine is not stuck with the safe default forever.
    hardwareAcceleration: process.platform !== "win32" && process.platform !== "linux",
    // The corporate CA pipeline stays on by default -- it was on before it had a setting, and on a machine with no such CA it costs one keychain query that finds nothing. The name
    // is a placeholder that an organization is expected to replace: on a machine whose CA is named anything else the lookup finds nothing, which costs one query and changes nothing.
    corpCaEnabled: true,
    corpCaCommonName: DEFAULT_CORP_CA_COMMON_NAME,
    corpCaDebugLog: false,
    // The quit-time cleanup window, from the timeout policy that already owns the number. Stated here so
    // the control has something concrete to render and to persist when the user picks the default back.
    shutdownCleanupTimeoutMs: TOOL_TIMEOUT_POLICY.shutdownCleanupMs,
    sidePanelWidth: SIDE_PANEL_DEFAULT_WIDTH,
    sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
    sidePanelFileTreeWidth: FILE_TREE_DEFAULT_WIDTH,
    sidePanelSplitPreviewPercent: SIDE_PANEL_SPLIT_DEFAULT_PERCENT,
    sidePanelSplitSubagentPercent: SIDE_PANEL_SPLIT_DEFAULT_PERCENT,
    // `home` is the only built-in that is inline-only and always present.
    activeView: "home",
    // Ask the normalizer what an absent tab means rather than restating it.
    settingsTab: normalizeSettingsTab(undefined),
    pinnedProjectRoots: [],
    archivedProjectRoots: [],
    projectLabels: {},
    // E4; auto-launch defaults OFF (opt-in). Only applied on packaged builds.
    launchAtStartup: false,
    launchMinimized: false,
  },
  // E4; global shortcuts default OFF with no accelerator chosen.
  shortcuts: {
    toggleWindow: null,
    enabled: false,
    bindings: {},
  },
  plugins: {},
  pluginConfigs: {},
  alerts: {
    // The master switch is on; every kind is opt-in on its own row, so this alone notifies nothing.
    osNotificationsEnabled: true,
    kinds: {},
  },
  retiredPluginConfigs: {},
  features: {
    // Idle memory upkeep sends saved memories to the configured models and changes what later prompts hold, so a notice says so
    // (`system.idleMemoryNoticeSeen`), the memory screen lists every change, and each can be undone.
    idlePreferenceRefresh: true,
    idleMemoryConsolidation: true,
    // Semantic memory recall runs the local embedding model in its confined child; optional, so off until the user turns it on.
    memoryRetrievalEmbeddings: false,
    automaticSkillMemory: true,
    suggestedRepliesEnabled: true,
    // Wake delivers background results through the normal parent turn and its fail-closed prompt gate; mailbox-only delivery waits for another user turn.
    subAgentAutonomousWake: true,
    // External A2A wire routes are independently opt-in and default OFF.
    a2aLoopbackServer: false,
    a2aRemoteRouting: false,
    a2aRemoteReceiver: false,

    // Permission policy host-classifies-risk migration gate. Ships ON; the host derives the effective category from host-owned signals (foreground plugin
    // read-relaxation included) instead of trusting the plugin-declared category. Shadow mode reconciliation completed before this flip; users can still opt out in Settings.
    // Request OS confinement by default on supported desktop platforms; container-backed shell isolation is available on win32.
    // Stored user values override this default. Settings activation degrades visibly when unavailable; explicit AVE_SANDBOX_ENABLED=1 activation stays fail-closed on macOS/Linux.
    osToolSandbox: process.platform === "darwin" || process.platform === "linux" || process.platform === "win32",
    includeEnclosingRepository: true,
    // Plugin-worker confinement: plugin workers, out-of-process plugin children, plugin script hooks and external MCP stdio servers run under the sandbox runtime exactly when this is on, whatever the shell sandbox above says. Its own setting (owner
    // 2026-10-16) so that the shell sandbox default can be on without confining workers whose manifests under-declare the domains they reach. OFF everywhere; `loadSettings` derives it from a stored `osToolSandbox: true` when a file predates the split.
    pluginWorkerConfinement: false,
    worktreeIncludeFiles: [],
    worktreeSymlinkFolders: [],
    // Shell egress asks: a sandboxed shell's connection to a host no grant covers asks the person (denied when
    // nobody can answer). Off denies such connections outright. On with the proxy-egress ask (design B, PR 4).
    shellEgressAsk: true,
    isolatedCommandLocalPorts: false,
  },
};
