import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { NoticeLiveRegion, NoticeToast } from "../components/StatusBar.js";
import { useInlineNotice } from "../hooks/use-status-bar.js";
import ReactMarkdown from "react-markdown";
import { Button } from "../../../components/ui/button.js";
import { HoldWhileClosing } from "../../../components/ui/dialog.js";
import { Input } from "../../../components/ui/input.js";
import { ScrollArea } from "../../../components/ui/scroll-area.js";
import { Separator } from "../../../components/ui/separator.js";
import { Switch } from "../../../components/ui/switch.js";
import { PLUGIN_CONFIG_SOURCE_CHANGED, sanitizePluginConfig, sanitizePluginConfigKey, type PluginConfigSourceToken } from "../../../shared/plugin-config.js";
import { getApi } from "../api-client.js";
import { formatIpcError } from "../format-ipc-error.js";
import { getHostMarketplaceApi } from "../host-marketplace-api.js";
import type {
  AveApi,
  PluginCardSummary,
  PluginConfigSchemaSummary,
  PluginContributionTrustRow,
} from "../types.js";
import { PluginAuthSection } from "../components/PluginAuthSection.js";
import { PluginDirectoryReadGrants } from "../components/PluginDirectoryReadGrants.js";
import { HomePrivacyFixCommand, homePrivacyReasonText } from "../components/permissions/HomePrivacyRepair.js";
import { usePluginAuthStatuses } from "../hooks/use-plugin-auth-status.js";
import { useSandboxCapability } from "../hooks/use-sandbox-capability.js";
import { PluginUninstallDialog } from "../dialogs/PluginUninstallDialog.js";
import { PluginBackgroundWorkSection } from "./PluginBackgroundWorkSection.js";
import {
  getPluginDoctorInstallKey,
  repairPluginFromMarketplace,
  resolvePluginProtocolUpdatePath,
  type PluginProtocolUpdatePath,
} from "./plugin-doctor-match.js";
import { requestDirectInstall, requestUpdateReview } from "./git-marketplace/update-review-request.js";
import { invalidOptionError, PluginConfigSchemaForm, pluginConfigFieldLabel } from "./PluginConfigSchemaForm.js";
import { SettingsControlActions, useSettingsControls, useSettingsEditor, type SettingsControlDescriptor } from "../context/SettingsEditorContext.js";
import { settingValuesEqual } from "../settings-modified.js";
import { PluginPerfTab } from "./PluginPerfTab.js";
import { useNotifySaved } from "../context/SavedToastContext.js";
import { MARKDOWN_REMARK_PLUGINS } from "../utils/markdown-plugins.js";
import { isPluginInstallKey } from "../utils/plugin-install-aliases.js";
import { SettingsPageHeader } from "../components/PageShell.js";
import { useTranslation } from "../../../i18n/react.js";
import { isReinstallFixableFailureKind } from "../../../shared/plugin-install-failure.js";
import type { PluginRegistryState } from "../../../contract/app-contract.js";
import { errorMessage } from "../../../shared/error-message.js";

import { useAlertKinds } from "../hooks/use-alert-kinds.js";
import { hostPlatform } from "../utils/host-platform.js";
import { hookEventLabel } from "../utils/hook-event-label.js";
import { HookProgramMissing } from "../components/permissions/HookProgramMissing.js";
import { revealHiddenCharacters } from "../../../shared/display-safe-text.js";

type KV = { key: string; value: string };
type BannerType = "error" | "success" | "warning";

function HomePrivacyDoctorEntry({ subscribeToSettings }: { subscribeToSettings?: AveApi["onSettingsUpdated"] }) {
  const { t } = useTranslation();
  const { capability } = useSandboxCapability(window.ave?.permission, subscribeToSettings);
  const error = capability?.platform === "win32" ? capability.homePrivacyError : undefined;
  if (!error) return null;

  return (
    <section aria-labelledby="home-privacy-doctor-title" data-testid="ave-home-permissions-unverified"
      className="rounded-md border border-warning-fill bg-warning-wash px-3 py-2 text-dense text-foreground [&>svg]:text-warning-fill">
      <h3 id="home-privacy-doctor-title" className="font-semibold">{t("pluginConfigTab.homePrivacyDoctorTitle")}</h3>
      <p className="break-all">{error.path}</p>
      <p>{homePrivacyReasonText(error)}</p>
      <p>{t("pluginConfigTab.homePrivacyDoctorRestart")}</p>
      <HomePrivacyFixCommand error={error} />
    </section>
  );
}
type PluginSettingsRead = {
  requestId: string;
  /** The extension and reload this answer is for. A re-read keeps it until the new answer arrives. */
  answeredFor?: string;
  loading: boolean;
  error?: string;
  sourceToken?: PluginConfigSourceToken;
  schema?: PluginConfigSchemaSummary | null;
  config?: Record<string, unknown>;
  secrets?: Record<string, boolean>;
};

/** The running settings write per extension. Kept outside the component: a page opened again during a write must wait for it. */
const runningConfigWrites = new Map<string, Promise<unknown>>();

function trackConfigWrite<T>(pluginId: string, write: Promise<T>): Promise<T> {
  runningConfigWrites.set(pluginId, write);
  const settled = () => { if (runningConfigWrites.get(pluginId) === write) runningConfigWrites.delete(pluginId); };
  write.then(settled, settled);
  return write;
}

async function readPluginSettings(pluginId: string) {
  const config = await window.ave.pluginConfig.get(pluginId);
  if (!config.ok) throw new Error("Extension settings unavailable");

  const hasSecrets = Object.values(config.schema?.properties ?? {})
    .some((property) => property.type === "string" && property.format === "secret");
  let keys: string[] = [];
  if (hasSecrets) {
    const secrets = await window.ave.pluginConfig.listSecretKeys(pluginId);
    if (!secrets.ok || secrets.sourceToken !== config.sourceToken) {
      throw new Error("Extension credentials unavailable for the settings source");
    }
    keys = secrets.keys;
  }
  return {
    sourceToken: config.sourceToken,
    schema: config.schema,
    config: config.config,
    secrets: Object.fromEntries(keys.map((key) => [key, true])),
  };
}

const PREPARATION_PHASE_I18N_KEY: Record<string, string> = {
  pending: "pluginConfigTab.prepPhasePending",
  "installing-python": "pluginConfigTab.prepPhaseInstallingPython",
  "installing-deps": "pluginConfigTab.prepPhaseInstallingDeps",
  verifying: "pluginConfigTab.prepPhaseVerifying",
  ready: "pluginConfigTab.prepPhaseReady",
  error: "pluginConfigTab.prepPhaseError",
};

/** Doctor text for the arm a plugin's factory came from (§9.8 A1, decision 51). */
const ARM_I18N_KEY: Record<NonNullable<PluginCardSummary["arm"]>, string> = {
  child: "pluginConfigTab.armChild",
};

/** Doctor text for each confinement a plugin can report — one per value. */
const CONFINEMENT_I18N_KEY: Record<NonNullable<PluginCardSummary["confinement"]>, string> = {
  "macos-sandbox": "pluginConfigTab.confinementMacosSandbox",
  "linux-bubblewrap": "pluginConfigTab.confinementLinuxBubblewrap",
  "windows-mxc": "pluginConfigTab.confinementWindowsMxc",
  "macos-seatbelt": "pluginConfigTab.confinementMacosSeatbelt",
  "linux-container": "pluginConfigTab.confinementLinuxContainer",
  unconfined: "pluginConfigTab.confinementUnconfined",
  "not-spawned": "pluginConfigTab.confinementNotSpawned",
};

/** Where a plugin runs and under which wrap: shown by the Doctor panel for a failed plugin and by the loaded-plugin row for
 * a running one. Renders nothing when the card carries no arm — a failure before routing. */
function PluginRuntimeArm({ plugin, surface }: { plugin: PluginCardSummary; surface: "row" | "doctor" }) {
  const { t } = useTranslation();
  if (!plugin.arm || !plugin.confinement) return null;
  const line = t("pluginConfigTab.runtimeArmLine", {
    arm: t(ARM_I18N_KEY[plugin.arm]),
    confinement: t(CONFINEMENT_I18N_KEY[plugin.confinement]),
  });
  if (surface === "row") {
    return (
      <div
        data-testid={`plugin-config:row-arm:${plugin.id}`}
        data-arm={plugin.arm}
        data-confinement={plugin.confinement}
        className="mt-0.5 line-clamp-1 text-tiny text-muted-foreground"
      >
        {line}
      </div>
    );
  }
  return (
    <p
      data-testid={`plugin-config:doctor-arm:${plugin.id}`}
      data-arm={plugin.arm}
      data-confinement={plugin.confinement}
      className="mt-1 break-words text-dense ave-mark-destructive"
    >
      <span className="font-medium">{t("pluginConfigTab.runtimeArmLabel")}</span>: {line}
    </p>
  );
}

/** The last refused update or restart of a RUNNING plugin (decision 52): one muted line on the loaded row. The plugin stays
 * loaded at its running version, so this is not a failure state and the Doctor panel does not open. */
function PluginLastAttemptRefusal({ plugin }: { plugin: PluginCardSummary }) {
  const { t } = useTranslation();
  const refusal = plugin.lastAttemptRefusal;
  if (plugin.loadStatus !== "loaded" || !refusal) return null;
  return (
    <div
      data-testid={`plugin-config:row-refusal:${plugin.id}`}
      data-attempt={refusal.attempt}
      className="mt-0.5 line-clamp-2 break-words text-tiny text-muted-foreground"
    >
      {refusal.attempt === "update"
        ? t("pluginConfigTab.lastUpdateRefused", { message: refusal.message })
        : t("pluginConfigTab.lastRestartRefused", { message: refusal.message })}
    </div>
  );
}

function isRuntimeCallablePlugin(plugin: PluginCardSummary): boolean {
  return plugin.runtimeLoaded ?? (plugin.loadStatus === "loaded");
}

/**
 * Disable retires the plugin's generation, so a disabled plugin has no runtime, and its switch is the only way to enable it
 * again, also while its process has not ended. Any other failed or preparing plugin has no switch.
 */
