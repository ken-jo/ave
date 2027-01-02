/** Install exactly the reviewed plan; plan ids are single-use and expire. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "../../../../components/ui/badge.js";
import { Button } from "../../../../components/ui/button.js";
import { Checkbox } from "../../../../components/ui/checkbox.js";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.js";
import { useTranslation } from "../../../../i18n/react.js";
import { useInstalledContent } from "../../installed-content.js";
import { cn } from "../../../../lib/utils.js";
import { scrubDiagnosticSecrets } from "../../../../shared/dlp.js";
import type {
  AuthorityView,
  CatalogEntryView,
  ComponentConsent,
  GitMarketplaceApi,
  GitMarketplaceFailure,
  InstallPlanView,
  InstallProgressView,
  InstallResultView,
  PackageDetailView,
  PackageKeyView,
  RungView,
  SourceView,
  SourceWarning,
  UpdatePlanView,
} from "../../../../shared/git-marketplace.js";
import { hookRunLine, packagePathForDisplay, serverRunLine } from "../../../../shared/git-marketplace.js";
import { hookEventLabel, hookNameByEvent } from "../../utils/hook-event-label.js";
import { BackgroundWorkList } from "../../components/BackgroundWorkList.js";
import type { PluginBackgroundWork } from "../../../../shared/plugin-background-work.js";
import { ComponentStartNotice } from "./ComponentStartNotice.js";
import { MarketplaceProblem } from "./MarketplaceProblem.js";
import { actionLabel, allowableWarning, exclusionLabel, kindLabel, needsKeyAgain, originLabel, OTHER_SUBJECT, relativeTime, shortSha, sourceSubject, stateLabel } from "./labels.js";
import { McpConsentLine, McpInstallReview, McpRunSentence } from "./McpInstallReview.js";
import { ReviewSection } from "./ReviewSection.js";
import { componentInventory } from "../../../../marketplace/app/component-delta.js";
import type { AgentPluginComponents } from "../../../../marketplace/catalog/types.js";

import type { AveApi } from "../../types.js";
import { InstalledPluginAlerts } from "./InstalledPluginAlerts.js";
import { UpdateConsentReview, updateConsents } from "./UpdateReview.js";
import { PackageAutoUpdate, type AutoUpdateSwitchChange } from "./UpdatesCard.js";

type Stage =
  | { stage: "detail" }
  | { stage: "review"; plan: InstallPlanView | UpdatePlanView }
  | { stage: "installing"; plan: InstallPlanView | UpdatePlanView; progress: InstallProgressView | null }
  | { stage: "done"; result: InstallResultView; keyAgain: boolean }
  | { stage: "failed"; failure: GitMarketplaceFailure; plan: InstallPlanView | UpdatePlanView | null };

export interface PackageSheetProps {
  api: GitMarketplaceApi;
  alertsApi?: AveApi;
  onOpenPluginSettings?: (pluginId: string) => void;
  onOpenModelSettings?: () => void;
  target: { key: PackageKeyView; mode: "detail" | "update" } | null;
  /** The target's source as Sources lists it, so a failure names only what its row offers; null when it is not listed. */
  source: SourceView | null;
  onClose: () => void;
  /** Something was installed or removed: the catalog should be read again. */
  onChanged: () => void;
  /** Save an installed package's automatic-update switch (§18.9); the sheet shows it for an installed package. */
  onAutoUpdateSwitch: (change: AutoUpdateSwitchChange) => Promise<string | null>;
}

type PlanOptions = { update?: boolean; version?: string; switchSource?: boolean };

/** Installed states of a row whose package is installed from that row's key. */
const INSTALLED_HERE: ReadonlySet<CatalogEntryView["state"]["state"]> = new Set(["installed", "update", "source-removed"]);

function sameKey(a: Pick<CatalogEntryView["key"], "sourceId" | "kind" | "name">, b: PackageKeyView): boolean {
  return a.sourceId === b.sourceId && a.kind === b.kind && a.name === b.name;
}

function isUpdatePlan(plan: InstallPlanView | UpdatePlanView): plan is UpdatePlanView {
  return "commitRange" in plan;
}

function Sha({ commit }: { commit: string }) {
  const { t } = useTranslation();
  return (
    <span className="inline-flex items-center gap-1">
      <code className="font-mono text-micro" title={commit}>{shortSha(commit)}</code>
      <button
        type="button"
        className="text-dense text-muted-foreground underline-offset-2 hover:underline"
        onClick={() => void navigator.clipboard?.writeText(commit)}
        aria-label={t("gitMarketplace.copyCommitLabel", { commit })}
      >
        {t("gitMarketplace.copy")}
      </button>
    </span>
  );
}

/** The permissions the background work list above does not already show. */
function beyondBackgroundWork(authority: AuthorityView, work: PluginBackgroundWork): AuthorityView {
  const shown = new Set([...(work.llm ? ["background:call-llm"] : []), ...(work.workers ? ["background:spawn-worker"] : [])]);
  return {
    ...authority,
    networkHosts: authority.networkHosts.filter((host) => !work.networkHosts.includes(host)),
    capabilities: authority.capabilities.filter((capability) => !shown.has(capability)),
  };
}

const hasAuthority = (authority: AuthorityView) => Object.values(authority).some((rows) => rows.length > 0);

