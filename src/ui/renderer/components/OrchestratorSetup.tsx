import { useEffect, useRef, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Loader } from "../../../components/ui/loader.js";
import { useTranslation } from "../../../i18n/react.js";
import { getApi } from "../api-client.js";
import { useOrchestrator } from "../hooks/use-orchestrator.js";
import type { AppSettings } from "../types.js";
import { requestSettingsSection } from "../utils/app-shell-requests.js";
import { OrchestratorModels } from "./OrchestratorModels.js";

/** "Auto" picked in the composer before it is set up: the same models as on the settings page, in the same popup. */
export function OrchestratorSetup({ settings, onOpenProvider, onBack, onDone }: {
  settings: AppSettings;
  onOpenProvider: () => void;
  onBack: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const api = getApi();
  const { orchestrator, failed } = useOrchestrator(api);
  const isOn = orchestrator?.settings.mode === "by-task" && orchestrator.judge !== undefined;
  const [refusal, setRefusal] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // The row that opened this is gone.
  useEffect(() => { headingRef.current?.focus(); }, []);
  const { easy, proposedEasy, judge } = orchestrator
    ? { easy: orchestrator.settings.easy, proposedEasy: orchestrator.proposedEasy, judge: orchestrator.judge } : {};
  const chosenEasy = easy ?? proposedEasy;
  return (
    <section className="min-h-0 space-y-4 overflow-y-auto p-4" aria-labelledby="orchestrator-setup-title" data-testid="orchestrator-setup">
      <div className="space-y-1">
        <h3 ref={headingRef} tabIndex={-1} id="orchestrator-setup-title" className="text-body font-semibold outline-none">{t("agentSetup.modeTitle")}</h3>
        <p className="text-body-sm text-muted-foreground">{t("agentSetup.modeDetail")}</p>
      </div>
      {orchestrator ? (
        <OrchestratorModels api={api} settings={settings} orchestrator={orchestrator} compact turningOn onOpenProviders={onOpenProvider} />
      ) : failed ? <p role="alert" className="text-body-sm ave-mark-destructive">{t("settingsEditor.defaultsFailed")}</p> : <Loader />}
      <p role="status" className="text-body-sm">{isOn ? t("agentSetup.isOn") : ""}</p>
      {refusal === null ? null : <p role="alert" className="text-body-sm ave-mark-destructive">{refusal}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {isOn ? <Button size="sm" onClick={onDone}>{t("agentSetup.done")}</Button> : (
          <>
            {judge && chosenEasy ? (
              <Button size="sm" onClick={() => { void orchestrator?.save({ mode: "by-task", easy: chosenEasy }).then(setRefusal); }} data-testid="orchestrator-turn-on">{t("agentSetup.turnOn")}</Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={onBack}>{t("agentSetup.back")}</Button>
          </>
        )}
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => requestSettingsSection({ tab: "agent-setup" })}>{t("agentSetup.openPage")}</Button>
      </div>
    </section>
  );
}
