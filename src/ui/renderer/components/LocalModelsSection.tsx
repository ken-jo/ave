import { useCallback, useEffect, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Segmented } from "../../../components/ui/segmented.js";
import { useTranslation } from "../../../i18n/react.js";
import type { I18nContextValue } from "../../../i18n/react.js";
import { formatBytes } from "../../../lib/turn-summary-format.js";
import { getLlmVendorSettings, llmRouteModel } from "../../../shared/llm-vendor-defaults.js";
import { LOCAL_MODEL_JOBS, saysSafeguardsRemoved, type OfferedModel } from "../../../shared/local-models.js";
import type { EmbeddingNamespace } from "../../../shared/memory-map.js";
import type { ModelKind } from "../../../shared/model-kind.js";
import type { PermissionJudgeSettings } from "../../../shared/permission-judge-settings.js";
import { PERMISSION_JUDGE_CACHE_KEY, useSettingsEditor } from "../context/SettingsEditorContext.js";
import { useLocalModels } from "../hooks/use-local-models.js";
import type { Orchestrator } from "../hooks/use-orchestrator.js";
import type { AppSettings, AveApi } from "../types.js";
import { LocalModelPanel, LocalServerNotice, OfferedModels } from "./LocalModelDownloads.js";
import { KIND_LABEL_KEYS } from "./ModelPickerList.js";
import { SettingsSection } from "./PageShell.js";
import { SafeguardsRemoved } from "./SafeguardsRemoved.js";
import { SETUP_ROWS_CLASS, SetupRow } from "./SetupRow.js";

/** Uses that are not part of the settings this page already has. */
interface OtherUses {
  embedding: EmbeddingNamespace | null;
  judge: PermissionJudgeSettings | null;
}

/** The rows of the settings that use a model of this computer. */
function usesOf({ llm }: AppSettings, orchestrator: Orchestrator | null, { embedding, judge }: OtherUses, name: string, t: I18nContextValue["t"]): string[] {
  const isIt = (ref: { vendor: string; model: string } | null | undefined) => ref?.vendor === "ollama" && ref.model === name;
  const easy = orchestrator?.settings.easy;
  return [
    ...(llm.provider === "ollama" && llmRouteModel(getLlmVendorSettings(llm.vendors, "ollama")) === name ? [t("localModels.useChat")] : []),
    ...(easy?.kind === "api" && isIt(easy) ? [t("agentSetup.easy")] : []),
    ...(orchestrator?.judges.some(({ ref }) => isIt(ref)) ? [t("agentSetup.judge")] : []),
    ...(isIt(orchestrator?.filterJudge) ? [t("safetyFilter.title")] : []),
    ...(isIt(llm.compactionModelSelection) ? [t("agentSetup.compaction")] : []),
    ...(isIt(llm.memoryManagerModelSelection) ? [t("agentSetup.memoryManager")] : []),
    ...(llm.fallbackChain.some(({ provider, model }) => isIt({ vendor: provider, model })) ? [t("llmTab.fallbackTitle")] : []),
    ...(isIt(judge?.model) ? [t("permissionJudge.reviewerModel")] : []),
    ...(judge?.chain.some((stage) => "model" in stage && isIt(stage.model)) ? [t("permissionJudge.chainSetting")] : []),
    ...(embedding?.source === "provider" && isIt({ vendor: embedding.providerId ?? "", model: embedding.modelId }) ? [t("memoryEmbeddings.title")] : []),
  ];
}

