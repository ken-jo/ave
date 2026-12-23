import { useState } from "react";
import { Segmented } from "../../../components/ui/segmented.js";
import { Switch } from "../../../components/ui/switch.js";
import { useTranslation } from "../../../i18n/react.js";
import { DEFAULT_ORCHESTRATOR_SETTINGS, type OrchestratorSettings } from "../../../shared/orchestrator.js";
import { BackgroundModelSections } from "../components/BackgroundModelSection.js";
import { MemoryEmbeddingsSection } from "../components/MemoryEmbeddingsSection.js";
import { OrchestratorModels } from "../components/OrchestratorModels.js";
import { SettingsPageHeader, SettingsSection } from "../components/PageShell.js";
import { useAppSettingsControls, useSettingsControls, useSettingsEditor } from "../context/SettingsEditorContext.js";
import { useOrchestrator, type Orchestrator } from "../hooks/use-orchestrator.js";
import type { AppSettings, AveApi } from "../types.js";

const BACKGROUND_SWITCHES = [
  { field: "memoryRetrievalEmbeddings", testId: "memory-retrieval-embeddings-toggle", label: "chatTab.memoryRetrievalEmbeddingsLabel", hint: "chatTab.memoryRetrievalEmbeddingsHint" },
  { field: "idlePreferenceRefresh", testId: "idle-preference-refresh-toggle", label: "chatTab.idleRefreshLabel", hint: "chatTab.idleRefreshHint" },
  { field: "idleMemoryConsolidation", testId: "idle-memory-consolidation-toggle", label: "chatTab.idleMemoryConsolidationLabel", hint: "chatTab.idleMemoryConsolidationHint" },
] as const;
type BackgroundSwitch = (typeof BACKGROUND_SWITCHES)[number]["field"];

export interface AgentSetupTabProps {
  api: AveApi;
  background: Readonly<Record<BackgroundSwitch, { on: boolean; set: (on: boolean) => void }>>;
  settingsLoaded: boolean;
  onSaved: () => void;
  onOpenProviders: () => void;
}

/** Which model does which of the app's own jobs. */
export function AgentSetupTab({ api, background, settingsLoaded, onSaved, onOpenProviders }: AgentSetupTabProps) {
  const { t } = useTranslation();
  const settings = useSettingsEditor()?.settings;
  const { orchestrator, failed } = useOrchestrator(api);
  useAppSettingsControls(["agent-background"]);
  return (
    <div>
      <SettingsPageHeader title={t("agentSetup.title")} description={t("agentSetup.description")} />
      <SettingsSection data-settings-section="agent-orchestrator" title={t("agentSetup.modeTitle")} description={t("agentSetup.modeDetail")}>
        {failed ? <p role="alert" className="text-body-sm text-destructive">{t("settingsEditor.defaultsFailed")}</p> : null}
        {orchestrator && settings
          ? <OrchestratorSection api={api} settings={settings} orchestrator={orchestrator} onOpenProviders={onOpenProviders} /> : null}
      </SettingsSection>
      <BackgroundModelSections api={api} onSaved={onSaved} onOpenProviders={onOpenProviders} />
      <SettingsSection>
        <MemoryEmbeddingsSection api={api.memoryMap} onOpenProviders={onOpenProviders} />
      </SettingsSection>
      <SettingsSection data-settings-section="agent-background" title={t("agentSetup.backgroundTitle")}>
        {BACKGROUND_SWITCHES.map(({ field, testId, label, hint }) => (
          <SwitchRow key={field} id={`features.${field}`} testId={testId} label={t(label)} hint={t(hint)} on={background[field].on}
            disabled={!settingsLoaded} onChange={background[field].set} />
        ))}
      </SettingsSection>
    </div>
  );
}

