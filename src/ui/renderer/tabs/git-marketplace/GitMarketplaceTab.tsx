import { useInstalledContent, useMarketplaceContentRecovery } from "../../installed-content.js";
import { useAppSettingsControls, useSettingsDocumentRead, useSettingsEditor } from "../../context/SettingsEditorContext.js";
import { EmptyState } from "../../../../components/ui/empty-state.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "../../../../components/ui/badge.js";
import { Button } from "../../../../components/ui/button.js";
import { HoldWhileClosing } from "../../../../components/ui/dialog.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../../components/ui/dropdown-menu.js";
import { Input } from "../../../../components/ui/input.js";
import { Switch } from "../../../../components/ui/switch.js";
import { useTranslation } from "../../../../i18n/react.js";
import { cn } from "../../../../lib/utils.js";
import { errorMessage } from "../../../../shared/error-message.js";
import {
  bootInstallNoticeIsEmpty,
  type AutoUpdatedView,
  type BootInstallNoticeView,
  type CatalogEntryView,
  type CatalogView,
  type GitMarketplaceFailure,
  type PackageKeyView,
  type PackageKind,
  type RevokedPackageView,
  type SourcePreviewView,
  type SourceView,
} from "../../../../shared/git-marketplace.js";
import { useSettingsPersistence } from "../../hooks/use-settings-persistence.js";
import { EnvForcedNotice, useEnvForcedSettings } from "../../components/EnvForcedNotice.js";
import { SettingsPageHeader, SettingsSection } from "../../components/PageShell.js";
import { isIpcErrorResult, type AveApi } from "../../types.js";
import { AddSourceDialog } from "./AddSourceDialog.js";
import { DirectInstallView } from "./DirectInstallView.js";
import { KIND_ORDER, exclusionLabel, kindLabel, needsKeyAgain, originLabel, OTHER_SUBJECT, relativeTime, shortSha, stateLabel, studioErrorText, updateStateLabel } from "./labels.js";
import { MarketplaceProblem } from "./MarketplaceProblem.js";
import { PackageSheet } from "./PackageSheet.js";
import { LocalContentView } from "./LocalContentView.js";
import { LocalPluginPackageSheet, PluginStudioView } from "./PluginStudioView.js";
import { isStudioCaptureErrorCode, type StudioErrorCode, type StudioLocalPreview } from "../../../../shared/plugin-studio.js";
import { SourceBadges, SourcesView } from "./SourcesView.js";
import { UpdatesCard, type AutoUpdateSwitchChange } from "./UpdatesCard.js";
import { onUpdateReview, takeUpdateReview } from "./update-review-request.js";
import { SELECTED_ROW_RAISE } from "../../components/sidebar/SelectionPlate.js";
import { guideAnchor } from "../../onboarding/surface-guides.js";

type View = "browse" | "sources" | "direct" | "studio" | "local";

const SEARCH_DEBOUNCE_MS = 120;

const REVOKED_NOTICE_KEYS = {
  uninstalled: "gitMarketplace.boot.revoked.uninstalled",
  required: "gitMarketplace.boot.revoked.required",
  failed: "gitMarketplace.boot.revoked.failed",
} as const satisfies Record<RevokedPackageView["outcome"], string>;

export interface GitMarketplaceTabProps {
  api: AveApi;
  /** A kind to open on, from another settings tab's "Get more…" link. */
  initialKind?: PackageKind | null;
  onOpenMcpSettings: () => void;
  onOpenPluginSettings?: (pluginId: string) => void;
  /** Where the key of a model provider is entered. */
  onOpenModelSettings?: () => void;
}

function stateTone(entry: CatalogEntryView): string {
  switch (entry.state.state) {
    case "install":
      return "bg-primary text-primary-foreground";
    case "update":
      return "bg-info/(--opacity-soft) text-info";
    case "installed":
    case "unbound":
      return "bg-success/(--opacity-soft) text-success";
    case "requires-app":
    case "installed-elsewhere":
    case "source-removed":
      return "bg-warning/(--opacity-soft) text-warning";
    default:
      return "bg-muted text-muted-foreground";
  }
}

/** A package with an update comes first, then an installed one. */
function listRank(entry: CatalogEntryView): number {
  switch (entry.state.state) {
    case "update":
      return 0;
    case "installed":
    case "unbound":
    case "source-removed":
      return 1;
    default:
      return 2;
  }
}