/** The models downloaded from here, and the list to download more from. */
export function LocalModelsSection({ api, settings, orchestrator }: {
  api: AveApi; settings: AppSettings | null | undefined; orchestrator: Orchestrator | null;
}) {
  const { t } = useTranslation();
  const models = useLocalModels(api);
  const { status, error } = models;
  const [job, setJob] = useState<ModelKind | null>(null);
  const [model, setModel] = useState<OfferedModel | null>(null);
  const [leaving, setLeaving] = useState<string | null>(null);
  const [otherUses, setOtherUses] = useState<OtherUses>({ embedding: null, judge: null });
  const cache = useSettingsEditor()?.cache;
  /** The page takes the answer that other sections already asked for; a deletion asks again. */
  const readOtherUses = useCallback(async (options?: { fresh: boolean }) => {
    const readJudge = () => window.ave.permission.judgeGet();
    const [memory, judge] = await Promise.all([
      api.memoryMap.settingsGet().catch(() => null), (cache ? cache.load(PERMISSION_JUDGE_CACHE_KEY, readJudge, options) : readJudge()).catch(() => null),
    ]);
    setOtherUses({ embedding: memory?.ok ? memory.value.namespace : null, judge: judge?.ok ? judge.settings : null });
  }, [api, cache]);
  useEffect(() => { void readOtherUses(); }, [readOtherUses]);
  const running = status?.download?.state === "running" ? status.download : null;
  return (
    <SettingsSection data-settings-section="local-models" title={t("localModels.title")} description={t("localModels.description")}>
      <div className="space-y-4" data-settings-transient="local-models">
        <div className={SETUP_ROWS_CLASS} data-testid="local-models-owned">
          {status?.owned.length ? status.owned.map(({ name, job: kind, bytes }) => {
            const uses = settings ? usesOf(settings, orchestrator, otherUses, name, t) : [];
            return (
              <div key={name} className="space-y-2 px-4 py-3" data-local-model={name}>
                <SetupRow label={name} detail={(
                  <span className="flex flex-wrap items-center gap-x-2">
                    {`${t(KIND_LABEL_KEYS[kind])} · Ollama · ${formatBytes(bytes)}${uses.length > 0 ? ` · ${t("localModels.inUse")}` : ""}`}
                    {saysSafeguardsRemoved(name) ? <SafeguardsRemoved /> : null}
                  </span>
                )} inline>
                  <Button type="button" size="sm" variant="outline" disabled={status.server !== "running"} aria-label={t("localModels.removeModel", { model: name })}
                    onClick={() => { void readOtherUses({ fresh: true }).then(() => setLeaving(name)); }}>{t("common.delete")}</Button>
                </SetupRow>
                {leaving === name ? (
                  <div className="space-y-2" role="alert">
                    <p className="text-body-sm wrap-anywhere">
                      {uses.length > 0 ? t("localModels.removeUsed", { uses: uses.join(", ") }) : t("localModels.removeAsk", { size: formatBytes(bytes) })}
                    </p>
                    <div className="flex gap-2">
                      <Button type="button" size="sm" variant="destructive" onClick={() => { setLeaving(null); void models.remove(name); }}>{t("localModels.removeNow")}</Button>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setLeaving(null)}>{t("common.cancel")}</Button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          }) : <p className="px-4 py-3 text-body-sm text-muted-foreground">{t("localModels.none")}</p>}
        </div>
        {error && !model ? <p role="alert" className="text-body-sm text-destructive">{t("localModels.error.failed")}</p> : null}
        {job === null ? (
          <>
            {running ? <p role="status" className="text-body-sm wrap-anywhere">{t("localModels.running", { model: running.repo })}</p> : null}
            <LocalServerNotice api={api} models={models} />
            {status?.server === "running" ? (
              <Button type="button" size="sm" variant="outline" onClick={() => setJob(running?.job ?? "embedding")} data-testid="local-models-open">{t("localModels.getModels")}</Button>
            ) : null}
          </>
        ) : model ? (
          <LocalModelPanel api={api} model={model} job={job} models={models} onBack={() => setModel(null)} className="rounded-lg border bg-card p-4" />
        ) : (
          <div className="space-y-3 rounded-lg border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Segmented wrap aria-label={t("localModels.job")} value={job} onValueChange={setJob}
                options={LOCAL_MODEL_JOBS.map((value) => ({ value, label: t(KIND_LABEL_KEYS[value]) }))} />
              <Button type="button" size="sm" variant="ghost" onClick={() => setJob(null)}>{t("common.close")}</Button>
            </div>
            <OfferedModels key={job} api={api} job={job} models={models} open onOpen={setModel} />
          </div>
        )}
      </div>
    </SettingsSection>
  );
}
