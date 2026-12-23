import { useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Segmented } from "../../../components/ui/segmented.js";
import { Switch } from "../../../components/ui/switch.js";
import { useTranslation } from "../../../i18n/react.js";
import { DEFAULT_ORCHESTRATOR_SETTINGS, type OrchestratorSettings } from "../../../shared/orchestrator.js";
import { AgentPresetsSection } from "../components/AgentPresetsSection.js";
import { BackgroundModelSections } from "../components/BackgroundModelSection.js";
import { LocalModelsSection } from "../components/LocalModelsSection.js";
import { MemoryEmbeddingsSection } from "../components/MemoryEmbeddingsSection.js";
import { OrchestratorModels } from "../components/OrchestratorModels.js";
import { SafetyFilterSection } from "../components/SafetyFilterSection.js";
import { SettingsPageHeader, SettingsSection } from "../components/PageShell.js";
import { SETUP_ROWS_CLASS, SetupRow } from "../components/SetupRow.js";
import { useAppSettingsControls, useSettingsControls, useSettingsEditor } from "../context/SettingsEditorContext.js";
import { useOrchestrator, type Orchestrator } from "../hooks/use-orchestrator.js";
import type { AppSettings, AveApi } from "../types.js";
import { requestSettingsSection } from "../utils/app-shell-requests.js";

const BACKGROUND_SWITCHES = [
  { field: "memoryRetrievalEmbeddings", testId: "memory-retrieval-embeddings-toggle", label: "chatTab.memoryRetrievalEmbeddingsLabel", hint: "chatTab.memoryRetrievalEmbeddingsHint", experimental: true },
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
      {orchestrator && settings ? <AgentPresetsSection api={api} settings={settings} orchestrator={orchestrator} onSaved={onSaved} /> : null}
      {orchestrator && settings
        ? <OrchestratorSection api={api} settings={settings} orchestrator={orchestrator} onOpenProviders={onOpenProviders} />
        : (
          <SettingsSection data-settings-section="agent-orchestrator" title={t("agentSetup.orchestrator")} description={t("agentSetup.modeDetail")}>
            {failed ? <p role="alert" className="text-body-sm text-destructive">{t("settingsEditor.defaultsFailed")}</p> : null}
          </SettingsSection>
        )}
      <SafetyFilterSection api={api} settings={settings} onOpenProviders={onOpenProviders} />
      <SettingsSection data-settings-section="agent-background" title={t("agentSetup.others")}>
        <div className="space-y-4">
          <div className={SETUP_ROWS_CLASS}>
            <div className="px-4 py-3">
              <SetupRow label={t("agentSetup.review")} detail={t("agentSetup.reviewDetail")} inline>
                <Button type="button" size="sm" variant="outline" onClick={() => requestSettingsSection({ tab: "permissions" })}>{t("agentSetup.reviewOpen")}</Button>
              </SetupRow>
            </div>
            <BackgroundModelSections api={api} onSaved={onSaved} onOpenProviders={onOpenProviders} />
          </div>
          <MemoryEmbeddingsSection api={api.memoryMap} onOpenProviders={onOpenProviders} />
          <div className={SETUP_ROWS_CLASS}>
            {BACKGROUND_SWITCHES.map(({ field, testId, label, hint, ...row }) => (
              <SwitchRow key={field} id={`features.${field}`} testId={testId} label={t(label)} hint={t(hint)} on={background[field].on} experimental={"experimental" in row}
                disabled={!settingsLoaded} onChange={background[field].set} />
            ))}
          </div>
        </div>
      </SettingsSection>
      <LocalModelsSection api={api} settings={settings} orchestrator={orchestrator} />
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
  const byTask = isOn || turningOn;
  return (
    <SettingsSection data-settings-section="agent-orchestrator" title={t("agentSetup.orchestrator")} description={t("agentSetup.modeDetail")}
      actions={(
        <div data-setting-id="orchestrator.mode">
          <Segmented
            aria-label={t("agentSetup.mode")}
            value={byTask ? "by-task" : "same"}
            onValueChange={chooseMode}
            wrap
            options={[
              { value: "same", label: t("agentSetup.same"), testId: "agent-setup-same" },
              { value: "by-task", label: t("agentSetup.byTask"), testId: "agent-setup-by-task" },
            ]}
          />
        </div>
      )}>
      <OrchestratorModels api={api} settings={settings} orchestrator={orchestrator} byTask={byTask} turningOn={turningOn} onOpenProviders={onOpenProviders}>
        <SwitchRow id="orchestrator.raise" testId="agent-setup-raise" label={t("agentSetup.raise")} hint={t("agentSetup.raiseDetail")} on={raise}
          onChange={(on) => { void save({ raise: on }); }} />
      </OrchestratorModels>
      <p role="status" className="mt-2 text-micro text-muted-foreground">
        {isOn ? t("agentSetup.isOn") : turningOn ? t(orchestrator.judge ? "agentSetup.needsEasy" : "agentSetup.needsJudge") : ""}
      </p>
      {refusal === null ? null : <p role="alert" className="text-body-sm text-destructive">{refusal}</p>}
    </SettingsSection>
  );
}

function SwitchRow({ id, testId, label, hint, on, experimental = false, disabled = false, onChange }: {
  id: string; testId: string; label: string; hint: string; on: boolean; experimental?: boolean; disabled?: boolean; onChange: (on: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="px-4 py-3" data-setting-row={id}>
      <SetupRow label={label} badge={experimental ? t("chatTab.experimentalBadge") : undefined} detail={hint} inline>
        <Switch checked={on} disabled={disabled} aria-label={label} data-testid={testId} data-setting-id={id} onCheckedChange={(checked) => onChange(checked === true)} />
      </SetupRow>
    </div>
  );
}