function hasEnabledSwitch(plugin: PluginCardSummary): boolean {
  return isRuntimeCallablePlugin(plugin) || plugin.loadStatus === "disabled" || plugin.enableKept !== undefined;
}

function findRefreshedDoctorPlugin(
  cards: readonly PluginCardSummary[],
  plugin: PluginCardSummary,
  additionalKeys: readonly string[] = [],
): PluginCardSummary | undefined {
  const lookupKeys = [plugin.id, ...(plugin.installAliases ?? []), ...additionalKeys];
  return cards.find((card) =>
    lookupKeys.some((key) => isPluginInstallKey(card.id, key, card.installAliases)),
  );
}

function isDoctorRepairLoaded(plugin: PluginCardSummary | undefined): boolean {
  return plugin?.loadStatus === "loaded" && isRuntimeCallablePlugin(plugin);
}

function clampProgressPct(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function PluginPreparationStatusPanel({ plugin }: { plugin: PluginCardSummary }) {
  const { t } = useTranslation();
  if (plugin.loadStatus !== "preparing") return null;
  const status = plugin.preparationStatus;
  const progressPct = clampProgressPct(status?.progressPct);
  const phaseLabel = status?.phase
    ? (PREPARATION_PHASE_I18N_KEY[status.phase] ? t(PREPARATION_PHASE_I18N_KEY[status.phase]) : status.phase)
    : t("pluginConfigTab.prepPhasePending");
  const message = status?.message ?? t("pluginConfigTab.preparingRuntime");
  return (
    <div className="space-y-2 rounded-sm bg-warning-wash px-3 py-2" aria-live="polite">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="text-tiny font-medium uppercase ave-mark-warning">{t("pluginConfigTab.preparationStatusLabel")}</div>
          <div className="text-micro font-medium text-foreground">{phaseLabel}</div>
          <div className="break-words text-dense text-muted-foreground">{message}</div>
        </div>
        {progressPct !== null && (
          <div className="shrink-0 font-mono text-dense ave-mark-warning tabular-nums">{progressPct}%</div>
        )}
      </div>
      <div data-depth="sink" data-depth-role="track" className="h-1.5 w-full overflow-hidden rounded-full bg-sink shadow-(--depth-sink)">
        {/* A determinate fill scales from the track's start (a transform, not a width); the unknown amount is the working
            pulse, the one loop a running task may show. */}
        <div
          data-testid="plugin-preparation-progress-fill"
          className={`ave-track-fill h-full rounded-full bg-warning-fill ${progressPct === null ? "w-1/3 ave-working-pulse" : "w-full"}`}
          style={progressPct === null ? undefined : ({ "--progress": `${progressPct / 100}` } as CSSProperties)}
        />
      </div>
      <div className="text-tiny text-muted-foreground">
        {t("pluginConfigTab.preparationAutoLoad")}
      </div>
    </div>
  );
}

function configToEntries(config: Record<string, unknown>): KV[] {
  return Object.entries(config).map(([key, value]) => ({
    key,
    value: typeof value === "string" ? value : JSON.stringify(value),
  }));
}

function entriesToConfig(entries: KV[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const { key, value } of entries) {
    const k = sanitizePluginConfigKey(key.trim());
    if (!k) continue;
    out[k] = value;
  }
  return sanitizePluginConfig(out);
}

/** The stored list with the person's unsaved edits on top. */
function keepEdits(stored: KV[], shown: KV[], edited: ReadonlySet<string>): KV[] {
  const held = new Map(shown.filter(({ key }) => edited.has(key)).map((entry) => [entry.key, entry]));
  const storedKeys = new Set(stored.map(({ key }) => key));
  return [
    ...stored.flatMap((entry) => edited.has(entry.key) ? held.get(entry.key) ?? [] : entry),
    ...[...held.values()].filter(({ key }) => !storedKeys.has(key)),
  ];
}

/** Defaults first, saved values win: what the extension actually receives. */
function withSchemaDefaults(schema: PluginConfigSchemaSummary | null | undefined, config: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...config };
  for (const [key, prop] of Object.entries(schema?.properties ?? {})) {
    if (merged[key] === undefined && prop.default !== undefined) merged[key] = prop.default;
  }
  return merged;
}