function OrchestratorSection({ api, settings, orchestrator, onOpenProviders }: {
  api: AveApi; settings: AppSettings; orchestrator: Orchestrator; onOpenProviders: () => void;
}) {
  const { t } = useTranslation();
  const { settings: { mode, easy, judge, raise }, proposedEasy } = orchestrator;
  // Asked for before a judge or an easy model was there: the last missing pick turns it on.
  const [turningOn, setTurningOn] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const save = async (change: Partial<OrchestratorSettings>) => {
    const refused = await orchestrator.save(change);
    setRefusal(refused);
    return refused;
  };
  const reset = (change: Partial<OrchestratorSettings>) => async () => {
    const refused = await orchestrator.save(change);
    if (refused !== null) throw new Error(refused);
  };
  useSettingsControls([
    { id: "orchestrator.mode", section: "agent-orchestrator", label: t("agentSetup.mode"), modified: mode !== DEFAULT_ORCHESTRATOR_SETTINGS.mode, reset: reset({ mode: "same" }) },
    { id: "orchestrator.easy", section: "agent-orchestrator", label: t("agentSetup.easy"), modified: easy !== undefined, reset: reset({ easy: undefined, mode: "same" }) },
    { id: "orchestrator.judge", section: "agent-orchestrator", label: t("agentSetup.judge"), modified: judge !== undefined, reset: reset({ judge: undefined, mode: "same" }) },
    { id: "orchestrator.raise", section: "agent-orchestrator", label: t("agentSetup.raise"), modified: raise !== DEFAULT_ORCHESTRATOR_SETTINGS.raise, reset: reset({ raise: true }) },
  ]);
  const chosenEasy = easy ?? proposedEasy;
  const isOn = mode === "by-task" && easy !== undefined && orchestrator.judge !== undefined;
  if (isOn && turningOn) setTurningOn(false);
  const chooseMode = (next: "same" | "by-task") => {
    setTurningOn(false);
    if (next === "same") void save({ mode: "same" });
    else if (orchestrator.judge && chosenEasy) void save({ mode: "by-task", easy: chosenEasy });
    else setTurningOn(true);
  };
  return (
    <div className="space-y-4">
      <div data-setting-id="orchestrator.mode" className="space-y-1">
        <Segmented
          aria-label={t("agentSetup.mode")}
          value={isOn || turningOn ? "by-task" : "same"}
          onValueChange={chooseMode}
          wrap
          options={[
            { value: "same", label: t("agentSetup.same"), testId: "agent-setup-same" },
            { value: "by-task", label: t("agentSetup.byTask"), testId: "agent-setup-by-task" },
          ]}
        />
        <p role="status" className="text-micro text-muted-foreground">
          {isOn ? t("agentSetup.isOn") : turningOn ? t(orchestrator.judge ? "agentSetup.needsEasy" : "agentSetup.needsJudge") : ""}
        </p>
      </div>
      <OrchestratorModels api={api} settings={settings} orchestrator={orchestrator} turningOn={turningOn} onOpenProviders={onOpenProviders} />
      <SwitchRow id="orchestrator.raise" testId="agent-setup-raise" label={t("agentSetup.raise")} hint={t("agentSetup.raiseDetail")} on={raise}
        onChange={(on) => { void save({ raise: on }); }} />
      {refusal === null ? null : <p role="alert" className="text-body-sm text-destructive">{refusal}</p>}
    </div>
  );
}

function SwitchRow({ id, testId, label, hint, on, disabled = false, onChange }: {
  id: string; testId: string; label: string; hint: string; on: boolean; disabled?: boolean; onChange: (on: boolean) => void;
}) {
  return (
    <div className="flex items-start gap-3" data-setting-row={id}>
      <Switch checked={on} disabled={disabled} aria-label={label} data-testid={testId} data-setting-id={id} className="mt-0.5 shrink-0"
        onCheckedChange={(checked) => onChange(checked === true)} />
      <div className="min-w-0 space-y-0.5">
        <p className="text-body-sm font-medium">{label}</p>
        <p className="text-dense text-muted-foreground">{hint}</p>
      </div>
    </div>
  );
}
