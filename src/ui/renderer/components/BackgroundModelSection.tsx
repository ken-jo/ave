import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { compactionModelSelection } from "../../../shared/compaction-model.js";
import { memoryManagerModelSelection } from "../../../shared/memory-manager-model.js";
import type { PermissionJudgeSnapshot } from "../../../shared/permission-judge-settings.js";
import { sameSystemSubagentModel } from "../../../shared/system-subagent-model.js";
import { PERMISSION_JUDGE_CACHE_KEY, useAppSettingsControls, useSettingsEditor } from "../context/SettingsEditorContext.js";
import { requirePersistedResult } from "../hooks/use-settings-persistence.js";
import type { AveApi } from "../types.js";
import { SettingsSection } from "./PageShell.js";
import { SetupRow } from "./SetupRow.js";
import { SystemSubagentModelSelect, type SystemModel } from "./SystemSubagentModelSelect.js";

/** The models the host can run beside chat: one answer for every section of the settings view that offers them. */
function useSystemModelSnapshot(): { snapshot: PermissionJudgeSnapshot | null; failed: boolean } {
  const editor = useSettingsEditor();
  const cache = editor?.cache;
  const settings = editor?.settings;
  const [snapshot, setSnapshot] = useState<PermissionJudgeSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a settings change can connect a provider or remove one.
  useEffect(() => {
    if (!cache) return;
    let latest = 0;
    const read = (fresh = false) => {
      const request = ++latest;
      void cache.load(PERMISSION_JUDGE_CACHE_KEY, () => window.ave.permission.judgeGet(), { fresh }).then((result) => {
        if (request !== latest) return;
        if (result.ok) setSnapshot(result);
        setFailed(!result.ok);
      }).catch(() => { if (request === latest) setFailed(true); });
    };
    const unsubscribe = window.ave?.permission?.onConfigChanged?.(() => read(true));
    read();
    return () => { latest = -1; unsubscribe?.(); };
  }, [cache, settings]);
  return { snapshot, failed };
}

const JOBS = {
  compaction: { field: "compactionModelSelection", id: "compaction-model", texts: "compactionSettings", label: "agentSetup.compaction" },
  "memory-manager": { field: "memoryManagerModelSelection", id: "memory-manager-model", texts: "memoryManagerSettings", label: "agentSetup.memoryManager" },
} as const;

/** The model of one job the host runs beside chat. It follows the chat model until another one is picked. */
function BackgroundModel({ api, job, models: { snapshot, failed }, onSaved, onOpenProviders }: {
  api: AveApi; job: keyof typeof JOBS; models: ReturnType<typeof useSystemModelSnapshot>; onSaved: () => void; onOpenProviders: () => void;
}) {
  const { t } = useTranslation();
  const editor = useSettingsEditor();
  const { field, id, texts, label } = JOBS[job];
  const settings = editor?.settings;
  const saved = useMemo((): { model: SystemModel | null; unavailableLabel?: string } => !settings ? { model: null }
    : job === "compaction" ? compactionModelSelection(settings.llm, settings.marketplace?.installedProviderPresets)
      : { model: memoryManagerModelSelection(settings.llm) }, [job, settings]);
  // The pick shows at once; what is stored takes over when the save has settled.
  const [pending, setPending] = useState<{ model: SystemModel | null } | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const savingRef = useRef(false);
  const { model, unavailableLabel } = pending ? { ...pending, unavailableLabel: undefined } : saved;
  const change = async (next: SystemModel | null) => {
    if (savingRef.current || (JSON.stringify(next) === JSON.stringify(model) && !unavailableLabel)) return;
    savingRef.current = true;
    setPending({ model: next });
    setSaveFailed(false);
    try {
      requirePersistedResult(await api.updateSettings({ llm: { [field]: next } }));
      await editor?.refreshSettings();
      onSaved();
    } catch {
      setSaveFailed(true);
    } finally {
      savingRef.current = false;
      setPending(null);
    }
  };
  const isGone = unavailableLabel !== undefined
    || (model !== null && snapshot !== null && !snapshot.modelOptions.some((option) => sameSystemSubagentModel(option, model)));
  return (
    <SetupRow labelFor={id} label={t(label)} help={t(`${texts}.description`)}>
      <SystemSubagentModelSelect
        id={id}
        snapshot={snapshot}
        value={model ?? undefined}
        {...(unavailableLabel === undefined ? {} : { unavailableSelection: unavailableLabel })}
        unsetLabel={t(`${texts}.currentModel`)}
        placeholder={t(`${texts}.currentModel`)}
        unavailableLabel={t("permissionJudge.modelUnavailableFacts")}
        disabled={!settings || !snapshot}
        onOpenProvider={onOpenProviders}
        onChange={(picked) => { void change(picked ?? null); }}
      />
      {isGone && <p role="alert" data-testid={`${id}-unavailable`} className="text-micro ave-mark-destructive">{t(`${texts}.selectedUnavailable`)}</p>}
      {failed && <p role="alert" className="text-micro ave-mark-destructive">{t("permissionJudge.readFailed")}</p>}
      {saveFailed && <p role="alert" className="text-micro ave-mark-destructive">{t(`${texts}.saveFailed`)}</p>}
    </SetupRow>
  );
}

const ROW_CLASS = "px-4 py-3 first:pt-3 last:pb-3";

/** The rows of the jobs beside chat. Each stays a section of its own, so a link to it still finds it. */
export function BackgroundModelSections({ api, onSaved, onOpenProviders }: { api: AveApi; onSaved: () => void; onOpenProviders: () => void }) {
  const models = useSystemModelSnapshot();
  useAppSettingsControls(["llm-compaction", "llm-memory-manager"]);
  return (
    <>
      <SettingsSection id="llm-compaction" data-setting-id="llm.compactionModelSelection" data-settings-section="llm-compaction" className={ROW_CLASS}>
        <BackgroundModel api={api} job="compaction" models={models} onSaved={onSaved} onOpenProviders={onOpenProviders} />
      </SettingsSection>
      <SettingsSection id="llm-memory-manager" data-setting-id="llm.memoryManagerModelSelection" data-settings-section="llm-memory-manager" className={ROW_CLASS}>
        <BackgroundModel api={api} job="memory-manager" models={models} onSaved={onSaved} onOpenProviders={onOpenProviders} />
      </SettingsSection>
    </>
  );
}