export function PluginConfigTab({ api, initialPluginId, onInitialPluginApplied, onNavigate }: {
  api?: AveApi;
  initialPluginId?: string | null;
  /** Called once the target is selected, so the owner can clear it and a repeat request selects it again. */
  onInitialPluginApplied?: () => void;
  onNavigate?: (tab: string) => void;
} = {}) {
  const alertsApi = api ?? (() => { try { return getApi(); } catch { return null; } })();
  const alerts = useAlertKinds(alertsApi);
  const { t, locale } = useTranslation();
  const settingsEditor = useSettingsEditor();
  const reloadEpoch = settingsEditor?.reloadEpoch;
  const [registryRevision, setRegistryRevision] = useState(0);
  // Pull the dialog-wide "저장되었습니다" notifier so every successful
  // plugin-config write — manual key/value editor save, schema-form save,
  // and per-secret writes — surfaces a uniform toast next to the user's
  // gaze without each tab having to roll its own banner.
  const notifySaved = useNotifySaved();
  const [plugins, setPlugins] = useState<PluginCardSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const pluginSettingsRequestId = JSON.stringify([selectedId, reloadEpoch, registryRevision]);
  useEffect(() => {
    if (!initialPluginId) return;
    setSelectedId(initialPluginId);
    onInitialPluginApplied?.();
  }, [initialPluginId, onInitialPluginApplied]);
  const unseen = new Map<string, number>();
  for (const row of alerts.rows) { if (!row.choice.seenByUser) unseen.set(row.pluginId, (unseen.get(row.pluginId) ?? 0) + 1); }
  const [uninstallTarget, setUninstallTarget] = useState<PluginCardSummary | null>(null);
  // Tools list is collapsed by default — plugins that declare many tools would otherwise dominate the detail panel. Reset to
  // collapsed on plugin switch.
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [contributionTrust, setContributionTrust] = useState<PluginContributionTrustRow[]>([]);
  const [contributionTrustError, setContributionTrustError] = useState<string | null>(null);
  const contributionTrustRefreshRef = useRef(0);
  const [trustUpdating, setTrustUpdating] = useState<string | null>(null);
  useEffect(() => {
    setToolsExpanded(false);
  }, [selectedId]);
  // Memoize the preload API once so auth listeners stay stable; absent bridges disable the hook for isolated tests.
  const apiForAuthHook = useMemo(() => {
    try { return getApi(); } catch { return null; }
  }, []);
  const { statuses: authStatuses, refresh: refreshAuthStatus } = usePluginAuthStatuses(
    apiForAuthHook,
    plugins,
  );
  const [entries, setEntries] = useState<KV[]>([]);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [loading, setLoading] = useState(true);
  const [registryState, setRegistryState] = useState<PluginRegistryState>("readable");
  const [saving, setSaving] = useState(false);
  const retryingStartRef = useRef(false);
  const [retryingStart, setRetryingStart] = useState(false);
  const [doctoringId, setDoctoringId] = useState<string | null>(null);
  const [protocolUpdatePath, setProtocolUpdatePath] = useState<PluginProtocolUpdatePath | null>(null);
  const { show: showNotice, notice: banner, dismiss: dismissBanner } = useInlineNotice();
  const showBanner = useCallback((type: BannerType, msg: string) => showNotice(type, msg), [showNotice]);

  const refreshContributionTrust = useCallback(async (pluginId: string | null): Promise<void> => {
    const refreshId = ++contributionTrustRefreshRef.current;
    if (!pluginId) {
      setContributionTrust([]);
      setContributionTrustError(null);
      return;
    }
    setContributionTrust([]);
    setContributionTrustError(null);
    try {
      const result = await getApi().listPluginContributionTrust(pluginId);
      if (refreshId !== contributionTrustRefreshRef.current) return;
      if (!result.ok) {
        setContributionTrustError(t("pluginConfigTab.contributionTrustError"));
        return;
      }
      setContributionTrust(result.rows);
    } catch {
      if (refreshId !== contributionTrustRefreshRef.current) return;
      setContributionTrustError(t("pluginConfigTab.contributionTrustError"));
    }
  }, []);

  const selectedActive = plugins.find((plugin) => plugin.id === selectedId)?.active;
  // A switched-off extension has no components to approve; switching it on reads them.
  useEffect(() => {
    void refreshContributionTrust(selectedActive === false ? null : selectedId);
  }, [refreshContributionTrust, selectedId, selectedActive]);

  const handleContributionTrust = useCallback(async (
    row: PluginContributionTrustRow,
    approved: boolean,
  ): Promise<void> => {
    const key = `${row.kind}:${row.localId}`;
    setTrustUpdating(key);
    try {
      // An approval binds to the generation and digest this row showed (design §18.7.5).
      const result = await getApi().setPluginContributionTrust({
        pluginId: row.pluginId,
        localId: row.localId,
        kind: row.kind,
        approved,
        ...(approved ? { generationId: row.generationId, approvalDigest: row.approvalDigest } : {}),
      });
      if (!result.ok) {
        if (result.error === "contribution-trust-review-stale") {
          // The package changed since this list was read: say so, and show what is installed now.
          showBanner("error", t("gitMarketplace.error.planExpired.packageChanged"));
          await refreshContributionTrust(row.pluginId);
          return;
        }
        showBanner("error", result.message ?? t("pluginConfigTab.contributionTrustError"));
        return;
      }
      await refreshContributionTrust(row.pluginId);
    } catch (error) {
      showBanner("error", errorMessage(error) || t("pluginConfigTab.contributionTrustError"));
    } finally {
      setTrustUpdating(null);
    }
  }, [refreshContributionTrust, showBanner]);

  // Refresh cards on install/uninstall results; only the latest read may replace visible state, while callers still receive
  // their own result.
  const cardsReadTokenRef = useRef(0);
  const refreshPlugins = useCallback(async (
    options?: { preferInstallKey?: string },
  ): Promise<PluginCardSummary[] | null> => {
    const token = ++cardsReadTokenRef.current;
    // An empty list says that nothing is installed only when the record behind it could be read.
    const registryRead = Promise.resolve().then(() => getApi().getPluginRegistryState())
      .then((result) => result.state, () => "readable" as const);
    try {
      const cards = await getApi().listPluginCards();
      const registry = await registryRead;
      if (token !== cardsReadTokenRef.current) return cards;
      setPlugins(cards);
      setRegistryState(registry);
      setSelectedId((current) => {
        const preferredInstallKey = options?.preferInstallKey;
        if (preferredInstallKey) {
          const preferred = cards.find((card) =>
            isPluginInstallKey(card.id, preferredInstallKey, card.installAliases),
          );
          if (preferred) return preferred.id;
        }
        if (current && cards.some((c) => c.id === current)) return current;
        const failed = cards.find((card) => card.loadStatus === "failed");
        if (failed) return failed.id;
        return cards.length > 0 ? cards[0].id : null;
      });
      return cards;
    } catch (e) {
      if (token === cardsReadTokenRef.current) {
        showBanner("error", errorMessage(e) || t("pluginConfigTab.errorLoadPlugins"));
      }
      return null;
    } finally {
      setLoading(false);
    }
  }, [showBanner, t]);

  // #1176 — toggle a plugin active/inactive. Inactive plugins stay loaded but their tools are hidden from the model.
  // Optimistically reflects the new loadStatus, then refreshes from the runtime (which is the source of truth).
  const [toggling, setToggling] = useState<{ pluginId: string; enabled: boolean } | null>(null);
  const handleToggleEnabled = useCallback(
    async (pluginId: string, nextEnabled: boolean) => {
      setToggling({ pluginId, enabled: nextEnabled });
      try {
        const res = await getApi().setPluginEnabled(pluginId, nextEnabled);
        if (!res.ok) {
          showBanner("error", formatIpcError(res.error, res.message ?? t("pluginConfigTab.errorToggleEnabled")));
          return { ok: false as const };
        }
        await refreshPlugins();
        return { ok: true as const };
      } catch (e) {
        showBanner("error", errorMessage(e) || t("pluginConfigTab.errorToggleEnabled"));
        return { ok: false as const };
      } finally {
        setToggling(null);
      }
    },
    [refreshPlugins, showBanner, t],
  );

  useEffect(() => {
    void refreshPlugins();
  }, [refreshPlugins]);

  // Sync with main-process lifecycle events. Both install (via `ave://`
  // deep link) and uninstall (via this tab or any other surface) emit
  // result events that the renderer subscribes to in App.tsx for plugin view
  // refresh — wire the same hooks here so the settings list stays in sync.
  useEffect(() => {
    // `getApi()` throws if `window.aveApi` isn't initialized — that path is
    // taken by jsdom unit tests that mock only `window.ave`. Skip the
    // subscriptions in that case so the existing tests pass without forcing
    // every consumer test to provide both namespaces.
    let api: ReturnType<typeof getApi>;
    try {
      api = getApi();
    } catch {
      return;
    }
    const unsubs: Array<() => void> = [];
    const refreshSettings = () => {
      void refreshPlugins().then(() => setRegistryRevision((revision) => revision + 1));
    };
    if (typeof api.onPluginInstallResult === "function") {
      unsubs.push(
        // A failed install can still change a card: a refused update of a running plugin is recorded on its loaded row
        // (`lastAttemptRefusal`, §9.8 A1), so both outcomes re-read the cards.
        api.onPluginInstallResult(({ success }) => {
          if (success) refreshSettings();
          else void refreshPlugins();
        }),
      );
    }
    if (typeof api.onPluginUninstallResult === "function") {
      unsubs.push(
        api.onPluginUninstallResult(({ success }) => {
          if (success) {
            refreshSettings();
          }
        }),
      );
    }
    // #1176 — refresh when a plugin's active/inactive state changes from any surface so the list badges + tools panel reflect
    // the toggle.
    if (typeof api.onPluginEnabledChanged === "function") {
      unsubs.push(api.onPluginEnabledChanged(refreshSettings));
    }
    if (typeof api.onPluginRuntimeUpdated === "function") {
      unsubs.push(api.onPluginRuntimeUpdated(refreshSettings));
    }
    return () => {
      for (const u of unsubs) u();
    };
  }, [refreshPlugins]);

  useEffect(() => {
    if (!plugins.some((plugin) => plugin.loadStatus === "preparing" || plugin.stopping)) return;
    const interval = window.setInterval(() => {
      void refreshPlugins();
    }, 750);
    return () => window.clearInterval(interval);
  }, [plugins, refreshPlugins]);

  const selectedPlugin = plugins.find((p) => p.id === selectedId);
  const [savedConfig, setSavedConfig] = useState<Record<string, unknown>>({});
  const [secretsPresent, setSecretsPresent] = useState<Record<string, boolean>>({});
  const [configRead, setConfigRead] = useState<PluginSettingsRead>({ requestId: "", loading: false });
  const selectedSchema = configRead.schema === undefined ? selectedPlugin?.configSchema : configRead.schema;
  const formKey = JSON.stringify([selectedId, configRead.sourceToken]);
  const formKeyRef = useRef(formKey);
  const settingsOwner = JSON.stringify([selectedId, reloadEpoch]);
  // Only a read with no answer yet locks the form: a locked field loses the keyboard. A save waits for a running re-read.
  const configAnswered = configRead.answeredFor === settingsOwner && !configRead.error;
  const selectedConfigLoading = !configAnswered && (configRead.requestId !== pluginSettingsRequestId || configRead.loading);
  const sourceToken = configAnswered ? configRead.sourceToken : undefined;
  const answeredForRef = useRef<string | undefined>(undefined);
  answeredForRef.current = configAnswered ? settingsOwner : undefined;
  const runningReadRef = useRef<{ pluginId: string; read: ReturnType<typeof readPluginSettings> } | null>(null);
  /** Keys of the raw list with unsaved edits. */
  const editedKeysRef = useRef<Set<string>>(new Set());

  useLayoutEffect(() => {
    if (formKeyRef.current === formKey) return;
    formKeyRef.current = formKey;
    editedKeysRef.current = new Set();
    setNewKey("");
    setNewValue("");
  }, [formKey]);

  // A write that began before this form was opened: its answer went to the earlier form, so wait for it and read again.
  const [earlierWrite, setEarlierWrite] = useState(false);
  useLayoutEffect(() => {
    const write = selectedId ? runningConfigWrites.get(selectedId) : undefined;
    setEarlierWrite(write !== undefined);
    if (!write) return;
    let current = true;
    const settled = () => {
      if (!current) return;
      setEarlierWrite(false);
      setRegistryRevision((revision) => revision + 1);
    };
    write.then(settled, settled);
    return () => { current = false; };
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) {
      setEntries([]);
      setSavedConfig({});
      setSecretsPresent({});
      setConfigRead({ requestId: pluginSettingsRequestId, loading: false });
      return;
    }
    let cancelled = false;
    setConfigRead((previous) => ({ ...previous, requestId: pluginSettingsRequestId, loading: true, error: undefined }));
    // The form stays usable during a re-read, and the next save builds on its answer: a write that is on its way belongs in it.
    const write = answeredForRef.current === settingsOwner ? runningConfigWrites.get(selectedId) : undefined;
    const read = write ? write.then(() => undefined, () => undefined).then(() => readPluginSettings(selectedId)) : readPluginSettings(selectedId);
    const running = { pluginId: selectedId, read };
    runningReadRef.current = running;
    const ended = () => { if (runningReadRef.current === running) runningReadRef.current = null; };
    read.then(ended, ended);
    void read.then((result) => {
      if (cancelled) return;
      const edited = JSON.stringify([selectedId, result.sourceToken]) === formKeyRef.current ? new Set(editedKeysRef.current) : new Set<string>();
      setEntries((shown) => keepEdits(configToEntries(result.config), shown, edited));
      setSavedConfig(result.config);
      setSecretsPresent(result.secrets);
      setConfigRead({ requestId: pluginSettingsRequestId, answeredFor: settingsOwner, loading: false, sourceToken: result.sourceToken, schema: result.schema });
    }).catch(() => {
      if (cancelled) return;
      setConfigRead({ requestId: pluginSettingsRequestId, loading: false, error: t("pluginConfigTab.errorLoadConfig") });
      showBanner("error", t("pluginConfigTab.errorLoadConfig"));
    });
    return () => { cancelled = true; };
  }, [selectedId, settingsOwner, showBanner, pluginSettingsRequestId, t]);

  const configWriteError = useCallback((error: string, secret = false) => {
    if (error === PLUGIN_CONFIG_SOURCE_CHANGED) {
      setRegistryRevision((revision) => revision + 1);
      return t("pluginConfigTab.errorSourceChanged");
    }
    return t(secret ? "pluginConfigTab.errorSaveSecret" : "pluginConfigTab.errorSave");
  }, [t]);

  /** Waits for a running re-read, whose answer a save must build on. Fails when the extension now comes from another source. */
  const settledRead = useCallback((pluginId: string, expectedSource: PluginConfigSourceToken) => runningReadRef.current?.pluginId !== pluginId ? undefined : (async () => {
    let latest: Awaited<ReturnType<typeof readPluginSettings>> | undefined;
    for (let running = runningReadRef.current; running?.pluginId === pluginId; running = runningReadRef.current) {
      latest = await running.read.catch(() => { throw new Error(t("pluginConfigTab.errorLoadConfig")); });
    }
    if (latest && latest.sourceToken !== expectedSource) throw new Error(configWriteError(PLUGIN_CONFIG_SOURCE_CHANGED));
    return latest;
  })(), [configWriteError, t]);

  const showConfigSaved = useCallback((result: { restartError?: string }) => {
    if (result.restartError === undefined) showBanner("success", t("pluginConfigTab.successSaved"));
    else showBanner("warning", t("pluginConfigTab.savedNotRestarted"));
  }, [showBanner, t]);

  const handleAddEntry = useCallback(() => {
    let k: string;
    try {
      k = sanitizePluginConfigKey(newKey.trim());
    } catch (e) {
      showBanner("error", errorMessage(e));
      return;
    }
    if (entries.some((e) => e.key === k)) {
      showBanner("error", t("pluginConfigTab.errorKeyExists", { key: k }));
      return;
    }
    editedKeysRef.current.add(k);
    setEntries((prev) => [...prev, { key: k, value: newValue }]);
    setNewKey("");
    setNewValue("");
  }, [newKey, newValue, entries, showBanner, t]);

  const handleRemoveEntry = useCallback((key: string) => {
    editedKeysRef.current.add(key);
    setEntries((prev) => prev.filter((e) => e.key !== key));
  }, []);

  const handleUpdateValue = useCallback((key: string, value: string) => {
    editedKeysRef.current.add(key);
    setEntries((prev) => prev.map((e) => (e.key === key ? { ...e, value } : e)));
  }, []);

  const handleSave = useCallback(async () => {
    if (!selectedId || !sourceToken) return;
    setSaving(true);
    try {
      const edited = new Set(editedKeysRef.current);
      const pending = settledRead(selectedId, sourceToken);
      const latest = pending && await pending;
      const config = entriesToConfig(latest ? keepEdits(configToEntries(latest.config), entries, edited) : entries);
      const result = await trackConfigWrite(selectedId, window.ave.pluginConfig.set(selectedId, sourceToken, config));
      if (!result.ok) {
        showBanner("error", result.error === "plugin-config-secret-required"
          ? t("pluginConfigSchemaForm.errorRequired")
          : result.error === PLUGIN_CONFIG_SOURCE_CHANGED ? configWriteError(result.error)
          : result.message ?? t("pluginConfigTab.errorSave"));
        return;
      }
      if (formKeyRef.current === formKey) {
        // What was typed while the save ran is not saved yet.
        const sent = new Map(entries.map(({ key, value }) => [key, value]));
        const shown = new Map(entriesRef.current.map(({ key, value }) => [key, value]));
        const unsaved = new Set([...editedKeysRef.current].filter((key) => shown.get(key) !== sent.get(key)));
        editedKeysRef.current = unsaved;
        setEntries((current) => keepEdits(configToEntries(result.config), current, unsaved));
        setSavedConfig(result.config);
      }
      showConfigSaved(result);
      notifySaved();
    } catch (e) {
      showBanner("error", errorMessage(e) || t("pluginConfigTab.errorSave"));
    } finally {
      setSaving(false);
      // A save restarts the plugin, and the restart's outcome is on its card: a refusal recorded, or a recorded one cleared by
      // the commit.
      void refreshPlugins();
    }
  }, [selectedId, sourceToken, formKey, entries, settledRead, showBanner, showConfigSaved, notifySaved, refreshPlugins, configWriteError, t]);

  useEffect(() => {
    let current = true;
    setProtocolUpdatePath(null);
    if (selectedPlugin?.loadStatus === "failed" && selectedPlugin.installFailureKind === "incompatible-host-protocol") {
      void resolvePluginProtocolUpdatePath((api ?? getApi()).gitMarketplace, selectedPlugin)
        .then((path) => { if (current) setProtocolUpdatePath(path); })
        .catch(() => { if (current) setProtocolUpdatePath({ kind: "unavailable" }); });
    }
    return () => { current = false; };
  }, [api, selectedId, selectedPlugin?.loadStatus, selectedPlugin?.installFailureKind]);
  const selectedPluginActive = selectedPlugin
    ? (selectedPlugin.active ?? selectedPlugin.loadStatus !== "disabled")
    : false;
  const selectedPluginRuntimeLoaded = selectedPlugin ? isRuntimeCallablePlugin(selectedPlugin) : false;
  const selectedPluginStopping = Boolean(selectedPlugin?.stopping
    || (toggling?.pluginId === selectedPlugin?.id && toggling && !toggling.enabled));
  const selectedPluginToggleable = selectedPlugin ? hasEnabledSwitch(selectedPlugin) : false;
  const selectedPluginSwitchedOn = selectedPluginActive || selectedPlugin?.enableKept === true;
  // §9.2: the typed form always shows the value the extension receives.
  const mergedConfigValues = useMemo(() => withSchemaDefaults(selectedSchema, savedConfig), [selectedSchema, savedConfig]);

  const [otherSettings, setOtherSettings] = useState<Record<string, PluginSettingsRead>>({});
  const editorEnabled = settingsEditor !== null;
  useEffect(() => {
    if (!editorEnabled) return;
    let current = true;
    const others = plugins.filter((plugin) => plugin.id !== selectedId);
    const epoch = String(reloadEpoch);
    // These lock the whole page while they load, so a re-read keeps its earlier answer here too.
    setOtherSettings((previous) => Object.fromEntries(others.map((plugin) => {
      const held = previous[plugin.id];
      return [plugin.id, held?.answeredFor === epoch
        ? { ...held, requestId: pluginSettingsRequestId } : { requestId: pluginSettingsRequestId, loading: true }];
    })));
    void Promise.all(others.map(async (plugin): Promise<[string, PluginSettingsRead]> => {
      try {
        const result = await readPluginSettings(plugin.id);
        return [plugin.id, { requestId: pluginSettingsRequestId, answeredFor: epoch, loading: false, ...result }];
      } catch {
        return [plugin.id, { requestId: pluginSettingsRequestId, loading: false, error: t("pluginConfigTab.errorLoadConfig") }];
      }
    })).then((rows) => { if (current) setOtherSettings(Object.fromEntries(rows)); });
    return () => { current = false; };
  }, [editorEnabled, plugins, reloadEpoch, selectedId, pluginSettingsRequestId, t]);

  const resetPluginField = useCallback(async (pluginId: string, key: string, expectedSource: PluginConfigSourceToken) => {
    await runningConfigWrites.get(pluginId)?.catch(() => undefined);
    const current = await window.ave.pluginConfig.get(pluginId);
    if (!current.ok) throw new Error(t("pluginConfigTab.errorLoadConfig"));
    if (current.sourceToken !== expectedSource) {
      const message = configWriteError(PLUGIN_CONFIG_SOURCE_CHANGED);
      showBanner("error", message);
      throw new Error(message);
    }
    const next = { ...current.config };
    delete next[key];
    const result = await trackConfigWrite(pluginId, window.ave.pluginConfig.set(pluginId, expectedSource, next));
    if (!result.ok) {
      const message = result.invalidOption && current.schema
        ? invalidOptionError(current.schema, next, result.invalidOption, locale).message : configWriteError(result.error);
      showBanner("error", message);
      throw new Error(message);
    }
    if (result.restartError !== undefined) showConfigSaved(result);
    setRegistryRevision((revision) => revision + 1);
    await refreshPlugins();
  }, [configWriteError, locale, refreshPlugins, showBanner, showConfigSaved, t]);

  const resetPluginSecret = useCallback(async (pluginId: string, key: string, expectedSource: PluginConfigSourceToken) => {
    await runningConfigWrites.get(pluginId)?.catch(() => undefined);
    const result = await trackConfigWrite(pluginId, window.ave.pluginConfig.setSecret(pluginId, expectedSource, key, ""));
    if (!result.ok) {
      const message = configWriteError(result.error, true);
      showBanner("error", message);
      throw new Error(message);
    }
    if (result.restartError !== undefined) showConfigSaved(result);
    setRegistryRevision((revision) => revision + 1);
    await refreshPlugins();
  }, [configWriteError, refreshPlugins, showBanner, showConfigSaved]);

  const registeredControls: SettingsControlDescriptor[] = [];
  for (const plugin of plugins) {
    if (hasEnabledSwitch(plugin)) registeredControls.push({
      id: `plugins.${plugin.id}.enabled`, section: "plugin-config-installed",
      label: t("pluginConfigTab.toggleAriaLabel", { name: plugin.name }), modified: !plugin.enableKept && !(plugin.active ?? plugin.loadStatus !== "disabled"),
      ...(plugin.stopping || toggling?.pluginId === plugin.id ? { disabledReason: t("pluginConfigTab.statusStopping") } : {}),
      reset: async () => { const result = await handleToggleEnabled(plugin.id, true); if (!result.ok) throw new Error(t("pluginConfigTab.errorToggleEnabled")); },
    });
    if (plugin.id === selectedId && selectedSchema) continue;
    const snapshot = plugin.id === selectedId
      ? { requestId: pluginSettingsRequestId, loading: selectedConfigLoading, error: configRead.error, sourceToken, config: savedConfig, secrets: secretsPresent }
      : otherSettings[plugin.id];
    const snapshotSource = snapshot?.requestId === pluginSettingsRequestId && !snapshot.loading ? snapshot.sourceToken : undefined;
    const schema = snapshot?.schema === undefined ? plugin.configSchema : snapshot.schema;
    const properties = schema?.properties;
    const keys = properties ? Object.keys(properties) : Object.keys(snapshot?.config ?? {});
    for (const key of keys) {
      const property = properties?.[key];
      const secret = property?.type === "string" && property.format === "secret";
      const required = schema?.required?.includes(key);
      const storedValue = snapshot?.config?.[key];
      const value = storedValue === undefined ? property?.default : storedValue;
      registeredControls.push({
        id: `pluginConfig.${plugin.id}.${key}`, section: "plugin-config-installed",
        label: `${plugin.name}: ${property ? pluginConfigFieldLabel(key, property, locale) : key}`,
        modified: secret ? Boolean(snapshot?.secrets?.[key]) : !settingValuesEqual(value, property?.default),
        loading: !snapshot || snapshot.requestId !== pluginSettingsRequestId || snapshot.loading, loadError: snapshot?.error,
        ...(required && (secret || property?.default === undefined) ? { disabledReason: t("pluginConfigSchemaForm.errorRequired") } : {}),
        ...(snapshotSource ? {
          reset: () => secret
            ? resetPluginSecret(plugin.id, key, snapshotSource) : resetPluginField(plugin.id, key, snapshotSource),
        } : {}),
      });
    }
  }
  useSettingsControls(registeredControls);

  const handleRetryPluginStart = useCallback(async (pluginId: string) => {
    if (retryingStartRef.current) return;
    retryingStartRef.current = true;
    setRetryingStart(true);
    try {
      const result = await getApi().retryPluginStart(pluginId);
      if (!result.ok) {
        showBanner("error", t(result.error === "plugin-lifecycle-quarantined"
          ? "pluginConfigTab.doctorLifecycleQuarantined"
          : "pluginConfigTab.retryStartFailed"));
      }
    } catch {
      showBanner("error", t("pluginConfigTab.retryStartFailed"));
    } finally {
      await refreshPlugins();
      retryingStartRef.current = false;
      setRetryingStart(false);
    }
  }, [refreshPlugins, showBanner, t]);

  const handleDoctorPlugin = useCallback(async (plugin: PluginCardSummary) => {
    setDoctoringId(plugin.id);
    try {
      // Cause-aware Doctor. NOT-reinstall-fixable failures (sandbox grant outside
      // its ceiling, app-version incompatibility) cannot be repaired by reinstalling — a
      // reinstall re-fetches the same broken/too-new package and re-fails. Refresh
      // the source of truth, but keep the outcome explicitly unresolved unless the
      // runtime now reports a loaded card.
      if (!isReinstallFixableFailureKind(plugin.installFailureKind)) {
        const refreshedCards = await refreshPlugins();
        if (!refreshedCards) return;
        const refreshedPlugin = findRefreshedDoctorPlugin(refreshedCards, plugin);
        if (isDoctorRepairLoaded(refreshedPlugin)) {
          showBanner("success", t("pluginConfigTab.successDoctor", { displayName: plugin.name }));
        } else {
          showBanner("warning", t("pluginConfigTab.doctorDiagnosticUnresolved", { displayName: plugin.name }));
        }
        return;
      }

      // Reinstall-fixable failure (stale/pre-v6 on-disk manifest, missing/corrupt
      // files, generic load error) → reinstall the version on disk from the
      // plugin's own marketplace source. One attempt, no loop: on failure we
      // surface the cause and the Remove button in the Doctor panel stays
      // available as the fallback.
      const repair = await repairPluginFromMarketplace(getApi().gitMarketplace, plugin);
      if (repair.status === "unbound") {
        showBanner("warning", t("pluginConfigTab.doctorNoSource", { displayName: plugin.name }));
        return;
      }
      if (repair.status === "failed") {
        showBanner("error", repair.message || t("pluginConfigTab.errorDoctor"));
        return;
      }

      const installKey = getPluginDoctorInstallKey(plugin);
      const refreshedCards = await refreshPlugins({ preferInstallKey: installKey });
      if (!refreshedCards) return;
      const refreshedPlugin = findRefreshedDoctorPlugin(refreshedCards, plugin, [installKey]);
      if (!isDoctorRepairLoaded(refreshedPlugin)) {
        // The same bytes went back on disk and still do not load: the fix is the publisher's, not a retry.
        showBanner("warning", t("pluginConfigTab.doctorDiagnosticUnresolved", { displayName: plugin.name }));
        return;
      }
      showBanner("success", t("pluginConfigTab.successDoctor", { displayName: plugin.name }));
    } catch (e) {
      showBanner("error", errorMessage(e) || t("pluginConfigTab.errorDoctor"));
    } finally {
      setDoctoringId(null);
    }
  }, [refreshPlugins, showBanner, t]);

  const handleUninstall = useCallback(async (pluginId: string, displayName: string) => {
    setSaving(true);
    try {
      const result = await getHostMarketplaceApi().uninstallMarketplacePlugin(pluginId);
      if (!result.ok) {
        showBanner("error", result.message ?? t("pluginConfigTab.errorUninstall"));
        return;
      }
      setPlugins((prev) => prev.filter((p) => p.id !== pluginId));
      setSelectedId((current) => (current === pluginId ? null : current));
      showBanner("success", t("pluginConfigTab.successUninstall", { displayName }));
    } catch (e) {
      showBanner("error", errorMessage(e) || t("pluginConfigTab.errorUninstall"));
    } finally {
      setSaving(false);
      setUninstallTarget(null);
    }
  }, [showBanner, t]);

  return (
    <div className="flex min-w-0 flex-1 min-h-0 flex-col gap-3">
      <SettingsPageHeader
        title={t("pluginConfigTab.pageTitle")}
        description={t("pluginConfigTab.pageDescription")}
      />
      {hostPlatform() === "win32" && typeof window.ave?.permission?.sandboxCapability === "function" && (
        <HomePrivacyDoctorEntry subscribeToSettings={alertsApi?.onSettingsUpdated} />
      )}
      {/* The installed-plugin list and its detail card are one deep-link
          anchor: every per-plugin switch lives inside the pair. */}
      <div
        className="flex flex-1 min-h-0 flex-col gap-3"
        data-settings-section="plugin-config-installed"
        tabIndex={-1}
      >
      <HoldWhileClosing>{uninstallTarget && (
        <PluginUninstallDialog
          target={uninstallTarget}
          working={saving}
          onClose={() => {
            if (!saving) setUninstallTarget(null);
          }}
          onConfirm={(id) => handleUninstall(id, uninstallTarget.name)}
        />
      )}</HoldWhileClosing>
      <NoticeLiveRegion toast={banner} />
      {(configRead.error || Object.values(otherSettings).some((snapshot) => snapshot.error)) && (
        <p role="alert" className="text-micro ave-mark-destructive">{t("pluginConfigTab.errorLoadConfig")}
          <Button variant="outline" onClick={() => setRegistryRevision((revision) => revision + 1)}>{t("common.retry")}</Button>
        </p>
      )}
      {banner && (
        <div data-testid="plugin-config:banner" data-severity={banner.severity}>
          <NoticeToast key={banner.id} toast={banner} onDismiss={dismissBanner} wrap />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
 variant="outline"
          data-testid="plugin-config:install-folder"
 onClick={() => {
            requestDirectInstall();
            onNavigate?.("marketplace");
          }}
>
          {t("pluginConfigTab.installFromFolder")}
        </Button>
      </div>

      {!loading && (registryState === "unreadable" || registryState === "pending-review") && (
        <div
          role="alert"
          data-testid="plugin-config:registry-unreadable"
          data-state={registryState}
          className="space-y-0.5 rounded-md border border-warning-fill bg-warning-wash px-3 py-2 text-dense text-foreground [&>svg]:text-warning-fill"
        >
          <p className="font-medium">{t("pluginConfigTab.registryUnreadableTitle")}</p>
          <p>
            {t(registryState === "pending-review" ? "pluginConfigTab.registryPendingReviewDetail" : "pluginConfigTab.registryUnreadableDetail", {
              tabPermissions: t("settingsContent.tabPermissions"),
              homeTrustTitle: t("permissionsTab.homeTrustTitle"),
            })}
          </p>
        </div>
      )}
      {loading ? (
        <p className="text-micro text-muted-foreground">{t("pluginConfigTab.loading")}</p>
      ) : plugins.length === 0 && registryState !== "readable" ? null : plugins.length === 0 ? (
        <div className="rounded-md border border-dashed p-4 text-center text-micro text-muted-foreground">
          {t("pluginConfigTab.noPluginsInstalled")}
        </div>
      ) : (
        // Split height fills to the viewport bottom. The 180px reserve
        // matches the actual non-split chrome above:
        //   CustomTitleBar 36 + right-pane pt-2 8 + TabsContent mt-2 8 +
        //   page header (94) + right-pane pb-8 32 ≈ 178.
        // Right detail card stretches to fill the split height; its own
        // `overflow-y-auto` is the single scroll surface for the card so
        // the entire 환경 설정 list is reachable by scrolling.
        <div className="flex min-w-0 flex-col gap-3 sm:h-[calc(100dvh-180px)] sm:min-h-[350px] sm:flex-row">
          {/* Left: plugin list (sub-sidebar — fixed width) */}
          <div className="w-full min-w-0 shrink-0 rounded-md border bg-card sm:w-60">
            <ScrollArea className="max-h-52 sm:h-full">
              <div className="p-1 space-y-0.5">
                {plugins.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    data-testid={`plugin-config:row:${p.id}`}
                    onClick={() => setSelectedId(p.id)}
                    className={`w-full text-left rounded px-2 py-1.5 text-micro hover:bg-accent ${
                      selectedId === p.id ? "bg-accent font-semibold" : ""
                    }`}
                  >
                    <div className="flex items-center gap-1 min-w-0">
                      <span className="min-w-0 line-clamp-1">{p.name}</span>
                      {!!unseen.get(p.id) && <span data-testid={`alert-unseen:${p.id}`} aria-label={t("alerts.unseenCount", { count: unseen.get(p.id)! })} className="shrink-0 rounded-full bg-primary px-1.5 text-tiny text-primary-foreground">{unseen.get(p.id)}</span>}
                    </div>
                    <div className="flex items-center gap-1 mt-0.5">
                      {p.loadStatus === "loaded" && (
                        <span
                          data-testid={`plugin-config:row-status:${p.id}`}
                          className="inline-block rounded-full bg-success-wash px-1.5 py-px text-tiny font-medium text-foreground [&>svg]:text-success-fill"
                        >
                          {t("pluginConfigTab.statusLoaded")}
                        </span>
                      )}
                      {p.loadStatus === "preparing" && (
                        <span
                          data-testid={`plugin-config:row-status:${p.id}`}
                          className="inline-block rounded-full bg-warning-wash px-1.5 py-px text-tiny font-medium text-foreground [&>svg]:text-warning-fill"
                        >
                          {t(p.restarting ? "pluginConfigTab.statusRestarting" : "pluginConfigTab.statusPreparing")}
                        </span>
                      )}
                      {p.loadStatus === "failed" && (
                        <span
                          data-testid={`plugin-config:row-status:${p.id}`}
                          className="inline-block rounded-full bg-destructive-wash px-1.5 py-px text-tiny font-medium text-foreground [&>svg]:text-destructive-fill"
                        >
                          {t("pluginConfigTab.statusFailed")}
                        </span>
                      )}
                      {(p.stopping || p.enableKept) && (
                        <span
                          data-testid={`plugin-config:row-status:${p.id}`}
                          className="inline-block rounded-full bg-warning-wash px-1.5 py-px text-tiny font-medium text-foreground [&>svg]:text-warning-fill"
                        >
                          {t("pluginConfigTab.statusStopping")}
                        </span>
                      )}
                      {p.loadStatus === "disabled" && !p.stopping && !p.enableKept && (
                        <span
                          data-testid={`plugin-config:row-status:${p.id}`}
                          className="inline-block rounded-full bg-muted px-1.5 py-px text-tiny font-medium text-muted-foreground"
                        >
                          {t("pluginConfigTab.statusDisabled")}
                        </span>
                      )}
                      {/* Auth status — only when manifest declares `auth` AND the runtime is
                          callable (inactive plugins remain callable for auth/config).
                          The list-level badge is a "you need to do something here"
                          surface; we render only `unauthed` (red) so the row stays visually
                          quiet for the happy-path. Click → detail panel handles login flow. */}
                      {p.auth && isRuntimeCallablePlugin(p) && authStatuses.get(p.id)?.kind === "unauthed" && (
                        <span
                          className="inline-block rounded-full bg-destructive-wash px-1.5 py-px text-tiny font-medium text-foreground [&>svg]:text-destructive-fill"
                          title={t("pluginConfigTab.unauthTitle")}
                        >
                          🔒 {t("pluginConfigTab.statusUnauthed")}
                        </span>
                      )}
                    </div>
                    {p.loadStatus === "preparing" && p.preparationStatus?.message && (
                      <div className="mt-1 line-clamp-2 text-tiny ave-mark-warning">
                        {p.preparationStatus.message}
                      </div>
                    )}
                    {p.loadStatus === "loaded" && <PluginRuntimeArm plugin={p} surface="row" />}
                    <PluginLastAttemptRefusal plugin={p} />
                  </button>
                ))}
              </div>
            </ScrollArea>
          </div>

          {/* Right: detail card. The card itself is the ONE scroll surface
              for everything inside (header + 인증 + 제공 툴 + 환경 설정),
              so the user can scroll past the auth/tools sections to reach
              the full list of config fields. */}
          <div className="min-w-0 flex flex-col gap-2 rounded-md border bg-card p-3 overflow-visible sm:flex-1 sm:min-h-0 sm:overflow-y-auto">
            {selectedPlugin ? (
              <>
                <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1">
                      <h3 className="min-w-0 break-words text-body-sm font-semibold">{selectedPlugin.name}</h3>
                      {selectedPluginStopping ? (
                        <span
                          data-testid={`plugin-config:detail-status:${selectedPlugin.id}`}
                          className="inline-block rounded-full bg-warning-wash px-1.5 py-px text-tiny font-medium text-foreground [&>svg]:text-warning-fill"
                        >
                          {/* Mounted only while stopping, so a screen reader announces the change. */}
                          <span role="status" data-testid={`plugin-config:stopping:${selectedPlugin.id}`}>
                            {t("pluginConfigTab.statusStopping")}
                          </span>
                        </span>
                      ) : selectedPlugin.loadStatus && (
                        selectedPlugin.loadStatus === "loaded" ? (
                          <span
                            data-testid={`plugin-config:detail-status:${selectedPlugin.id}`}
                            className="inline-block rounded-full bg-success-wash px-1.5 py-px text-tiny font-medium text-foreground [&>svg]:text-success-fill"
                          >
                            {t("pluginConfigTab.statusLoaded")}
                          </span>
                        ) : selectedPlugin.loadStatus === "preparing" || selectedPlugin.enableKept ? (
                          <span
                            data-testid={`plugin-config:detail-status:${selectedPlugin.id}`}
                            className="inline-block rounded-full bg-warning-wash px-1.5 py-px text-tiny font-medium text-foreground [&>svg]:text-warning-fill"
                          >
                            {t(selectedPlugin.enableKept
                              ? "pluginConfigTab.statusStopping"
                              : selectedPlugin.restarting ? "pluginConfigTab.statusRestarting" : "pluginConfigTab.statusPreparing")}
                          </span>
                        ) : selectedPlugin.loadStatus === "failed" ? (
                          <span
                            data-testid={`plugin-config:detail-status:${selectedPlugin.id}`}
                            className="inline-block rounded-full bg-destructive-wash px-1.5 py-px text-tiny font-medium text-foreground [&>svg]:text-destructive-fill"
                          >
                            {t("pluginConfigTab.statusFailed")}
                          </span>
                        ) : (
                          <span
                            data-testid={`plugin-config:detail-status:${selectedPlugin.id}`}
                            className="inline-block rounded-full bg-muted px-1.5 py-px text-tiny font-medium text-muted-foreground"
                          >
                            {t("pluginConfigTab.statusDisabled")}
                          </span>
                        )
                      )}
                    </div>
                    <div className="flex items-center gap-1 mt-0.5 flex-wrap">
                      <span className="font-mono text-tiny text-muted-foreground">{selectedPlugin.id}</span>
                      {selectedPlugin.version && (
                        <span className="text-tiny text-muted-foreground">· v{selectedPlugin.version}</span>
                      )}
                    </div>
                    {selectedPlugin.description && (
                      <p className="mt-1 break-words text-micro text-muted-foreground">{selectedPlugin.description}</p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {selectedPlugin.enableKept && !selectedPluginStopping && (
                      <span
                        role="status"
                        data-testid={`plugin-config:enable-kept:${selectedPlugin.id}`}
                        className="text-micro text-muted-foreground"
                      >
                        {t("mainDialog.pluginEnableDeferred")}
                      </span>
                    )}
                    {selectedPluginToggleable ? (
                      <label data-setting-row={`plugins.${selectedPlugin.id}.enabled`} className="flex items-center gap-1.5 text-tiny text-muted-foreground">
                        <span>{selectedPluginSwitchedOn ? t("pluginConfigTab.activeLabel") : t("pluginConfigTab.inactiveLabel")}</span>
                        <Switch
                          size="sm"
                          data-setting-id={`plugins.${selectedPlugin.id}.enabled`}
                          data-testid={`plugin-config:enabled-toggle:${selectedPlugin.id}`}
                          checked={selectedPluginSwitchedOn}
                          disabled={selectedPluginStopping || toggling?.pluginId === selectedPlugin.id}
                          aria-busy={selectedPluginStopping || toggling?.pluginId === selectedPlugin.id}
                          onCheckedChange={(next) => void handleToggleEnabled(selectedPlugin.id, next)}
                          aria-label={t("pluginConfigTab.toggleAriaLabel", { name: selectedPlugin.name })}
                        />
                      </label>
                    ) : (
                      <span className="text-tiny text-muted-foreground">
                        {selectedPlugin.loadStatus === "preparing" ? t("pluginConfigTab.statusPreparing") : t("pluginConfigTab.notRunnable")}
                      </span>
                    )}
                    {selectedPlugin.loadStatus === "failed" && (
                      selectedPlugin.installFailureKind === "incompatible-host-protocol" && protocolUpdatePath?.kind === "catalog" ? (
                        <Button
                          variant="outline"
                          data-testid={`plugin-config:protocol-update-button:${selectedPlugin.id}`}
                          onClick={() => {
                            requestUpdateReview([{ key: protocolUpdatePath.key }]);
                            onNavigate?.("marketplace");
                          }}
                        >
                          {t("pluginConfigTab.protocolUpdateButton", { version: protocolUpdatePath.version })}
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          data-testid={`plugin-config:doctor:${selectedPlugin.id}`}
                          onClick={() => void handleDoctorPlugin(selectedPlugin)}
                          disabled={doctoringId === selectedPlugin.id}
                        >
                          {doctoringId === selectedPlugin.id
                            ? t("pluginConfigTab.phaseInstalling")
                            : t("pluginConfigTab.doctorButton")}
                        </Button>
                      )
                    )}
                    <Button
                      variant="destructive"
                      data-testid={`plugin-config:remove:${selectedPlugin.id}`}
                      onClick={() => setUninstallTarget(selectedPlugin)}
                      disabled={saving}
                    >
                      {t("pluginConfigTab.uninstallButton")}
                    </Button>
                  </div>
                </div>

                <PluginPreparationStatusPanel plugin={selectedPlugin} />

                {selectedPlugin.lifecycleQuarantined ? (
                  <p
                    data-testid={`plugin-config:lifecycle-quarantined:${selectedPlugin.id}`}
                    data-grants-retained={String(selectedPlugin.lifecycleQuarantined.grantsRetained)}
                    role="status"
                    className="rounded-md border border-warning-fill bg-warning-wash px-3 py-2 text-dense text-foreground [&>svg]:text-warning-fill"
                  >
                    {t("pluginConfigTab.doctorLifecycleQuarantined")}
                    {selectedPlugin.lifecycleQuarantined.grantsRetained ? ` ${t("pluginConfigTab.doctorLifecycleQuarantinedGrants")}` : ""}
                  </p>
                ) : null}

                {selectedPlugin.endedAtStopLimit ? (
                  <p
                    data-testid={`plugin-config:ended-at-stop-limit:${selectedPlugin.id}`}
                    role="status"
                    className="rounded-md border border-warning-fill bg-warning-wash px-3 py-2 text-dense text-foreground [&>svg]:text-warning-fill"
                  >
                    {t("pluginConfigTab.endedAtStopLimit")}
                    {selectedPlugin.loadStatus === "failed" ? ` ${t("pluginConfigTab.endedAtStopLimitSwitch")}` : ""}
                  </p>
                ) : null}

                {selectedPlugin.loadStatus === "failed" && !selectedPlugin.endedAtStopLimit && (
                  <div
                    data-testid={`plugin-config:doctor-panel:${selectedPlugin.id}`}
                    className="rounded-md border border-destructive-fill bg-destructive-wash px-3 py-2"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-micro font-medium ave-mark-destructive">
                          {selectedPlugin.installFailureKind === "incompatible-app-version"
                            ? t("pluginConfigTab.doctorIncompatibleAppTitle")
                            : selectedPlugin.installFailureKind === "process-entry-unconfined"
                              ? t("pluginConfigTab.doctorProcessEntryUnconfinedTitle")
                            : selectedPlugin.installFailureKind === "process-entry-requires-pinned-artifact"
                              ? t("pluginConfigTab.doctorProcessEntryUnpinnedTitle")
                            : selectedPlugin.installFailureKind === "incompatible-host-protocol"
                              ? t("pluginConfigTab.doctorIncompatibleProtocolTitle")
                              : selectedPlugin.installFailureKind === "sandbox-grant-outside-ceiling"
                                ? t("pluginConfigTab.doctorSandboxGrantTitle")
                              : selectedPlugin.installFailureKind === "manifest-validation-error"
                                ? t("pluginConfigTab.doctorManifestValidationTitle")
                                : selectedPlugin.installFailureKind === "plugin-revoked"
                                  ? t("pluginConfigTab.doctorRevokedTitle")
                                  : selectedPlugin.installFailureKind === "untrusted-manifest-path"
                                    ? t("pluginConfigTab.doctorUntrustedManifestPathTitle")
                                    : selectedPlugin.installFailureKind === "load-crash"
                                      ? t("pluginConfigTab.doctorLoadCrashTitle")
                                      : t("pluginConfigTab.doctorTitle")}
                        </p>
                        <p className="text-dense ave-mark-destructive">
                          {selectedPlugin.installFailureKind === "incompatible-app-version"
                            ? t("pluginConfigTab.doctorIncompatibleAppDescription")
                            : selectedPlugin.installFailureKind === "process-entry-unconfined"
                              ? t("pluginConfigTab.doctorProcessEntryUnconfinedDescription")
                            : selectedPlugin.installFailureKind === "process-entry-requires-pinned-artifact"
                              ? t("pluginConfigTab.doctorProcessEntryUnpinnedDescription")
                            : selectedPlugin.installFailureKind === "incompatible-host-protocol"
                              ? t("pluginConfigTab.doctorIncompatibleProtocolDescription")
                              : selectedPlugin.installFailureKind === "sandbox-grant-outside-ceiling"
                                ? t("pluginConfigTab.doctorSandboxGrantDescription")
                              : selectedPlugin.installFailureKind === "manifest-validation-error"
                                ? t("pluginConfigTab.doctorManifestValidationDescription")
                                : selectedPlugin.installFailureKind === "plugin-revoked"
                                  ? t("pluginConfigTab.doctorRevokedDescription")
                                  : selectedPlugin.installFailureKind === "untrusted-manifest-path"
                                    ? t("pluginConfigTab.doctorUntrustedManifestPathDescription")
                                    : selectedPlugin.installFailureKind === "load-crash"
                                      ? t("pluginConfigTab.doctorLoadCrashDescription")
                                      : t("pluginConfigTab.doctorDescription")}
                        </p>
                        <PluginRuntimeArm plugin={selectedPlugin} surface="doctor" />
                        {selectedPlugin.installFailureMessage ? (
                          <div className="mt-2 rounded border border-destructive-fill bg-background/(--opacity-muted) px-2 py-1.5">
                            <p className="text-tiny font-medium uppercase tracking-wide ave-mark-destructive">
                              {t("pluginConfigTab.doctorFailureDetailLabel")}
                            </p>
                            <p className="mt-1 break-words font-mono text-dense leading-snug ave-mark-destructive">
                              {selectedPlugin.installFailureKind === "process-entry-unconfined"
                                ? t("formatIpcError.processEntryUnconfined")
                                : selectedPlugin.installFailureKind === "process-entry-requires-pinned-artifact"
                                  ? t("formatIpcError.processEntryRequiresPinnedArtifact")
                                  : selectedPlugin.installFailureMessage}
                            </p>
                          </div>
                        ) : null}
                        {selectedPlugin.installFailureKind === "incompatible-host-protocol" && protocolUpdatePath && protocolUpdatePath.kind !== "catalog" && (
                          <div className="mt-2 text-micro" data-testid={`plugin-config:protocol-update:${selectedPlugin.id}`}>
                            {protocolUpdatePath.kind === "repository" ? (
                              <>
                                <p>{t("pluginConfigTab.protocolUpdateRepository", { source: protocolUpdatePath.sourceLabel })}</p>
                                <p className="break-all font-mono">{protocolUpdatePath.url}</p>
                              </>
                            ) : <p>{t("pluginConfigTab.protocolUpdateUnavailable")}</p>}
                          </div>
                        )}
                      </div>
                      {selectedPlugin.retryStartAvailable && !selectedPlugin.lifecycleQuarantined && !selectedPluginRuntimeLoaded && (
                        <Button
                          variant="outline"
                          data-testid={`plugin-config:retry-start:${selectedPlugin.id}`}
                          disabled={retryingStart || doctoringId === selectedPlugin.id}
                          onClick={() => void handleRetryPluginStart(selectedPlugin.id)}
                        >
                          {t("pluginConfigTab.retryStart")}
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {/* Auth section — only when manifest declares `auth`, the
                    runtime is callable, and the api bridge is available.
                    See architecture.md §9.4a. */}
                {selectedPlugin.auth &&
                  selectedPluginRuntimeLoaded &&
                  apiForAuthHook && (
                  <>
                    <Separator />
                    {/* PluginAuthSection renders its own "인증" header
                        internally — no outer label needed. */}
                    <PluginAuthSection
                      // `key` forces React to remount the section when the
                      // user switches between plugins in the list. Without
                      // it the same instance is reused across plugin
                      // selections and stale internal state (`working`,
                      // `localError`) carries over between plugins.
                      key={selectedPlugin.id}
                      api={apiForAuthHook}
                      pluginId={selectedPlugin.id}
                      pluginName={selectedPlugin.name}
                      auth={selectedPlugin.auth}
                      state={authStatuses.get(selectedPlugin.id) ?? { kind: "loading" }}
                      onRefresh={() => refreshAuthStatus(selectedPlugin.id)}
                    />
                  </>
                )}

                <PluginBackgroundWorkSection key={`background:${selectedPlugin.id}`} pluginId={selectedPlugin.id} revision={plugins} />

                {typeof getApi().pluginDirectoryReadGrants === "function" && (
                  <PluginDirectoryReadGrants key={selectedPlugin.id} pluginId={selectedPlugin.id}
                    request={getApi().pluginDirectoryReadGrants} onPluginRuntimeUpdated={getApi().onPluginRuntimeUpdated} />
                )}
                {(contributionTrustError || contributionTrust.length > 0) && (
                  <>
                    <Separator />
                    <div className="space-y-2" data-testid={`plugin-config:contribution-trust:${selectedPlugin.id}`}>
                      <div>
                        <p className="text-tiny font-medium uppercase tracking-wide text-muted-foreground">
                          {t("pluginConfigTab.contributionTrustLabel")}
                        </p>
                        <p className="text-dense text-muted-foreground">
                          {t("pluginConfigTab.contributionTrustDescription")}
                        </p>
                      </div>
                      {contributionTrustError && (
                        <p
                          role="alert"
                          className="text-dense ave-mark-destructive"
                          data-testid={`plugin-config:contribution-trust-error:${selectedPlugin.id}`}
                        >
                          {contributionTrustError}
                        </p>
                      )}
                      {contributionTrust.map((row) => {
                        const approved = row.status === "approved";
                        const key = `${row.kind}:${row.localId}`;
                        return (
                          <div key={key} className="flex items-start justify-between gap-3 rounded border border-border/(--opacity-medium) px-2 py-1.5" data-testid="contribution-row">
                            <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                              <p className="text-dense font-semibold">
                                {row.kind === "hook" ? t("pluginConfigTab.contributionHook") : "MCP"} · <span className="font-mono">{row.localId}</span>
                              </p>
                              {row.changedSince !== undefined && (
                                <p className="text-dense" data-testid="contribution-changed">
                                  {t("pluginConfigTab.contributionHookChanged", { from: row.changedSince, version: row.pluginVersion })}
                                </p>
                              )}
                              {row.runs ? (
                                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-dense">
                                  {row.runs.map((run) => (
                                    <div key={`${run.event}:${run.matcher ?? ""}:${run.runs}`} className="contents">
                                      <dt className="whitespace-nowrap text-muted-foreground">{t("permissionsTab.hookRowWhen")}</dt>
                                      <dd>{hookEventLabel(t, run.event)}{run.matcher ? ` (${run.matcher})` : ""}</dd>
                                      <dt className="whitespace-nowrap text-muted-foreground">{t("permissionsTab.hookRowRuns")}</dt>
                                      <dd className="font-mono text-micro">{revealHiddenCharacters(run.runs, { lineBreaks: true })}</dd>
                                      <HookProgramMissing missing={run.missing} inUse={approved} />
                                    </div>
                                  ))}
                                  <dt className="whitespace-nowrap text-muted-foreground">{t("permissionsTab.hookRowSource")}</dt>
                                  <dd>{selectedPlugin.name} {row.pluginVersion}</dd>
                                </dl>
                              ) : (
                                <p className="truncate font-mono text-tiny text-muted-foreground">v{row.pluginVersion}</p>
                              )}
                            </div>
                            <div className="flex shrink-0 flex-wrap justify-end gap-2">
                              {!approved && (
                                <Button size="sm" disabled={trustUpdating === key} onClick={() => void handleContributionTrust(row, true)}>
                                  {t("pluginConfigTab.contributionTrustApprove")}
                                </Button>
                              )}
                              {(approved || row.changedSince !== undefined) && (
                                <Button size="sm" variant="outline" disabled={trustUpdating === key} onClick={() => void handleContributionTrust(row, false)}>
                                  {t("pluginConfigTab.contributionTrustRevoke")}
                                </Button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}

                {/* Tools section — tool descriptions are markdown (plugin
                    manifests routinely include `**bold**`, code spans, lists,
                    and line breaks). Rendered through the shared ReactMarkdown
                    surface (chat cards) for consistent typography.

                    Collapsed by default with a tool-count badge so the detail
                    panel stays scannable for plugins with many tools. Click
                    the row to expand. */}
                {(selectedPlugin.tools.length > 0 || !selectedPluginActive) && (
                  <>
                    <Separator />
                    <div className="space-y-1">
                      <button
                        type="button"
                        className="flex w-full items-center justify-between gap-2 rounded text-left hover:bg-muted/(--opacity-muted) -mx-1 px-1 py-1"
                        aria-expanded={toolsExpanded}
                        aria-controls={`plugin-tools-list-${selectedPlugin.id}`}
                        onClick={() => setToolsExpanded((prev) => !prev)}
                      >
                        <span className="flex items-center gap-2">
                          <span className="text-tiny font-medium text-muted-foreground uppercase tracking-wide">{t("pluginConfigTab.providedToolsLabel")}</span>
                          <span className="inline-flex items-center justify-center min-w-[1.25rem] rounded-full bg-muted px-1.5 py-px text-tiny font-medium text-muted-foreground tabular-nums">
                            {selectedPlugin.tools.length}
                          </span>
                          {!selectedPluginActive && (
                            <span className="rounded-full bg-muted px-1.5 py-px text-tiny font-medium text-muted-foreground">
                              {t("pluginConfigTab.toolsHiddenFromModel")}
                            </span>
                          )}
                        </span>
                        <span aria-hidden="true" className="text-tiny text-muted-foreground">
                          {toolsExpanded ? "▾" : "▸"}
                        </span>
                      </button>
                      {!selectedPluginActive && selectedPlugin.tools.length === 0 && (
                        <p
                          data-testid={`plugin-config:tools-hidden-note:${selectedPlugin.id}`}
                          className="px-1 text-dense text-muted-foreground"
                        >
                          {t("pluginConfigTab.toolsHiddenNote")}
                        </p>
                      )}
                      {toolsExpanded && selectedPlugin.tools.length > 0 && (
                        <div
                          id={`plugin-tools-list-${selectedPlugin.id}`}
                          className="space-y-2 max-h-48 overflow-y-auto pr-1"
                        >
                          {selectedPlugin.tools.map((tool) => {
                            const desc = selectedPlugin.toolDescriptions?.[tool];
                            return (
                              <div key={tool} className="flex flex-col gap-0.5 rounded border border-border/(--opacity-medium) bg-muted/(--opacity-light) px-2 py-1.5">
                                <span className="font-mono text-dense font-semibold">{tool}</span>
                                {desc && (
                                  <div className="prose prose-sm ave-prose max-w-none break-words text-dense text-muted-foreground [&_p]:my-0.5 [&_ul]:my-0.5 [&_ol]:my-0.5 [&_code]:text-tiny">
                                    <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS}>
                                      {desc}
                                    </ReactMarkdown>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </>
                )}
                <Separator />

                {selectedSchema ? (
                  // §9.2 — declarative form. Cleartext fields go
                  // through pluginConfig.set; format:'secret' fields go
                  // through pluginConfig.setSecret so values land in the
                  // encrypted keychain instead of cleartext settings.json.
                  // The form renders inline (no internal ScrollArea) — the
                  // PARENT right-detail card has `overflow-y-auto`, so all
                  // env-config items are reachable by scrolling the card.
                  <div className="space-y-1.5">
                    <span className="text-tiny font-medium text-muted-foreground uppercase tracking-wide">{t("pluginConfigTab.configSectionLabel")}</span>
                    <fieldset disabled={!sourceToken} className="min-w-0">
                      <PluginConfigSchemaForm
                        key={formKey}
                        pluginId={selectedPlugin.id}
                        schema={selectedSchema}
                        values={mergedConfigValues}
                        secretsPresent={secretsPresent}
                        saving={earlierWrite}
                        loading={selectedConfigLoading}
                        loadError={configRead.error}
                        onResetField={(key) => {
                          if (!sourceToken) throw new Error(t("pluginConfigTab.errorLoadConfig"));
                          const property = selectedSchema.properties[key];
                          return property?.type === "string" && property.format === "secret"
                            ? resetPluginSecret(selectedPlugin.id, key, sourceToken) : resetPluginField(selectedPlugin.id, key, sourceToken);
                        }}
                        onSave={async (values) => {
                          if (!sourceToken) throw new Error(t("pluginConfigTab.errorLoadConfig"));
                          setSaving(true);
                          try {
                            const pending = settledRead(selectedPlugin.id, sourceToken);
                            const latest = pending && await pending;
                            const next = latest ? withSchemaDefaults(selectedSchema, latest.config) : values;
                            if (latest) {
                              // Only what the person changed goes on top of the new answer.
                              for (const key of new Set([...Object.keys(values), ...Object.keys(mergedConfigValues)])) {
                                if (settingValuesEqual(values[key], mergedConfigValues[key])) continue;
                                if (values[key] === undefined) delete next[key];
                                else next[key] = values[key];
                              }
                            }
                            const result = await trackConfigWrite(selectedPlugin.id, window.ave.pluginConfig.set(
                              selectedPlugin.id,
                              sourceToken,
                              next,
                            ));
                            if (!result.ok) {
                              throw result.invalidOption ? invalidOptionError(selectedSchema, next, result.invalidOption, locale)
                                : new Error(configWriteError(result.error));
                            }
                            if (formKeyRef.current === formKey) {
                              setSavedConfig(result.config);
                              setEntries(configToEntries(result.config));
                            }
                            showConfigSaved(result);
                            notifySaved();
                          } catch (e) {
                            showBanner("error", errorMessage(e) || t("pluginConfigTab.errorSave"));
                            throw e;
                          } finally {
                            setSaving(false);
                            void refreshPlugins();
                          }
                        }}
                        onSetSecret={async (key, value) => {
                          if (!sourceToken) throw new Error(t("pluginConfigTab.errorLoadConfig"));
                          try {
                            const pending = settledRead(selectedPlugin.id, sourceToken);
                            if (pending) await pending;
                          } catch (error) {
                            showBanner("error", errorMessage(error));
                            throw error;
                          }
                          const result = await trackConfigWrite(selectedPlugin.id, window.ave.pluginConfig.setSecret(
                            selectedPlugin.id,
                            sourceToken,
                            key,
                            value,
                          ));
                          // A secret save may restart the plugin; its card carries the outcome either way.
                          void refreshPlugins();
                          if (!result.ok) {
                            const message = configWriteError(result.error, true);
                            showBanner("error", message);
                            throw new Error(message);
                          }
                          if (formKeyRef.current === formKey) {
                            setSecretsPresent((prev) => ({ ...prev, [key]: value !== "" }));
                          }
                          if (result.restartError !== undefined) showConfigSaved(result);
                          else showBanner("success", value === "" ? t("pluginConfigSchemaForm.secretDeleted") : t("pluginConfigTab.successSaveSecret", { key }));
                          notifySaved();
                        }}
                      />
                    </fieldset>
                  </div>
                ) : (
                  <fieldset disabled={!sourceToken || earlierWrite} className="flex min-w-0 flex-col gap-2">
                    {/* Environment variables section — schema-less plugins use the raw
                        key/value editor. Without an explicit heading the
                        user can't tell what this list represents (missing
                        environment-variable header), so anchor it visually with a label and
                        a hint that values are saved as text. The row
                        list caps at ~5 rows (220px ≈ row height × 5 +
                        gaps) and scrolls beyond that so a plugin with 20
                        env vars doesn't push the Save button off-screen. */}
                    <div className="flex items-baseline justify-between">
                      <p className="text-tiny font-medium text-muted-foreground uppercase tracking-wide">
                        {t("pluginConfigTab.envVarsLabel")}
                      </p>
                      <span className="text-tiny text-muted-foreground">
                        {t("pluginConfigTab.envVarsCount", { count: entries.length })}
                      </span>
                    </div>
                    <ScrollArea className="w-full rounded-md border bg-background/(--opacity-medium) p-2" style={{ maxHeight: 220 }}>
                      <div className="space-y-1.5 pr-2">
                        {entries.length === 0 && (
                          <p className="text-micro text-muted-foreground">
                            {t("pluginConfigTab.noEntriesHint")}
                          </p>
                        )}
                        {entries.map((entry) => (
                          <div key={entry.key} className="flex items-center gap-2">
                            <Input
                              className="font-mono flex-[0_0_30%]"
                              data-settings-transient="true"
                              value={entry.key}
                              readOnly
                            />
                            <Input
                              className="font-mono flex-1"
                              {...(Object.hasOwn(savedConfig, entry.key)
                                ? { "data-setting-id": `pluginConfig.${selectedPlugin.id}.${entry.key}` }
                                : { "data-settings-transient": "true" })}
                              value={entry.value}
                              onChange={(e) => handleUpdateValue(entry.key, e.target.value)}
                            />
                            <Button
                              variant="danger"
                              onClick={() => handleRemoveEntry(entry.key)}
                            >
                              {t("pluginConfigTab.deleteButton")}
                            </Button>
                          </div>
                        ))}
                      </div>
                    </ScrollArea>

                    <Separator />

                    <div className="flex items-center gap-2">
                      <Input
                        className="font-mono flex-[0_0_30%]"
                        data-settings-transient="true"
                        placeholder="key"
                        value={newKey}
                        onChange={(e) => setNewKey(e.target.value)}
                      />
                      <Input
                        className="font-mono flex-1"
                        data-settings-transient="true"
                        placeholder={t("pluginConfigTab.valuePlaceholder")}
                        value={newValue}
                        onChange={(e) => setNewValue(e.target.value)}
                      />
                      <Button onClick={handleAddEntry}>
                        {t("pluginConfigTab.addButton")}
                      </Button>
                    </div>

                    <div className="flex justify-end">
                      <Button onClick={() => void handleSave()} disabled={saving || !sourceToken}>
                        {saving ? t("pluginConfigTab.savingLabel") : t("pluginConfigTab.saveButton")}
                      </Button>
                    </div>
                  </fieldset>
                )}
              </>
            ) : (
              <p className="text-micro text-muted-foreground">{t("pluginConfigTab.selectPluginHint")}</p>
            )}
          </div>
        </div>
      )}
      <SettingsControlActions section="plugin-config-installed" />
      {alerts.failed && <div role="alert" className="text-micro ave-mark-destructive">{t("alerts.loadFailed")} <Button variant="outline" onClick={() => void alerts.refresh()}>{t("alerts.retry")}</Button></div>}
      {/* Performance section — the former standalone plugin-perf tab was
          merged here ("성능만 병합"); it renders as a section below the
          config content and pulls its own perf stats via the api. */}
      {api && (
        <div className="shrink-0 border-t border-border/(--opacity-medium) pt-6">
          <PluginPerfTab api={api} />
        </div>
      )}
      </div>
    </div>
  );
}