function PackageCard({ entry, onOpen, onReinstall, onUninstallUnbound, onExport }: { entry: CatalogEntryView; onOpen: () => void;
  onReinstall: (sourceId: string) => void; onUninstallUnbound: () => void; onExport: (projection: boolean) => void }) {
  const { t } = useTranslation();
  const initials = entry.displayName.replace(/[^A-Za-z0-9가-힣]/gu, "").slice(0, 2) || entry.key.kind.slice(0, 2);
  const bound = entry.key.sourceId !== null;
  const unavailable = entry.state.state === "unavailable";
  const { reinstallSourceId } = entry;
  const contentKey = `${entry.key.kind}:${entry.key.name}`;
  const { marketplaceRecoveryPackages, marketplaceRepairPackages } = useInstalledContent();
  const repair = marketplaceRepairPackages?.includes(contentKey);
  // A listed package can also be unavailable without being installed, such as one for another platform.
  const withheld = unavailable && (!bound || marketplaceRecoveryPackages?.includes(contentKey));
  const reinstall = repair && reinstallSourceId !== undefined && (
    <Button size="sm" variant="outline" className="h-6 px-2 text-dense" onClick={() => onReinstall(reinstallSourceId)}>
      {t("gitMarketplace.action.reinstall")}
    </Button>
  );
  return (
    <div
      className="flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-3 text-left"
      data-testid={`git-marketplace:card:${entry.key.sourceId ?? "unbound"}:${entry.key.kind}:${entry.key.name}`}
    >
      <button type="button" className="flex min-w-0 items-start gap-2.5 text-left" onClick={onOpen} disabled={!bound}>
        <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-micro font-semibold uppercase" aria-hidden="true">
          {initials}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body-sm font-medium">{entry.displayName}</span>
          <span className="line-clamp-2 text-dense text-muted-foreground">{entry.description || entry.key.name}</span>
        </span>
      </button>
      {entry.incompatibility && (
        <p className="text-micro text-warning" data-testid="git-marketplace:card:incompatibility">{exclusionLabel(t, entry.incompatibility)}</p>
      )}
      {withheld && (
        <p className="text-micro text-muted-foreground" data-testid="git-marketplace:card:unavailable">
          {t(reinstall && needsKeyAgain(entry.key) ? "gitMarketplace.state.keyAgain" : "gitMarketplace.state.withheld")}
        </p>
      )}
      <div className="mt-auto flex flex-wrap items-center gap-1.5">
        {entry.sourceOrigin && (
          <Badge variant={entry.sourceOrigin === "official" ? "default" : "outline"} className="h-5 max-w-[10rem] truncate px-1.5 text-tiny" title={originLabel(t, entry.sourceOrigin)}>
            {entry.sourceOrigin === "official" ? originLabel(t, "official") : entry.sourceLabel}
          </Badge>
        )}
        <SourceBadges badges={entry.sourceBadges} testId={`git-marketplace:card:${entry.key.sourceId ?? "unbound"}:${entry.key.name}:badge`} />
        {!bound && entry.key.kind === "agent-plugin" && <Badge variant="outline" className="h-5 px-1.5 text-tiny">{t("pluginStudio.createdHere")}</Badge>}
        {!bound && (entry.key.kind === "provider" || entry.key.kind === "messaging-connection") && (
          <Badge variant="outline" className="h-5 px-1.5 text-tiny">{t("gitMarketplace.state.sourceUnverified")}</Badge>
        )}
        <Badge variant="secondary" className="h-5 px-1.5 text-tiny">{kindLabel(t, entry.key.kind)}</Badge>
        {!bound && unavailable && <span className={cn("rounded px-1.5 py-0.5 text-tiny font-medium", stateTone(entry))}>{stateLabel(t, entry.state)}</span>}
        {entry.key.kind === "agent-plugin" && ["installed", "unbound", "update", "installed-elsewhere", "source-removed"].includes(entry.state.state)
          && <DropdownMenu><DropdownMenuTrigger asChild><Button size="sm" variant="outline" className="h-6 px-2 text-dense"
            data-testid={`plugin-studio:export-installed:${entry.key.name}`}>{t("pluginStudio.exportInstalled")}</Button></DropdownMenuTrigger>
            <DropdownMenuContent><DropdownMenuItem onSelect={() => onExport(false)}>{t("pluginStudio.exportPortable")}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onExport(true)}>{t("pluginStudio.exportCompatible")}</DropdownMenuItem></DropdownMenuContent>
          </DropdownMenu>}
        {entry.required ? (
          <span className="ml-auto flex items-center gap-1.5">
            <span className="rounded px-1.5 py-0.5 text-tiny font-medium text-muted-foreground" title={t("gitMarketplace.state.requiredHint")}>
              {t("gitMarketplace.state.required")}
            </span>
            {reinstall}
          </span>
        ) : bound ? (
          <button type="button" onClick={onOpen} className={cn("ml-auto rounded px-1.5 py-0.5 text-tiny font-medium", stateTone(entry))} data-testid="git-marketplace:card:state">
            {stateLabel(t, entry.state)}
          </button>
        ) : (!unavailable || repair || entry.removeAllowed) && (
          <span className="ml-auto flex items-center gap-1.5">
            {reinstall}
            <Button size="sm" variant="outline" className="h-6 px-2 text-dense" onClick={onUninstallUnbound}>
              {t("gitMarketplace.uninstall.button")}
            </Button>
          </span>
        )}
      </div>
    </div>
  );
}

