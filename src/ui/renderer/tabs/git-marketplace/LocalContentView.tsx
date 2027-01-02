import { useEffect, useId, useState } from "react";
import { LocalPluginPackageSheet } from "./PluginStudioView.js";
import type { LocalApprovedComponent, LocalExecutionReview, LocalContentSourceView, LocalExtensionConsent, LocalExtensionReview, PluginStudioApi } from "../../../../shared/plugin-studio.js";
import type { AveApi } from "../../types.js";
import { useTranslation } from "../../../../i18n/react.js";
import { Checkbox } from "../../../../components/ui/checkbox.js";
import { Button } from "../../../../components/ui/button.js";
import { HoldWhileClosing } from "../../../../components/ui/dialog.js";

export function LocalContentView({ api, setContributionTrust, subscribe }: {
  api: PluginStudioApi;
  setContributionTrust: AveApi["setPluginContributionTrust"];
  subscribe?: (listener: () => void) => () => void;
}) {
  const { t } = useTranslation();
  const [sources, setSources] = useState<LocalContentSourceView[]>([]);
  const profileScopeLabel = useId();
  const [profileSkills, setProfileSkills] = useState(false);
  const [review, setReview] = useState<LocalExecutionReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      void api.listLocalContent().then((result) => {
        if (!mounted) return;
        if (result.ok) setSources(result.value);
        else setFailed(true);
      });
    };
    const unsubscribe = subscribe?.(refresh);
    refresh();
    return () => { mounted = false; unsubscribe?.(); };
  }, [api, subscribe]);
  const update = async (action: "link" | "skills" | "trust" | "reload" | "unlink" | "open" | "list" | { revoke: LocalApprovedComponent }, id?: string) => {
    setBusy(true);
    setFailed(false);
    try {
      if (typeof action === "object") {
        const { pluginId, kind, localId } = action.revoke;
        const revoked = await setContributionTrust({ pluginId, kind, localId, approved: false });
        if (!revoked.ok) setFailed(true);
      }
      if (action === "open") {
        setFailed(!(await api.openLocalAuthoringDirectory()).ok);
        return;
      }
      if (action === "link" || action === "skills") {
        const linked = await api.linkLocalFolder(action === "link" ? "plugins-and-skills" : profileSkills ? "profile-skills" : "project-skills");
        if (!linked.ok) { setFailed(true); return; }
      }
      const result = action === "trust" ? await api.trustLocalProject()
        : action === "reload" ? await api.reloadLocalContent()
        : action === "unlink" && id ? await api.unlinkLocalFolder(id) : await api.listLocalContent();
      if (result.ok) setSources(result.value);
      else setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const decideExtension = async (build: LocalExtensionReview, action: LocalExtensionConsent["action"]) => {
    setBusy(true);
    setFailed(false);
    try {
      const result = await api.approveLocalExecution(build.id, [{ kind: "extension", digest: build.digest, action }]);
      if (result.ok) setSources(result.value);
      else setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return <div className="space-y-3">
    <div className="flex flex-wrap gap-2">
      <Button disabled={busy} onClick={() => void update("link")}>{t("pluginStudio.linkFolder")}</Button>
      <Button variant="outline" disabled={busy} onClick={() => void update("trust")}>{t("pluginStudio.trustProject")}</Button>
      <Button variant="outline" disabled={busy} onClick={() => void update("reload")}>{t("pluginStudio.reloadLocalContent")}</Button>
      <Button variant="outline" disabled={busy} onClick={() => void update("open")}>{t("pluginStudio.openAuthoringDirectory")}</Button>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" disabled={busy} onClick={() => void update("skills")}>{t("pluginStudio.registerSkills")}</Button>
      <div className="flex items-center gap-1 text-body-sm">
        <Checkbox aria-labelledby={profileScopeLabel} checked={profileSkills} onCheckedChange={(value) => setProfileSkills(value === true)} />
        <span id={profileScopeLabel}>{t("pluginStudio.profileScope")}</span>
      </div>
    </div>
    <p className="text-body-sm text-muted-foreground">{t("pluginStudio.windowsLocalFolderHelp")}</p>
    {failed && <p role="alert">{t("pluginStudio.localContentFailed")}</p>}
    {sources.length > 0 && <p className="text-body-sm text-muted-foreground">{t("pluginStudio.reloadToReview", { action: t("pluginStudio.reloadLocalContent") })}</p>}
    <ul className="space-y-2">
      {sources.map((source) => <li key={source.id} className="space-y-1 rounded border p-2 text-body-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="break-all">{source.path}</span>
          {!source.automatic && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void update("unlink", source.id)}>{t("pluginStudio.unlinkFolder")}</Button>}
        </div>
        <p className="text-muted-foreground">{t(source.scope === "profile" ? "pluginStudio.profileScope" : "pluginStudio.projectScope")}{source.candidates.length ? ` · ${source.candidates.join(", ")}` : ""}</p>
        {source.approvedComponents.map((component) => <div key={`${component.pluginId}:${component.kind}:${component.localId}`} className="flex items-center justify-between gap-2">
          <span>{component.packageName} · {component.kind === "hook"
            ? t("pluginStudio.localHookNumber", { number: Number(component.localId) + 1 }) : component.localId}</span>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void update({ revoke: component })}>
            {t("pluginConfigTab.contributionTrustRevoke")}
          </Button>
        </div>)}
        {source.reviews.map((pending) => <Button key={pending.previewId} size="sm" variant="outline" disabled={busy}
          onClick={() => setReview(pending)}>{t("pluginStudio.reviewLocalExecution")} · {pending.name}</Button>)}
        {source.extensionBuilds?.map((build) => <div key={build.id} className="flex items-center justify-between gap-2">
          <span>{t("pluginStudio.localDevelopment")} · {build.name} {build.version}</span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={busy}
              onClick={() => void decideExtension(build, build.active ? "restore" : "use")}>
              {t(build.active ? "pluginStudio.stopUsingLocalBuild" : "pluginStudio.useLocalBuild")}
            </Button>
            {build.active && <Button size="sm" variant="outline" disabled={busy} onClick={() => void decideExtension(build, "revoke")}>
              {t("pluginConfigTab.contributionTrustRevoke")}
            </Button>}
          </div>
        </div>)}
        {source.warning && <p role="status">{source.warning}</p>}
      </li>)}
    </ul>
    <HoldWhileClosing>{review && <LocalPluginPackageSheet api={api} preview={review} onClose={() => setReview(null)} onInstalled={() => void update("list")} />}</HoldWhileClosing>
  </div>;
}