function AuthorityList({ authority, sign }: { authority: AuthorityView; sign?: "+" | "-" }) {
  const { t } = useTranslation();
  const rows: string[] = [
    ...authority.networkHosts.map((host) => t("gitMarketplace.authority.network", { host })),
    ...authority.filesystem.map((grant) => t("gitMarketplace.authority.filesystem", { grant: `${grant.access}: ${grant.target} — ${grant.why}` })),
    ...authority.secrets.map((secret) => t("gitMarketplace.authority.secret", { secret })),
    ...authority.capabilities.map((capability) => t("gitMarketplace.authority.capability", { capability })),
    ...authority.pluginAccess.map((plugin) => t("gitMarketplace.authority.pluginAccess", { plugin })),
    ...authority.dependencies.map((dependency) => t("gitMarketplace.authority.dependency", { dependency })),
  ];
  if (rows.length === 0 && !sign) return <p className="text-muted-foreground">{t("gitMarketplace.authority.none")}</p>;
  return (
    <ul className="space-y-0.5">
      {rows.map((row) => (
        <li key={`${sign ?? ""}${row}`} className={cn(sign === "+" && "ave-mark-warning", sign === "-" && "text-muted-foreground line-through")}>
          {sign ? `${sign} ` : ""}
          {row}
        </li>
      ))}
    </ul>
  );
}

function RungList({ rungs }: { rungs: RungView[] }) {
  const { t } = useTranslation();
  return (
    <ol className="space-y-0.5">
      {rungs.map((rung, index) => (
        <li key={rung.rung} className={cn(!rung.declared && "text-muted-foreground")}>
          {index + 1}. {rung.rung === "release" ? t("gitMarketplace.rung.release") : rung.rung === "archive" ? t("gitMarketplace.rung.archive") : rung.rung === "folder" ? t("gitMarketplace.rung.folder") : t("gitMarketplace.rung.tree")}
          {" · "}
          {!rung.declared
            ? t("gitMarketplace.rung.notDeclared")
            : rung.rung !== "tree" && rung.rung !== "folder" && !rung.pinned
              ? t("gitMarketplace.rung.notPinned")
              : rung.detail ?? t("gitMarketplace.rung.declared")}
          {rung.declared && rung.unencrypted && (
            <span className="ave-mark-warning" data-testid={`git-marketplace:rung:${rung.rung}:unencrypted`}>{` · ${t("gitMarketplace.rung.unencrypted")}`}</span>
          )}
        </li>
      ))}
    </ol>
  );
}

/** One component as the lists name it: its kind and its name. A hook has no name of its own (its identity is `event#index`), so it is
 * called by when it runs. */