export function GitMarketplaceTab({ api, initialKind = null, onOpenMcpSettings, onOpenPluginSettings, onOpenModelSettings }: GitMarketplaceTabProps) {
  const { t, locale } = useTranslation();
  useAppSettingsControls(["marketplace-maintenance"]);
  const market = api.gitMarketplace;
  const [view, setView] = useState<View>("browse");
  const [sources, setSources] = useState<SourceView[]>([]);
  const [catalog, setCatalog] = useState<CatalogView | null>(null);
  const [failure, setFailure] = useState<GitMarketplaceFailure | null>(null);
  /** A plugin-file action that failed outside the marketplace's codes: its sentence, and the raw text behind *Copy details*. */
  const [actionFailure, setActionFailure] = useState<{ action: "open"; code: StudioErrorCode; details: string } | { action: "export"; name: string; details: string } | null>(null);
  const [kind, setKind] = useState<PackageKind | null>(initialKind);
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [installedOnly, setInstalledOnly] = useState(false);
  const recovery = useMarketplaceContentRecovery();
  const inventoryUnreadable = installedOnly && recovery === "inventory";
  const [updatesOnly, setUpdatesOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [sheet, setSheet] = useState<{ key: PackageKeyView; mode: "detail" | "update" } | null>(null);
  const [localPreview, setLocalPreview] = useState<StudioLocalPreview | null>(null);
  const [addOpen, setAddOpen] = useState<"marketplace" | "direct" | null>(null);
  const [addInput, setAddInput] = useState("");
  /** Why a deep link filled nothing in, for the Add dialog it opened. */
  const [addRefusal, setAddRefusal] = useState<GitMarketplaceFailure | null>(null);
  /** The source *Show <id>* opened the Sources view on (§18.8); dropped when the view changes. */
  const [shownSource, setShownSource] = useState<string | null>(null);
  useEffect(() => {
    if (view !== "sources") setShownSource(null);
  }, [view]);
  const [notice, setNotice] = useState<BootInstallNoticeView | null>(null);
  /** The notice's automatic update whose *What changed* is open. */
  const [expandedNotice, setExpandedNotice] = useState<string | null>(null);
  const [updateCheckEnabled, setUpdateCheckEnabled] = useState(true);
  const [offlineCacheEnabled, setOfflineCacheEnabled] = useState(true);
  // A switch flipped before the saved value arrives would write a guess.
  const [flagsLoaded, setFlagsLoaded] = useState(false);
  const [flagsFailure, setFlagsFailure] = useState<string | null>(null);
  /** Why the last switch was not saved, as the raw text behind *Copy details*. */
  const { error: flagSaveFailure, saving: flagSaving, persist: persistFlagChange } = useSettingsPersistence();
  const envForcedPaths = useEnvForcedSettings(api);
  const syncedOnce = useRef(false);

  useEffect(() => setKind(initialKind), [initialKind]);

  const loadSources = useCallback(async () => {
    const result = await market.listSources();
    if (result.ok) setSources(result.value);
    else setFailure(result);
    return result.ok ? result.value : null;
  }, [market]);

  const search = query.trim();
  const previousSearch = useRef(search);
  const catalogRequestRef = useRef(0);
  const readCatalog = useCallback(async () => {
    const request = ++catalogRequestRef.current;
    const result = await market.listCatalog({
      ...(sourceId ? { sourceId } : {}),
      ...(search ? { query: search } : {}),
      ...(installedOnly ? { installedOnly } : {}),
    });
    if (request !== catalogRequestRef.current) return;
    if (result.ok) {
      setCatalog(result.value);
      setFailure(null);
    } else {
      setFailure(result);
    }
  }, [market, sourceId, search, installedOnly]);

  // Events and completed mutations refresh immediately with the current filters, even during a search.
  const loadCatalogRef = useRef(readCatalog);
  const loadCatalog = useCallback(() => loadCatalogRef.current(), []);
  useEffect(() => {
    loadCatalogRef.current = readCatalog;
    const typing = search !== "" && previousSearch.current !== search;
    previousSearch.current = search;
    if (!typing) {
      void readCatalog();
      return;
    }
    // Discard older answers now. An immediate refresh also supersedes this timer.
    const request = ++catalogRequestRef.current;
    const timer = window.setTimeout(() => {
      if (request === catalogRequestRef.current) void readCatalog();
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [readCatalog, search]);

  useEffect(() => {
    void loadSources().then((list) => {
      // First open: a shown source that never synced has nothing to list yet.
      if (!list || syncedOnce.current) return;
      syncedOnce.current = true;
      if (list.some((source) => source.enabled && source.status.state === "never-synced")) void market.refreshSources();
    });
    const offCatalog = market.onCatalogChanged(() => {
      void loadSources();
      void loadCatalog();
    });
    const offSync = market.onSyncProgress(() => void loadSources());
    const offRecovery = api.installedContent?.onChanged(() => void loadCatalog());
    return () => {
      offCatalog();
      offSync();
      offRecovery?.();
    };
  }, [api.installedContent, market, loadSources, loadCatalog]);

  // A deep link opens the confirming UI only: the package sheet or the Add dialog.
  useEffect(() => {
    const take = () =>
      void market.takeDeepLink().then((result) => {
        if (!result.ok) {
          setFailure(result);
          return;
        }
        const link = result.value;
        if (!link) return;
        if (link.action === "add") {
          setAddRefusal(null);
          setAddInput(link.url);
          setAddOpen("marketplace");
        } else if (link.action === "add-refused") {
          // A link may not choose a folder (§18.3 #7): the dialog opens empty and says why.
          setAddInput("");
          setAddRefusal({ code: "SOURCE_URL_REJECTED", message: "a deep link named a folder", detail: { reason: link.reason } });
          setAddOpen("marketplace");
        } else {
          setView("browse");
          setSheet({ key: link.key, mode: "detail" });
        }
      });
    take();
    return market.onDeepLink(take);
  }, [market]);

  // The update pill asks for a review: an update installs only through it (design §15.6). An update already applied that
  // needs the user is answered in the Updates card instead.
  useEffect(() => {
    const take = () => {
      const request = takeUpdateReview();
      if (!request) return;
      if (request.kind === "install-direct") {
        setAddOpen("direct");
        return;
      }
      if (request.kind === "updates") {
        showUpdates();
        return;
      }
      setView("browse");
      if (request.kind === "package") {
        setSheet({ key: request.key, mode: "update" });
      } else {
        // Every installed package the request names, whatever the list was filtered to, so none of them is hidden.
        setSheet(null);
        setKind(request.packageKind ?? null);
        setSourceId(null);
        setQuery("");
        setInstalledOnly(true);
        setUpdatesOnly(false);
      }
    };
    take();
    return onUpdateReview(take);
  }, []);

  // What the boot-install step did, until dismissed (design §15.1).
  useEffect(() => {
    const read = () => void market.bootInstallNotice().then((result) => setNotice(result.ok ? result.value : null));
    read();
    return market.onBootInstallsApplied(read);
  }, [market]);

  const dismissNotice = async () => {
    const result = await market.dismissBootInstallNotice();
    if (result.ok) setNotice(null);
    else setFailure(result);
  };

  const uninstallFromNotice = async (key: PackageKeyView) => {
    const result = await market.uninstall({ ...key, ...(key.kind === "mcp" ? { removeData: false } : {}) });
    if (!result.ok) {
      setFailure(result);
      return;
    }
    setNotice((current) => {
      if (!current) return current;
      const forYou = current.forYou.filter((item) => !(item.sourceId === key.sourceId && item.kind === key.kind && item.name === key.name));
      const next = { ...current, forYou };
      return bootInstallNoticeIsEmpty(next) ? null : next;
    });
    void loadCatalog();
  };

  const readSettings = useSettingsDocumentRead(() => api.getSettings());
  const editorSettings = useSettingsEditor()?.settings;
  useEffect(() => {
    let active = true;
    void (editorSettings ? Promise.resolve(editorSettings) : readSettings()).then(
      (settings) => {
        if (!active) return;
        setUpdateCheckEnabled(settings.marketplace?.updateCheckEnabled !== false);
        setOfflineCacheEnabled(settings.marketplace?.offlineCacheEnabled !== false);
        setFlagsLoaded(true);
        setFlagsFailure(null);
      },
      // The switches stay disabled, since their state is unknown; the failure says why.
      (error: unknown) => { if (active) setFlagsFailure(errorMessage(error)); },
    );
    return () => { active = false; };
  }, [readSettings, editorSettings]);

  /** Save an automatic-update switch (§18.9) through the settings channel. A source's or package's switch rewrites its whole
   * map, read fresh, so a switch set back to the default is removed rather than kept. */
  const persistAutoUpdate = async (change: AutoUpdateSwitchChange): Promise<string | null> => {
    let patch: { autoUpdate?: boolean; autoUpdateSources?: Record<string, "on" | "off">; autoUpdatePackages?: Record<string, "on" | "off"> };
    if (change.scope === "global") {
      patch = { autoUpdate: change.value };
    } else {
      let current: Record<string, "on" | "off">;
      try {
        const marketplace = (await api.getSettings()).marketplace;
        current = { ...((change.scope === "source" ? marketplace?.autoUpdateSources : marketplace?.autoUpdatePackages) ?? {}) };
      } catch (error) {
        return errorMessage(error);
      }
      const key = change.scope === "source" ? change.id : change.key;
      if (change.value === null) delete current[key];
      else current[key] = change.value;
      patch = change.scope === "source" ? { autoUpdateSources: current } : { autoUpdatePackages: current };
    }
    const result = await api.updateSettings({ marketplace: patch });
    if (isIpcErrorResult(result)) return result.message === undefined ? result.error : `${result.error}\n${result.message}`;
    return null;
  };

  /** Bring the Updates card into view (Settings → Marketplace → Maintenance). */
  const showUpdates = () => {
    document.querySelector('[data-settings-section="marketplace-maintenance"]')?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  /** *Review* on an update the organization applied with components waiting: where those components are approved. */
  const reviewApplied = (item: AutoUpdatedView) => {
    if (item.key.kind === "plugin" && onOpenPluginSettings) onOpenPluginSettings(item.key.name);
    else showUpdates();
  };

  const persistFlag = async (patch: { updateCheckEnabled?: boolean; offlineCacheEnabled?: boolean }) => {
    const previous = { updateCheckEnabled, offlineCacheEnabled };
    await persistFlagChange(() => api.updateSettings({ marketplace: patch }), {
      rollback: () => {
        if (patch.updateCheckEnabled !== undefined) setUpdateCheckEnabled(previous.updateCheckEnabled);
        if (patch.offlineCacheEnabled !== undefined) setOfflineCacheEnabled(previous.offlineCacheEnabled);
      },
    });
  };

  const updateCount = useMemo(() => (catalog?.entries ?? []).filter((entry) => entry.state.state === "update").length, [catalog]);
  const entries = useMemo(
    () => (catalog?.entries ?? [])
      .filter((entry) => updatesOnly ? entry.state.state === "update" : kind === null || entry.key.kind === kind)
      .sort((a, b) => listRank(a) - listRank(b)),
    [catalog, kind, updatesOnly],
  );
  const shownSources = sources.filter((source) => source.enabled);
  const total = catalog ? Object.values(catalog.counts).reduce((sum, count) => sum + count, 0) : 0;

  const uninstallUnbound = async (entry: CatalogEntryView) => {
    const result = await market.uninstall({ ...entry.key, ...(entry.key.kind === "mcp" ? { removeData: false } : {}) });
    // A reload that succeeds clears the shown failure, so the refusal is set after it.
    await loadCatalog();
    if (!result.ok) setFailure(result);
  };

  /** An add the dialog still shows finished: close it and, for a single package, open the package. */
  const onAdded = (source: SourceView, preview: SourcePreviewView) => {
    setAddOpen(null);
    if (preview.type === "package") {
      setSheet({ key: { sourceId: source.id, kind: preview.kind, name: preview.name }, mode: "detail" });
    }
  };

  const openLocalFile = async () => {
    setActionFailure(null);
    const result = await api.pluginStudio.previewInstallFromFile();
    if (result.ok && result.value) setLocalPreview(result.value);
    else if (!result.ok) setActionFailure({
      action: "open",
      code: result.code,
      details: isStudioCaptureErrorCode(result.code) ? "" : `${result.code}\n${result.message}`,
    });
  };
  const captureFailureText = actionFailure?.action === "open" && isStudioCaptureErrorCode(actionFailure.code)
    ? studioErrorText(t, actionFailure.code)
    : undefined;
  const exportInstalled = async (name: string, projection: boolean) => {
    setActionFailure(null);
    const result = await api.pluginStudio.exportInstalled(name, projection);
    if (!result.ok) setActionFailure({ action: "export", name, details: `${result.code}\n${result.message}` });
  };

  return (
    <div className="space-y-2" data-testid="git-marketplace">
      <SettingsPageHeader title={t("gitMarketplace.title")} description={t("gitMarketplace.description")} />

      <SettingsSection
        data-settings-section="marketplace-inventory"
        title={view === "sources" ? t("gitMarketplace.sources.title") : view === "direct" ? t("gitMarketplace.direct.title") : view === "studio" ? t("pluginStudio.title") : view === "local" ? t("pluginStudio.localDevelopment") : undefined}
      >
        <div className="flex flex-wrap items-center gap-2">
          {view === "browse" ? (
            <p className="mr-auto text-micro text-muted-foreground" data-testid="git-marketplace:summary">
              {t("gitMarketplace.summary", { count: total, sources: catalog?.sourceCount ?? 0 })}
              {catalog?.syncedAt ? ` · ${t("gitMarketplace.synced", { time: relativeTime(catalog.syncedAt, locale) })}` : ""}
            </p>
          ) : (
            <Button size="sm" variant="ghost" className="mr-auto" onClick={() => setView("browse")}>
              ← {t("gitMarketplace.backToBrowse")}
            </Button>
          )}
          <Button size="sm" variant={view === "sources" ? "secondary" : "outline"} onClick={() => setView(view === "sources" ? "browse" : "sources")} data-testid="git-marketplace:open-sources">
            {t("gitMarketplace.sources.title")}
          </Button>
          <Button size="sm" variant={view === "local" ? "secondary" : "outline"} onClick={() => setView("local")}>{t("pluginStudio.localDevelopment")}</Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" data-testid="git-marketplace:add-menu">{t("gitMarketplace.addMenu")}</Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setAddOpen("marketplace")}>{t("gitMarketplace.addMarketplace")}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setAddOpen("direct")}>{t("gitMarketplace.addFromGit")}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setView("direct")}>{t("gitMarketplace.addMcp")}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setView("studio")}>{t("pluginStudio.createTitle")}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void openLocalFile()}>{t("pluginStudio.installFile")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {failure && <MarketplaceProblem failure={failure} subject={OTHER_SUBJECT} className="mt-2" testId="git-marketplace:error" />}
        {actionFailure && (
          <MarketplaceProblem
            tone="error"
            text={actionFailure.action === "export" ? t("gitMarketplace.local.exportFailed", { name: actionFailure.name })
              : captureFailureText ?? t("gitMarketplace.local.openFailed")}
            details={captureFailureText ?? actionFailure.details}
            className="mt-2"
            testId="git-marketplace:action-error"
          />
        )}

        {view === "browse" && notice && (
          <div className="mt-3 space-y-2 rounded-md border border-info/(--opacity-medium) bg-info/(--opacity-soft) px-3 py-2 text-micro" data-testid="git-marketplace:boot-notice">
            <div className="flex items-start justify-between gap-2">
              {/* The start-up sections are the boot pass's; revocations and automatic updates also arrive later, so alone they get a title that names no time. */}
              <p className="font-medium" data-testid="git-marketplace:boot-notice:title">
                {notice.forYou.length + notice.required.length + notice.unmanaged.length + notice.lostGrants.length > 0
                  ? t("gitMarketplace.boot.title")
                  : t("gitMarketplace.boot.titleChanges")}
              </p>
              <Button size="sm" variant="ghost" className="h-6 px-2 text-micro" onClick={() => void dismissNotice()} data-testid="git-marketplace:boot-notice:dismiss">
                {t("gitMarketplace.boot.dismiss")}
              </Button>
            </div>
            {notice.forYou.length > 0 && (
              <div className="space-y-1">
                <p className="text-muted-foreground">{t("gitMarketplace.boot.forYou")}</p>
                <ul className="space-y-1">
                  {notice.forYou.map((key) => (
                    <li key={`${key.sourceId}:${key.kind}:${key.name}`} className="flex items-center gap-2">
                      <span>{kindLabel(t, key.kind)} · <span className="font-mono">{key.name}</span></span>
                      <Button size="sm" variant="outline" className="ml-auto h-6 px-2 text-dense" onClick={() => void uninstallFromNotice(key)} data-testid={`git-marketplace:boot-notice:uninstall:${key.kind}:${key.name}`}>
                        {t("gitMarketplace.uninstall.button")}
                      </Button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {notice.required.length > 0 && (
              <div className="space-y-1">
                <p className="text-muted-foreground">{t("gitMarketplace.state.required")}</p>
                <ul className="space-y-0.5">
                  {notice.required.map((key) => (
                    <li key={`${key.sourceId}:${key.kind}:${key.name}`}>{kindLabel(t, key.kind)} · <span className="font-mono">{key.name}</span></li>
                  ))}
                </ul>
              </div>
            )}
            {notice.unmanaged.length > 0 && (
              <ul className="space-y-0.5" data-testid="git-marketplace:boot-notice:unmanaged">
                {notice.unmanaged.map((name) => (
                  <li key={name}>{t("gitMarketplace.boot.unmanaged", { name })}</li>
                ))}
              </ul>
            )}
            {notice.lostGrants.length > 0 && (
              <ul className="space-y-0.5" data-testid="git-marketplace:boot-notice:lost-grants">
                {notice.lostGrants.map((item) => (
                  <li key={item.plugin}>{t("gitMarketplace.boot.lostGrant", { name: item.plugin, keys: item.keys.join(", ") })}</li>
                ))}
              </ul>
            )}
            {notice.autoUpdated.length > 0 && (
              <div className="space-y-1" data-testid="git-marketplace:boot-notice:auto-updated">
                <p className="text-muted-foreground">{t("gitMarketplace.boot.autoUpdated")}</p>
                <ul className="space-y-1">
                  {notice.autoUpdated.map((item) => {
                    const id = `${item.key.sourceId}:${item.key.kind}:${item.key.name}`;
                    return (
                      <li key={id} className="space-y-0.5" data-testid={`git-marketplace:boot-notice:auto-updated:${id}`}>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="min-w-0 flex-1">
                            {item.required ? t("gitMarketplace.boot.autoUpdatedRequired", { name: item.displayName }) : item.displayName}
                            {" · "}<span className="font-mono">{item.from} → {item.to}</span>
                            {item.state !== "applied" && <> · {updateStateLabel(t, item.state)}</>}
                          </span>
                          <Button size="sm" variant="ghost" className="h-6 px-2 text-dense" onClick={() => setExpandedNotice((current) => (current === id ? null : id))} data-testid="git-marketplace:boot-notice:what-changed">
                            {t("gitMarketplace.updates.whatChanged")}
                          </Button>
                          {item.state === "approval-pending" && (
                            <Button size="sm" variant="outline" className="h-6 px-2 text-dense" onClick={() => reviewApplied(item)} data-testid="git-marketplace:boot-notice:review">
                              {t("gitMarketplace.updates.review")}
                            </Button>
                          )}
                        </div>
                        {expandedNotice === id && (
                          <p className="text-muted-foreground" data-testid="git-marketplace:boot-notice:commit-range">
                            {t("gitMarketplace.review.commitRange", { from: item.commitRange.from ? shortSha(item.commitRange.from) : "—", to: item.commitRange.to ? shortSha(item.commitRange.to) : "—" })}
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {notice.revoked.length > 0 && (
              <ul className="space-y-0.5" data-testid="git-marketplace:boot-notice:revoked">
                {notice.revoked.map((item) => (
                  <li key={`${item.key.sourceId}:${item.key.kind}:${item.key.name}`}>
                    {t(REVOKED_NOTICE_KEYS[item.outcome], {
                      source: item.key.sourceId,
                      name: item.key.name,
                      version: item.version,
                      reason: item.reason,
                      message: item.message ?? "",
                    })}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {view === "browse" && (
          <div className="mt-3 space-y-3">
            <Input
              data-settings-transient="catalog-search-query"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("gitMarketplace.searchPlaceholder")}
              aria-label={t("gitMarketplace.searchPlaceholder")}
              data-testid="git-marketplace:search"
              {...guideAnchor("marketplace-search")}
            />
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("gitMarketplace.sourceFilterLabel")}>
              {[null, ...shownSources.map((source) => source.id)].map((id) => {
                const source = id === null ? null : shownSources.find((item) => item.id === id) ?? null;
                return (
                  <button
                    key={id ?? "all"}
                    type="button"
                    aria-pressed={sourceId === id}
                    onClick={() => setSourceId(id)}
                    className={cn("rounded-full border px-2.5 py-0.5 text-micro", sourceId === id ? `border-transparent ${SELECTED_ROW_RAISE} text-foreground` : "text-muted-foreground hover:text-foreground")}
                  >
                    {source === null ? t("gitMarketplace.allSources") : source.origin === "official" ? originLabel(t, "official") : source.label}
                  </button>
                );
              })}
            </div>
            {/* The kinds wrap among themselves; Updates and Installed stay at the strip's end instead of wrapping alone onto a row. */}
            <div className="flex items-start gap-1 border-b pb-1" role="tablist" aria-label={t("gitMarketplace.kindTabsLabel")}>
              <div className="flex min-w-0 flex-1 flex-wrap gap-1">
              {[null, ...KIND_ORDER].map((item) => (
                <button
                  key={item ?? "all"}
                  type="button"
                  role="tab"
                  aria-selected={kind === item && !installedOnly && !updatesOnly}
                  onClick={() => {
                    setKind(item);
                    setInstalledOnly(false);
                    setUpdatesOnly(false);
                  }}
                  className={cn("rounded-md px-2.5 py-1 text-micro", kind === item && !installedOnly && !updatesOnly ? `${SELECTED_ROW_RAISE} font-medium text-foreground` : "text-muted-foreground hover:bg-muted/(--opacity-half) hover:text-foreground")}
                  data-testid={`git-marketplace:kind:${item ?? "all"}`}
                >
                  {item === null ? t("gitMarketplace.kindAll") : kindLabel(t, item)} <span className="text-muted-foreground">{item === null ? total : catalog?.counts[item] ?? 0}</span>
                </button>
              ))}
              </div>
              {(updateCount > 0 || updatesOnly) && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={updatesOnly}
                  onClick={() => {
                    setUpdatesOnly(true);
                    setInstalledOnly(false);
                    setKind(null);
                  }}
                  className={cn("shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-micro text-info", updatesOnly ? `${SELECTED_ROW_RAISE} font-medium` : "hover:bg-muted/(--opacity-half)")}
                  data-testid="git-marketplace:updates-tab"
                >
                  {t("gitMarketplace.updatesTab")} {updateCount}
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={installedOnly}
                onClick={() => {
                  setInstalledOnly(true);
                  setUpdatesOnly(false);
                  setKind(null);
                }}
                className={cn("shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-micro", installedOnly ? `${SELECTED_ROW_RAISE} font-medium text-foreground` : "text-muted-foreground hover:bg-muted/(--opacity-half) hover:text-foreground")}
                data-testid="git-marketplace:installed"
                {...guideAnchor("marketplace-installed")}
              >
                {t("gitMarketplace.installedTab")}
              </button>
            </div>
            {inventoryUnreadable && (
              <p role="alert" className="text-micro text-destructive" data-testid="git-marketplace:inventory-unreadable">
                {t("gitMarketplace.installedListUnreadable")}
              </p>
            )}
            {catalog === null ? (
              <p className="text-micro text-muted-foreground">{t("gitMarketplace.loading")}</p>
            ) : entries.length === 0 ? (
              !inventoryUnreadable && <EmptyState align="center" className="px-0 py-6" data-testid="git-marketplace:empty"
                title={sources.some((source) => source.status.state === "never-synced" || source.status.state === "syncing") ? t("gitMarketplace.emptySyncing")
                  : updatesOnly ? t("gitMarketplace.updates.none") : t("gitMarketplace.empty")} />
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-2" data-testid="git-marketplace:cards">
                {entries.map((entry) => (
                  <PackageCard
                    key={`${entry.key.sourceId ?? "unbound"}:${entry.key.kind}:${entry.key.name}`}
                    entry={entry}
                    onOpen={() => entry.key.sourceId !== null && setSheet({ key: { ...entry.key, sourceId: entry.key.sourceId }, mode: entry.state.state === "update" ? "update" : "detail" })}
                    onReinstall={(sourceId) => setSheet({ key: { ...entry.key, sourceId }, mode: "detail" })}
                    onUninstallUnbound={() => void uninstallUnbound(entry)}
                    onExport={(projection) => void exportInstalled(entry.key.name, projection)}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {view === "sources" && (
          <div className="mt-3">
            <SourcesView
              api={market}
              sources={sources}
              onChanged={() => {
                void loadSources();
                void loadCatalog();
              }}
              onAdd={() => setAddOpen("marketplace")}
              highlightId={shownSource}
            />
          </div>
        )}

        {view === "direct" && (
          <div className="mt-3">
            <DirectInstallView
              api={api}
              onGitAddress={() => setAddOpen("direct")}
              onOpenMcpSettings={onOpenMcpSettings}
              onInstalled={() => void loadCatalog()}
            />
          </div>
        )}
        {view === "local" && <LocalContentView api={api.pluginStudio} setContributionTrust={api.setPluginContributionTrust} subscribe={api.onPersonaPromptsUpdated} />}
        {view === "studio" && <PluginStudioView api={api.pluginStudio} onInstalled={() => void loadCatalog()} />}
      </SettingsSection>

      <HoldWhileClosing>{localPreview && <LocalPluginPackageSheet api={api.pluginStudio} preview={localPreview} onClose={() => setLocalPreview(null)} onInstalled={() => void loadCatalog()} />}</HoldWhileClosing>

      <SettingsSection data-settings-section="marketplace-maintenance" title={t("gitMarketplace.maintenance.title")} description={t("gitMarketplace.maintenance.description")}>
        <UpdatesCard
          api={market}
          onReview={(key) => {
            setView("browse");
            setSheet({ key, mode: "update" });
          }}
          onShowSources={() => setView("sources")}
          onSwitch={persistAutoUpdate}
          onOpenPackage={(key) => {
            setView("browse");
            setSheet({ key, mode: "detail" });
          }}
          {...(onOpenPluginSettings ? { onOpenPluginSettings } : {})}
        />
        {flagsFailure !== null && (
          <MarketplaceProblem failure={{ code: "unavailable", message: flagsFailure }} subject={OTHER_SUBJECT} className="mt-4" testId="git-marketplace:maintenance:error" />
        )}
        {flagSaveFailure !== null && (
          <MarketplaceProblem tone="error" text={t("gitMarketplace.maintenance.saveFailed")} details={flagSaveFailure} className="mt-4" testId="git-marketplace:maintenance:save-error" />
        )}
        <div data-setting-row="marketplace.updateCheckEnabled" className="mt-4 flex items-center justify-between gap-4">
          <span className="text-body-sm font-medium">{t("gitMarketplace.maintenance.updateCheck")}</span>
          <Switch
            data-setting-id="marketplace.updateCheckEnabled"
            checked={updateCheckEnabled}
            disabled={!flagsLoaded || flagSaving}
            aria-label={t("gitMarketplace.maintenance.updateCheck")}
            data-testid="git-marketplace:update-check"
            onCheckedChange={(checked) => {
              setUpdateCheckEnabled(checked);
              void persistFlag({ updateCheckEnabled: checked });
            }}
          />
        </div>
        <p data-setting-row="marketplace.updateCheckEnabled" className="mt-1 text-micro text-muted-foreground" data-testid="git-marketplace:update-check:help">{t("gitMarketplace.maintenance.updateCheckHelp")}</p>
        <EnvForcedNotice
          settingsPath="marketplace.updateCheckEnabled"
          forcedPaths={envForcedPaths}
          messageKey="gitMarketplace.maintenance.updateCheckEnvForced"
          testId="git-marketplace:update-check:forced"
          className="mt-1"
        />
        <div data-setting-row="marketplace.offlineCacheEnabled" className="mt-3 flex items-center justify-between gap-4">
          <span className="text-body-sm font-medium">{t("gitMarketplace.maintenance.offlineCache")}</span>
          <Switch
            data-setting-id="marketplace.offlineCacheEnabled"
            checked={offlineCacheEnabled}
            disabled={!flagsLoaded || flagSaving}
            aria-label={t("gitMarketplace.maintenance.offlineCache")}
            data-testid="git-marketplace:offline-cache"
            onCheckedChange={(checked) => {
              setOfflineCacheEnabled(checked);
              void persistFlag({ offlineCacheEnabled: checked });
            }}
          />
        </div>
        <p data-setting-row="marketplace.offlineCacheEnabled" className="mt-1 text-micro text-muted-foreground" data-testid="git-marketplace:offline-cache:help">{t("gitMarketplace.maintenance.offlineCacheHelp")}</p>
        <EnvForcedNotice
          settingsPath="marketplace.offlineCacheEnabled"
          forcedPaths={envForcedPaths}
          messageKey="gitMarketplace.maintenance.offlineCacheEnvForced"
          testId="git-marketplace:offline-cache:forced"
          className="mt-1"
        />
      </SettingsSection>

      <AddSourceDialog
        api={api}
        open={addOpen !== null}
        direct={addOpen === "direct"}
        initialInput={addInput}
        initialFailure={addRefusal}
        onClose={() => {
          setAddOpen(null);
          setAddInput("");
          setAddRefusal(null);
        }}
        onCommitted={() => {
          void loadSources();
          void loadCatalog();
        }}
        onAdded={(source, preview) => {
          setAddInput("");
          setAddRefusal(null);
          onAdded(source, preview);
        }}
        onShowSource={(id) => {
          setAddOpen(null);
          setAddInput("");
          setAddRefusal(null);
          setView("sources");
          setShownSource(id);
        }}
      />
      <HoldWhileClosing>{sheet && (
        <PackageSheet
          api={market}
          alertsApi={api}
          onOpenPluginSettings={onOpenPluginSettings}
          onOpenModelSettings={onOpenModelSettings}
          target={sheet}
          source={sources.find((source) => source.id === sheet.key.sourceId) ?? null}
          onClose={() => setSheet(null)}
          onChanged={() => {
            void loadCatalog();
            void loadSources();
          }}
          onAutoUpdateSwitch={persistAutoUpdate}
        />
      )}</HoldWhileClosing>
    </div>
  );
}