function componentLine(t: ReturnType<typeof useTranslation>["t"], item: { kind: string; name: string }) {
  if (item.kind === "hook") return <>{t("gitMarketplace.components.hook")} · {hookEventLabel(t, item.name.replace(/#\d+$/u, ""))}</>;
  return <>{t(`gitMarketplace.components.${item.kind}`)} · <span className="font-mono">{item.name}</span></>;
}

/** The components an update leaves as they are, counted by kind: "Unchanged: 1 hook". Nothing when every one changes. */
function UnchangedComponents({ components, delta }: { components: AgentPluginComponents; delta: NonNullable<UpdatePlanView["componentsDelta"]> }) {
  const { t } = useTranslation();
  const touched = new Set([...delta.added, ...delta.changed].map((item) => `${item.kind}:${item.name}`));
  const counts = new Map<string, number>();
  for (const item of componentInventory(components)) if (!touched.has(`${item.kind}:${item.name}`)) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  if (counts.size === 0) return null;
  const items = [...counts].map(([kind, count]) => t("gitMarketplace.review.componentCount", { kind: t(`gitMarketplace.components.${kind}`), count }));
  return <p className="text-micro text-muted-foreground" data-testid="git-marketplace:review:unchanged">{t("gitMarketplace.review.unchangedComponents", { items: items.join(", ") })}</p>;
}

function ComponentsList({ components }: { components: AgentPluginComponents }) {
  const { t } = useTranslation();
  const items = componentInventory(components);
  if (items.length === 0) return <p className="text-muted-foreground">{t("gitMarketplace.components.none")}</p>;
  return <ul className="space-y-0.5">{items.map((item) => (
    <li key={`${item.kind}:${item.name}`}>
      {componentLine(t, item)}
    </li>
  ))}</ul>;
}

export function PackageSheet({ api, alertsApi, onOpenPluginSettings, onOpenModelSettings, target, source, onClose, onChanged, onAutoUpdateSwitch }: PackageSheetProps) {
  const { t, locale } = useTranslation();
  const [detail, setDetail] = useState<PackageDetailView | null>(null);
  const [loadFailure, setLoadFailure] = useState<GitMarketplaceFailure | null>(null);
  // A package whose source Sources no longer lists has no row to point at.
  const failureSubject = source ? sourceSubject(source) : OTHER_SUBJECT;
  const [stage, setStage] = useState<Stage>({ stage: "detail" });
  const [busy, setBusy] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [trustRewrite, setTrustRewrite] = useState(false);
  const [switchConsent, setSwitchConsent] = useState(false);
  const [removeData, setRemoveData] = useState(false);
  const [approvedMcpServers, setApprovedMcpServers] = useState<Record<string, boolean>>({});
  const [approvedHooks, setApprovedHooks] = useState<Record<number, boolean>>({});
  /** An update review's approve boxes, by consent field (§18.7.3). */
  const [approvedFields, setApprovedFields] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(() => Date.now());

  /**
   * The Installed row for the shown key, read when its detail is refused (a quarantined or removed
   * source, §18.8): what is installed from that key stays removable — or says the policy requires it —
   * however the sheet was opened (a card, a review, a deep link). Null when nothing is installed from it.
   */
  const [installedRow, setInstalledRow] = useState<{ key: PackageKeyView; entry: CatalogEntryView } | null>(null);

  /**
   * Which answers may still change the sheet. A load, and an Installed lookup, each take the next
   * generation; opening, reopening and closing the sheet move both on. An answer to an earlier one is
   * dropped, so a lookup for an earlier opening never decides this one, even for the same key.
   */
  const detailGeneration = useRef(0);
  const lookupGeneration = useRef(0);
  /** A plan is read from the package itself, which takes a while: one asked for an earlier opening never becomes this one's review. */
  const planGeneration = useRef(0);
  /** The key whose detail the current load was refused: the Installed lookup follows the catalog for it. */
  const refusedKey = useRef<PackageKeyView | null>(null);

  /** The Installed row for `key`, now: null while it is asked, and when the list fails or names no install from `key`. */
  const lookupInstalled = useCallback(async (key: PackageKeyView) => {
    const mine = ++lookupGeneration.current;
    setInstalledRow(null);
    const installed = await api.listCatalog({ installedOnly: true });
    if (mine !== lookupGeneration.current) return;
    const row = installed.ok ? installed.value.entries.find((item) => sameKey(item.key, key) && INSTALLED_HERE.has(item.state.state)) : undefined;
    setInstalledRow(row ? { key, entry: row } : null);
  }, [api]);

  const load = useCallback(async (key: PackageKeyView) => {
    const mine = ++detailGeneration.current;
    lookupGeneration.current += 1;
    refusedKey.current = null;
    setLoadFailure(null);
    setInstalledRow(null);
    const result = await api.packageDetail(key);
    if (mine !== detailGeneration.current) return;
    if (result.ok) {
      setDetail(result.value);
      return;
    }
    setLoadFailure(result);
    refusedKey.current = key;
    await lookupInstalled(key);
  }, [api, lookupInstalled]);

  // What is installed changes under an open sheet (§18.8): the lookup follows the same event the cards do.
  const sheetOpen = target !== null;
  useEffect(() => {
    if (!sheetOpen) return;
    return api.onCatalogChanged(() => {
      if (refusedKey.current) void lookupInstalled(refusedKey.current);
    });
  }, [api, lookupInstalled, sheetOpen]);

  useEffect(() => {
    if (!target) return;
    return alertsApi?.installedContent?.onChanged(() => {
      setDetail(null);
      void load(target.key);
    });
  }, [alertsApi?.installedContent, load, target]);

  /** The last plan asked for, so a review can be asked again after *Allow…* or an expired plan. */
  const [lastPlan, setLastPlan] = useState<{ key: PackageKeyView; options: PlanOptions } | null>(null);

  const plan = useCallback(async (key: PackageKeyView, options: PlanOptions = {}) => {
    const mine = ++planGeneration.current;
    setLastPlan({ key, options });
    setBusy(true);
    setPlanning(true);
    setApprovedMcpServers({});
    setApprovedHooks({});
    setApprovedFields({});
    try {
      const result = options.update
        ? await api.planUpdate(key)
        : await api.planInstall({ ...key, ...(options.version ? { version: options.version } : {}), ...(options.switchSource ? { switchSource: true } : {}) });
      if (mine !== planGeneration.current) return;
      if (result.ok) setStage({ stage: "review", plan: result.value });
      else setStage({ stage: "failed", failure: result, plan: null });
    } finally {
      if (mine === planGeneration.current) {
        setBusy(false);
        setPlanning(false);
      }
    }
  }, [api]);

  useEffect(() => {
    // A new opening, or none: nothing asked for an earlier one may change the sheet.
    detailGeneration.current += 1;
    lookupGeneration.current += 1;
    planGeneration.current += 1;
    setBusy(false);
    setPlanning(false);
    refusedKey.current = null;
    setInstalledRow(null);
    setLoadFailure(null);
    setDetail(null);
    setStage({ stage: "detail" });
    setTrustRewrite(false);
    setSwitchConsent(false);
    setRemoveData(false);
    setApprovedMcpServers({});
    if (!target) return;
    void load(target.key);
    if (target.mode === "update") void plan(target.key, { update: true });
  }, [target, load, plan]);

  // The plan's countdown and the progress events of the plan being installed.
  useEffect(() => {
    if (stage.stage !== "review") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [stage.stage]);
  const installingPlanId = stage.stage === "installing" ? stage.plan.planId : null;
  useEffect(() => {
    if (!installingPlanId) return;
    return api.onInstallProgress((progress) => {
      if (progress.planId !== installingPlanId) return;
      setStage((current) => (current.stage === "installing" ? { ...current, progress } : current));
    });
  }, [api, installingPlanId]);

  const execute = async (reviewed: InstallPlanView | UpdatePlanView) => {
    setStage({ stage: "installing", plan: reviewed, progress: null });
    // An update approves the components its review lists (§18.7.3); an install, the ones it shows.
    const selected: ComponentConsent[] = isUpdatePlan(reviewed) ? updateConsents(reviewed, approvedFields) : Object.entries(reviewed.components?.mcpServers ?? {})
      .filter(([name]) => Object.hasOwn(approvedMcpServers, name) && approvedMcpServers[name] === true)
      .map(([name, server]) => ({ name, digest: server.digest }));
    if (!isUpdatePlan(reviewed)) selected.push(...(reviewed.components?.hooks ?? []).flatMap((hook, index) =>
      approvedHooks[index] ? [{ kind: "hook" as const, index, digest: hook.digest }] : []));
    // Pressing the button allows exactly the background work this review shows; main compares it with what was installed.
    const shown = reviewed.backgroundWork?.reviewSha256;
    const result = await (shown !== undefined
      ? api.executeInstall(reviewed.planId, selected, shown)
      : selected.length > 0 ? api.executeInstall(reviewed.planId, selected) : api.executeInstall(reviewed.planId));
    if (result.ok) {
      const { action, key } = reviewed;
      setStage({ stage: "done", result: result.value, keyAgain: action.action === "replace" && action.direction === "repair" && needsKeyAgain(key) });
      onChanged();
      if (target) void load(target.key);
    } else {
      setStage({ stage: "failed", failure: result, plan: reviewed });
    }
  };

  /** Review again with a fresh plan (an expired one, or after *Allow…*). */
  const replan = () => {
    if (lastPlan) void plan(lastPlan.key, lastPlan.options);
  };

  /** *Allow…* on a download that needs a confirmation the source does not hold: confirm it for the source, then review again. */
  const allow = async (warning: SourceWarning) => {
    if (!source) return;
    setBusy(true);
    try {
      const result = await api.acknowledgeSource(source.id, [warning]);
      if (!result.ok) {
        setStage({ stage: "failed", failure: result, plan: null });
        return;
      }
      onChanged();
    } finally {
      setBusy(false);
    }
    replan();
  };

  const uninstall = async () => {
    if (!target) return;
    setBusy(true);
    try {
      const result = await api.uninstall({ ...target.key, ...(repair ? { sourceId: null } : {}), ...(target.key.kind === "mcp" || target.key.kind === "agent-plugin" ? { removeData } : {}) });
      if (result.ok) {
        onChanged();
        onClose();
      } else {
        setStage({ stage: "failed", failure: result, plan: null });
      }
    } finally {
      setBusy(false);
    }
  };

  const entry = detail?.entry ?? null;
  const state = entry?.state ?? null;
  const installedHere = state?.state === "installed" || state?.state === "update";
  const { marketplaceRepairPackages, mcpDiagnostics } = useInstalledContent();
  const installedDiagnostics = (installedHere || state?.state === "unbound") && target?.key.kind === "agent-plugin"
    ? mcpDiagnostics?.filter(item => item.packageName === target.key.name) ?? []
    : [];
  const repair = target !== null && marketplaceRepairPackages?.includes(`${target.key.kind}:${target.key.name}`);
  const reinstall = repair && target?.key.sourceId !== null && detail?.versions.some((version) => version.candidate);
  // What is installed from this key when its detail is refused: removable by that key beside the refusal's reason, unless required.
  const installedWithoutDetail = detail === null && loadFailure !== null && target !== null && installedRow !== null && sameKey(installedRow.key, target.key)
    ? installedRow.entry
    : null;
  const required = entry?.required ?? installedWithoutDetail?.required ?? false;
  const expiresIn = stage.stage === "review" ? Math.max(0, Math.round((new Date(stage.plan.expiresAt).getTime() - now) / 1000)) : 0;
  const reviewPlan = stage.stage === "review" ? stage.plan : null;
  // The background work list says these in plain words, so the raw rows below leave them out; with nothing left, so does the heading.
  const background = reviewPlan?.backgroundWork ?? null;
  const authority = !reviewPlan || isUpdatePlan(reviewPlan) || !reviewPlan.authority ? null
    : background ? beyondBackgroundWork(reviewPlan.authority, background.work) : reviewPlan.authority;
  const authorityDelta = reviewPlan && isUpdatePlan(reviewPlan) ? reviewPlan.authorityDelta : null;
  // Only a list that knows the installed version marks what is new.
  const delta = authorityDelta && background?.installed ? { ...authorityDelta, added: beyondBackgroundWork(authorityDelta.added, background.work) } : authorityDelta;
  const needsRewriteTrust = reviewPlan !== null && isUpdatePlan(reviewPlan) && reviewPlan.historyRewritten !== null;
  const isSwitch = reviewPlan?.action.action === "switch";
  const confirmDisabled = busy || expiresIn === 0 || (needsRewriteTrust && !trustRewrite) || (isSwitch && !switchConsent);

  const diagnostic = useMemo(() => {
    if (stage.stage !== "failed") return "";
    const subject = stage.plan
      ? `${stage.plan.key.kind} ${stage.plan.key.name} ${stage.plan.version} from ${stage.plan.key.sourceId}`
      : target ? `${target.key.kind} ${target.key.name} from ${target.key.sourceId}` : "";
    return `${stage.failure.code} · ${subject}\n${stage.failure.message}`.trim();
  }, [stage, target]);

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl" data-testid="git-marketplace:sheet">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2 pr-8">
            {entry?.displayName ?? target?.key.name}
            {entry?.sourceOrigin && (
              <Badge variant="outline" className="h-5 px-1.5 text-tiny">
                {entry.sourceOrigin === "official" ? originLabel(t, "official") : entry.sourceLabel}
              </Badge>
            )}
            {target && <Badge variant="secondary" className="h-5 px-1.5 text-tiny">{kindLabel(t, target.key.kind)}</Badge>}
            {state?.state === "unavailable" && <Badge variant="secondary">{stateLabel(t, state)}</Badge>}
          </DialogTitle>
          <DialogDescription>{entry?.description ?? ""}</DialogDescription>
          <DialogClose asChild>
            <Button size="icon" variant="ghost" className="absolute right-4 top-4" aria-label={t("common.close")} data-testid="git-marketplace:sheet:close">✕</Button>
          </DialogClose>
        </DialogHeader>

        <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
          {planning && <p role="status" className="text-micro text-muted-foreground" data-testid="git-marketplace:planning">{t("gitMarketplace.review.reading")}</p>}
          {loadFailure && <MarketplaceProblem failure={loadFailure} subject={failureSubject} />}
          {stage.stage === "detail" && installedDiagnostics.length > 0 && (
            <ReviewSection title={t("gitMarketplace.mcpDiagnostic.title")}>
              <ul className="list-disc space-y-1 pl-5 text-micro" data-testid="git-marketplace:mcp-diagnostics">
                {installedDiagnostics.map((item) => (
                  <li key={`${item.stage}:${item.subject}:${item.reason}`} className="break-words"><code>{item.subject}</code>{" "}
                    {t(`gitMarketplace.mcpDiagnostic.${item.reason}`, { ...item.blocked })}
                  </li>
                ))}
              </ul>
            </ReviewSection>
          )}

          {stage.stage === "detail" && detail && (
            <>
              <ReviewSection title={t("gitMarketplace.detail.provenance")}>
                <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-body-sm">
                  <dt className="text-muted-foreground">{t("gitMarketplace.detail.source")}</dt>
                  <dd>{detail.provenance.sourceLabel}</dd>
                  {detail.provenance.folder === null ? (
                    <>
                      <dt className="text-muted-foreground">{t("gitMarketplace.detail.repository")}</dt>
                      <dd className="break-all font-mono text-micro">{detail.provenance.repository}</dd>
                      <dt className="text-muted-foreground">{t("gitMarketplace.detail.path")}</dt>
                      <dd className="font-mono text-micro">{detail.provenance.path || "/"}</dd>
                      <dt className="text-muted-foreground">{t("gitMarketplace.detail.commit")}</dt>
                      <dd><Sha commit={detail.provenance.versionCommit ?? detail.provenance.snapshotCommit} /></dd>
                    </>
                  ) : (
                    // A folder's provenance (§18.4.8): where it is read, when, and the digest of what this package installs.
                    <>
                      <dt className="text-muted-foreground">{t("gitMarketplace.detail.folder")}</dt>
                      <dd className="break-all font-mono text-micro" data-testid="git-marketplace:provenance:folder">{detail.provenance.folder.path}</dd>
                      <dt className="text-muted-foreground">{t("gitMarketplace.detail.path")}</dt>
                      <dd className="font-mono text-micro">{detail.provenance.path || "/"}</dd>
                      <dt className="text-muted-foreground">{t("gitMarketplace.detail.folderRead")}</dt>
                      <dd title={new Date(detail.provenance.folder.readAt).toLocaleString(locale)} data-testid="git-marketplace:provenance:read">{relativeTime(detail.provenance.folder.readAt, locale)}</dd>
                      {detail.provenance.folder.contents !== null && (
                        <>
                          <dt className="text-muted-foreground">{t("gitMarketplace.detail.contents")}</dt>
                          <dd><code className="font-mono text-micro" title={detail.provenance.folder.contents} data-testid="git-marketplace:provenance:contents">{detail.provenance.folder.contents.slice(0, 12)}</code></dd>
                        </>
                      )}
                    </>
                  )}
                  {detail.provenance.publishedAt && (
                    <>
                      <dt className="text-muted-foreground">{t("gitMarketplace.detail.published")}</dt>
                      <dd>{new Date(detail.provenance.publishedAt).toLocaleDateString(locale)}</dd>
                    </>
                  )}
                </dl>
              </ReviewSection>
              <ReviewSection title={t("gitMarketplace.detail.compatibility")}>
                {entry?.incompatibility
                  ? exclusionLabel(t, entry.incompatibility)
                  : detail.compatibility.minAppVersion === null
                    ? t("gitMarketplace.detail.noVersion")
                    : detail.compatibility.compatible
                      ? t("gitMarketplace.detail.compatible", { version: detail.compatibility.minAppVersion })
                      : t("gitMarketplace.detail.incompatible", { version: detail.compatibility.minAppVersion, app: detail.compatibility.appVersion })}
              </ReviewSection>
              {detail.authority && (
                <ReviewSection title={t("gitMarketplace.detail.permissions")}>
                  <AuthorityList authority={detail.authority} />
                </ReviewSection>
              )}
              {detail.components && (
                <ReviewSection title={t("gitMarketplace.components.title")}>
                  <ComponentsList components={detail.components} />
                </ReviewSection>
              )}
              {detail.entry.sourceOrigin === "official" && (
                <ReviewSection title={t("gitMarketplace.detail.badge")}>
                  <p className="text-muted-foreground">{t("gitMarketplace.detail.badgeOfficial")}</p>
                </ReviewSection>
              )}
              {detail.rungs.length > 0 && (
                <ReviewSection title={t("gitMarketplace.detail.delivery")}>
                  <RungList rungs={detail.rungs} />
                  <p className="mt-1 text-micro text-muted-foreground" data-testid="git-marketplace:delivery-help">
                    {detail.provenance.folder !== null ? t("gitMarketplace.detail.deliveryHelpFolder") : t("gitMarketplace.detail.deliveryHelp")}
                  </p>
                </ReviewSection>
              )}
              {(state?.state !== "unavailable" || detail.versions.length > 0) && <ReviewSection title={t("gitMarketplace.detail.versions")}>
                {detail.provenance.folder !== null && (
                  <p className="mb-1 text-micro text-muted-foreground" data-testid="git-marketplace:versions:folder">{t("gitMarketplace.detail.versionsFolder")}</p>
                )}
                <ul className="space-y-1">
                  {detail.versions.map((version) => {
                    // A folder holds one version, its own: no other is offered (§18.4.3).
                    const choosable = detail.provenance.folder === null && !version.candidate && !version.installed
                      && version.excluded.every((reason) => reason === "rollout" || reason === "prerelease");
                    return (
                      <li key={version.version} className="flex flex-wrap items-center gap-1.5" data-testid={`git-marketplace:version:${version.version}`}>
                        {version.authoredVersion !== null && <span className="font-mono text-micro">{version.authoredVersion ?? version.version}</span>}
                        {version.generatedReceipt && <span className="break-all text-micro text-muted-foreground">
                          {t("gitMarketplace.version.generatedReceipt", { receipt: version.generatedReceipt })}
                        </span>}
                        {version.candidate && <Badge className="h-5 px-1.5 text-tiny">{t("gitMarketplace.version.latest")}</Badge>}
                        {version.installed && <Badge variant="secondary" className="h-5 px-1.5 text-tiny">{t("gitMarketplace.version.installed")}</Badge>}
                        {version.legacyPin && (
                          <Badge variant="outline" className="h-5 px-1.5 text-tiny" title={t("gitMarketplace.version.legacyPinHelp")} data-testid={`git-marketplace:version:${version.version}:legacy-pin`}>
                            {t("gitMarketplace.version.legacyPin")}
                          </Badge>
                        )}
                        {version.excluded.map((reason) => (
                          <Badge key={reason} variant="outline" className="h-5 px-1.5 text-tiny" title={reason === "yanked" ? version.yankedReason ?? undefined : undefined}>
                            {exclusionLabel(t, reason)}
                          </Badge>
                        ))}
                        {choosable && target && (
                          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void plan(target.key, { version: version.version })}>
                            {t("gitMarketplace.version.installThis")}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </ReviewSection>}
            </>
          )}

          {reviewPlan && (
            <div className="space-y-3" data-testid="git-marketplace:review">
              <p className="text-body-sm">
                {actionLabel(t, reviewPlan.action)} · <span className="font-mono">{reviewPlan.displayName} {reviewPlan.version}</span>
              </p>
              {reviewPlan.mcp && <McpRunSentence review={reviewPlan.mcp} update={isUpdatePlan(reviewPlan)} />}
              {/* Which version, where it comes from and when it was published. The commit is Ave's pin, not something a person
                  checks: it stands under "Details". */}
              <div className="space-y-0.5 text-micro text-muted-foreground" data-testid="git-marketplace:review:origin">
                {isUpdatePlan(reviewPlan) && <p className="text-foreground">{t("gitMarketplace.review.versionChange", { from: reviewPlan.from ?? "—", to: reviewPlan.version })}</p>}
                {detail && (
                  <p>
                    {t("gitMarketplace.review.from", { source: detail.provenance.sourceLabel })}
                    {detail.provenance.publishedAt && detail.provenance.versionCommit === reviewPlan.versionCommit
                      ? ` · ${t("gitMarketplace.review.published", { date: new Date(detail.provenance.publishedAt).toLocaleDateString(locale) })}` : ""}
                  </p>
                )}
                {/* A folder's pin is its contents revision (`local-…`, §18.4.3), not a commit. */}
                {reviewPlan.versionCommit.startsWith("local-") && <p>{t("gitMarketplace.review.boundToFolder")}</p>}
                <p>{t("gitMarketplace.review.expiresIn", { minutes: Math.max(1, Math.ceil(expiresIn / 60)) })}</p>
                <details data-testid="git-marketplace:review:more">
                  <summary className="w-fit cursor-pointer rounded-sm">{t("gitMarketplace.review.more")}</summary>
                  <div className="space-y-0.5 pt-1 font-mono">
                    <p>{reviewPlan.versionCommit.startsWith("local-")
                      ? t("gitMarketplace.review.folderRevision", { revision: shortSha(reviewPlan.versionCommit) })
                      : t("gitMarketplace.review.boundTo", { commit: shortSha(reviewPlan.versionCommit) })}</p>
                    {isUpdatePlan(reviewPlan) && (
                      <p>{t("gitMarketplace.review.commitRange", { from: reviewPlan.commitRange.from ? shortSha(reviewPlan.commitRange.from) : "—", to: shortSha(reviewPlan.commitRange.to) })}</p>
                    )}
                    {isUpdatePlan(reviewPlan) && reviewPlan.historyRewritten && (
                      <p>{t("gitMarketplace.review.rewrittenCommits", { candidate: shortSha(reviewPlan.historyRewritten.candidate), pinned: reviewPlan.historyRewritten.pinned ? shortSha(reviewPlan.historyRewritten.pinned) : "—" })}</p>
                    )}
                  </div>
                </details>
              </div>
              {/* First in the review, so it is on screen before the button that allows it. */}
              {reviewPlan.backgroundWork && (
                <ReviewSection title={t("backgroundWork.title")}>
                  <div className="space-y-2" data-testid="git-marketplace:background-work">
                    <BackgroundWorkList work={reviewPlan.backgroundWork.work} installed={reviewPlan.backgroundWork.installed} />
                    <p className="text-micro font-medium" data-testid="git-marketplace:background-work:consent">
                      {t(reviewPlan.backgroundWork.allowed
                        ? "backgroundWork.alreadyAllowed"
                        : isUpdatePlan(reviewPlan) && reviewPlan.action.action !== "switch" ? "backgroundWork.updateAllows" : "backgroundWork.installAllows")}
                    </p>
                  </div>
                </ReviewSection>
              )}
              {isUpdatePlan(reviewPlan) && reviewPlan.newBackgroundWorkAtSwitchOn && (
                <p className="text-micro font-medium" data-testid="git-marketplace:background-work:at-switch-on">{t("backgroundWork.asksAtSwitchOn")}</p>
              )}
              {isUpdatePlan(reviewPlan) && (
                <>
                  {reviewPlan.historyRewritten && (
                    <div className="rounded-md border border-warning-fill bg-warning-wash px-3 py-2 text-micro text-foreground [&>svg]:text-warning-fill" data-testid="git-marketplace:rewritten">
                      {t("gitMarketplace.review.rewritten")}
                    </div>
                  )}
                  {delta && (!background || hasAuthority(delta.added) || hasAuthority(delta.removed)) && (
                    <ReviewSection title={t("gitMarketplace.review.whatChanges")}>
                      <AuthorityList authority={delta.added} sign="+" />
                      <AuthorityList authority={delta.removed} sign="-" />
                    </ReviewSection>
                  )}
                  {reviewPlan.componentsDelta && (
                    <ReviewSection title={t("gitMarketplace.review.componentChanges")}>
                      <ul className="space-y-0.5">
                        {(["added", "removed", "changed"] as const).flatMap((change) => reviewPlan.componentsDelta![change].map((item) => (
                          <li key={`${change}:${item.kind}:${item.name}`}>
                            {t(`gitMarketplace.components.${change}`)} · {componentLine(t, item)}
                          </li>
                        )))}
                      </ul>
                    </ReviewSection>
                  )}
                  <UpdateConsentReview
                    plan={reviewPlan}
                    approved={approvedFields}
                    onApprovedChange={(field, checked) => setApprovedFields((current) => ({ ...current, [field]: checked }))}
                  />
                </>
              )}
              {authority && (!background || hasAuthority(authority)) && (
                <ReviewSection title={t("gitMarketplace.detail.permissions")}>
                  <AuthorityList authority={authority} />
                </ReviewSection>
              )}
              {/* An update has listed what changes above: the rest stands as one line, not as the whole list again. */}
              {reviewPlan.components && (isUpdatePlan(reviewPlan) && reviewPlan.componentsDelta
                ? <UnchangedComponents components={reviewPlan.components} delta={reviewPlan.componentsDelta} />
                : (
                  <ReviewSection title={t("gitMarketplace.components.title")}>
                    <ComponentsList components={reviewPlan.components} />
                  </ReviewSection>
                ))}
              {reviewPlan.key.kind === "agent-plugin" && reviewPlan.components && (
                <ComponentStartNotice confinement={reviewPlan.startConfinement} servers={Object.values(reviewPlan.components.mcpServers)} hooks={reviewPlan.components.hooks} />
              )}
              {!isUpdatePlan(reviewPlan) && reviewPlan.key.kind === "agent-plugin" && reviewPlan.components && Object.keys(reviewPlan.components.mcpServers).length > 0 && (
                <ReviewSection title={t("gitMarketplace.review.mcpConsentTitle")}>
                  <p className="text-micro text-muted-foreground">{t("gitMarketplace.review.mcpConsentHelp")}</p>
                  <div className="space-y-2 pt-2">
                    {Object.entries(reviewPlan.components.mcpServers).map(([name, server]) => (
                      <label key={name} className="flex items-start gap-2 text-micro" data-testid={`git-marketplace:mcp-consent:${name}`}>
                        <Checkbox checked={Object.hasOwn(approvedMcpServers, name) && approvedMcpServers[name] === true}
                          onCheckedChange={(checked) => setApprovedMcpServers((current) => ({ ...current, [name]: checked === true }))} />
                        <span className="space-y-1">
                          <span className="block font-medium">{t("gitMarketplace.review.mcpConsent", { name })}</span>
                          <code className="block break-all">{serverRunLine(server)}</code>
                          {server.transport === "stdio" && <span className="block">{packagePathForDisplay(server.cwd) === "."
                            ? t("gitMarketplace.review.mcpCwdPackage") : t("gitMarketplace.review.mcpCwd", { cwd: packagePathForDisplay(server.cwd) })}</span>}
                          {server.auth === "api-key" && <span className="block">{t("gitMarketplace.review.mcpCredential")}</span>}
                        </span>
                      </label>
                    ))}
                  </div>
                </ReviewSection>
              )}
              {!isUpdatePlan(reviewPlan) && reviewPlan.key.kind === "agent-plugin" && reviewPlan.components && reviewPlan.components.hooks.length > 0 && (
                <ReviewSection title={t("gitMarketplace.review.hookConsentTitle")}>
                  <p className="text-micro text-muted-foreground">{t("gitMarketplace.review.hookConsentHelp")}</p>
                  <div className="space-y-2 pt-2">
                    {reviewPlan.components.hooks.map((hook, index) => (
                      <label key={index} className="flex items-start gap-2 text-micro" data-testid={`git-marketplace:hook-consent:${index}`}>
                        <Checkbox checked={approvedHooks[index] === true}
                          onCheckedChange={(checked) => setApprovedHooks((current) => ({ ...current, [index]: checked === true }))} />
                        <span className="space-y-1">
                          <span className="block font-medium">{t("gitMarketplace.review.hookConsent", { event: hookNameByEvent(t, hook.event) })}</span>
                          <code className="block break-all">{hookRunLine(hook)}</code>
                          {hook.matcher && <span className="block">{hook.matcher}</span>}
                          <span className="block">{t("gitMarketplace.review.hookTimeout", { seconds: hook.timeoutMs / 1000 })}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </ReviewSection>
              )}
              {reviewPlan.mcp && <McpInstallReview review={reviewPlan.mcp} />}
              {reviewPlan.rungs.length > 0 && (
                <ReviewSection title={t("gitMarketplace.detail.delivery")}>
                  <RungList rungs={reviewPlan.rungs} />
                  {reviewPlan.notInstalled.length > 0 && (
                    <p className="mt-1 break-words text-micro text-muted-foreground" data-testid="git-marketplace:review:not-installed">
                      {t("gitMarketplace.review.notInstalled", { entries: reviewPlan.notInstalled.join(", ") })}
                    </p>
                  )}
                </ReviewSection>
              )}
              {isSwitch && reviewPlan.action.action === "switch" && (
                <label className="flex items-start gap-2 text-micro">
                  <Checkbox checked={switchConsent} onCheckedChange={(checked) => setSwitchConsent(checked === true)} data-testid="git-marketplace:switch-consent" />
                  <span>
                    {reviewPlan.key.kind === "plugin"
                      ? t("gitMarketplace.review.switchPlugin", { from: reviewPlan.action.fromSource ?? t("gitMarketplace.noSource"), to: reviewPlan.key.sourceId })
                      : t("gitMarketplace.review.switch", { from: reviewPlan.action.fromSource ?? t("gitMarketplace.noSource"), to: reviewPlan.key.sourceId })}
                  </span>
                </label>
              )}
              {needsRewriteTrust && (
                <label className="flex items-start gap-2 text-micro">
                  <Checkbox checked={trustRewrite} onCheckedChange={(checked) => setTrustRewrite(checked === true)} data-testid="git-marketplace:trust-rewrite" />
                  <span>{t("gitMarketplace.review.trustRewrite", { source: reviewPlan.key.sourceId })}</span>
                </label>
              )}
              {reviewPlan.runsCode && !reviewPlan.mcp && <p className="text-micro text-muted-foreground">{t("gitMarketplace.review.runsCode")}</p>}
              {reviewPlan.mcp && <McpConsentLine review={reviewPlan.mcp} update={isUpdatePlan(reviewPlan)} />}
            </div>
          )}

          {stage.stage === "installing" && (
            <div className="space-y-1 text-body-sm" aria-live="polite" data-testid="git-marketplace:installing">
              <p>{t("gitMarketplace.install.installing", { name: stage.plan.displayName, version: stage.plan.version })}</p>
              <p className="text-micro text-muted-foreground">
                {stage.progress === null || stage.progress.phase === "resolving"
                  ? t("gitMarketplace.install.phaseResolving")
                  : stage.progress.phase === "downloading"
                    ? t("gitMarketplace.install.phaseDownloading")
                    : stage.progress.phase === "verifying"
                      ? t("gitMarketplace.install.phaseVerifying")
                      : stage.progress.phase === "installing"
                        ? t("gitMarketplace.install.phaseInstalling")
                        : t("gitMarketplace.install.phaseActivating")}
              </p>
            </div>
          )}

          {stage.stage === "done" && (
            <div className="space-y-1 text-body-sm" data-testid="git-marketplace:done">
              <p>{t("gitMarketplace.install.done", { name: stage.result.key.name, version: stage.result.version ?? "" })}</p>
              {stage.result.key.kind === "plugin" && alertsApi && onOpenPluginSettings && <InstalledPluginAlerts api={alertsApi} pluginId={stage.result.key.name} onOpen={(id) => { onClose(); onOpenPluginSettings(id); }} />}
              {stage.keyAgain && <p data-testid="git-marketplace:done:key-again">{t("gitMarketplace.install.keyAgain")}</p>}
              {stage.result.connectionWarning && (
                <p className="text-micro ave-mark-warning" data-testid="git-marketplace:done:connection">
                  {t("gitMarketplace.install.notConnected", { message: scrubDiagnosticSecrets(stage.result.connectionWarning) })}
                </p>
              )}
              {stage.result.rungs.length > 0 && (
                <ol className="text-micro text-muted-foreground">
                  {stage.result.rungs.map((rung) => (
                    <li key={rung.rung}>
                      {rung.rung} · {rung.outcome === "used" ? t("gitMarketplace.rung.used") : rung.outcome === "skipped" ? t("gitMarketplace.rung.skipped", { reason: rung.reason }) : t("gitMarketplace.rung.failed", { code: rung.code, message: scrubDiagnosticSecrets(rung.message) })}
                      {rung.outcome === "used" && rung.unencrypted && (
                        <span className="ave-mark-warning" data-testid={`git-marketplace:done:rung:${rung.rung}:unencrypted`}>{` · ${t("gitMarketplace.rung.unencrypted")}`}</span>
                      )}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}

          {stage.stage === "failed" && (
            <MarketplaceProblem
              failure={stage.failure}
              subject={failureSubject}
              details={diagnostic}
              testId="git-marketplace:failed"
              {...(() => {
                const warning = allowableWarning(stage.failure);
                if (warning === null || !source) return {};
                return {
                  onAllow: () => void allow(warning),
                  ...(warning === "internal-downloads" ? { allowLabel: t("gitMarketplace.action.allowInternalDownloads") } : {}),
                };
              })()}
            />
          )}

          {stage.stage === "detail" && target && installedHere && (
            <PackageAutoUpdate api={api} packageKey={target.key} displayName={entry?.displayName ?? target.key.name} onSwitch={onAutoUpdateSwitch} />
          )}
        </div>

        <DialogFooter className="flex-wrap gap-2">
          {stage.stage === "detail" && target && !required && ((state && installedHere) || repair || installedWithoutDetail !== null && state?.state !== "unavailable") && (
            <div className="mr-auto flex items-center gap-2">
              {!repair && (target.key.kind === "mcp" || target.key.kind === "agent-plugin") && (
                <label className="flex items-center gap-1.5 text-micro">
                  <Checkbox checked={removeData} onCheckedChange={(checked) => setRemoveData(checked === true)} />
                  {t(target.key.kind === "agent-plugin" ? "gitMarketplace.uninstall.removePluginData" : "gitMarketplace.uninstall.removeData")}
                </label>
              )}
              <Button variant="outline" disabled={busy} onClick={() => void uninstall()} data-testid="git-marketplace:uninstall">
                {t("gitMarketplace.uninstall.button")}
              </Button>
            </div>
          )}
          {required && <span className="mr-auto text-micro text-muted-foreground" data-testid="git-marketplace:sheet:required">{t("gitMarketplace.state.required")}</span>}
          {stage.stage === "detail" && target && state && (reinstall || state.state === "install" || state.state === "update" || state.state === "installed-elsewhere") && (
            <Button
              disabled={busy}
              data-testid="git-marketplace:plan"
              onClick={() => void plan(target.key, { update: !reinstall && state.state === "update", switchSource: state.state === "installed-elsewhere" })}
            >
              {reinstall ? t("gitMarketplace.action.reinstall") : state.state === "update" ? t("gitMarketplace.review.reviewUpdate") : state.state === "installed-elsewhere" ? t("gitMarketplace.review.reviewSwitch") : stateLabel(t, state)}
            </Button>
          )}
          {reviewPlan && (
            <>
              <Button variant="outline" onClick={() => setStage({ stage: "detail" })}>
                {isUpdatePlan(reviewPlan) && reviewPlan.from ? t("gitMarketplace.review.keep", { version: reviewPlan.from }) : t("common.cancel")}
              </Button>
              <Button disabled={confirmDisabled} onClick={() => void execute(reviewPlan)} data-testid="git-marketplace:confirm">
                {isUpdatePlan(reviewPlan) && reviewPlan.codeFreeChange ? t("gitMarketplace.review.approveUpdate") : actionLabel(t, reviewPlan.action)}
              </Button>
            </>
          )}
          {(stage.stage === "done" || stage.stage === "failed") && (
            <Button variant="outline" onClick={() => setStage({ stage: "detail" })}>
              {t("gitMarketplace.back")}
            </Button>
          )}
          {stage.stage === "done" && stage.keyAgain && onOpenModelSettings && (
            <Button onClick={() => { onClose(); onOpenModelSettings(); }}>{t("gitMarketplace.install.openModelSettings")}</Button>
          )}
          {stage.stage === "failed" && stage.failure.code === "PLAN_EXPIRED" && lastPlan && (
            <Button disabled={busy} onClick={replan} data-testid="git-marketplace:review-again">
              {t("gitMarketplace.review.again")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
