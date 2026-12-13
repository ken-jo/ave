import { useState } from "react";
import { CheckCircle2, Circle } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import { Switch } from "../../../components/ui/switch.js";
import { SettingsPageHeader, SettingsSection } from "../components/PageShell.js";
import { GUIDE_MILESTONES, guideProgress, isMilestoneComplete } from "../onboarding/getting-started.js";
import { useGettingStarted } from "../onboarding/getting-started-context.js";
import { useSettingsControl } from "../context/SettingsEditorContext.js";
import { ApprovalHelpSample } from "../components/permissions/ApprovalHelpSample.js";

/** Getting Started: the first-step milestones with live completion, a sample of the approval card's help, the sidebar row's
 * visibility, and Welcome replay. */
export function GettingStartedTab() {
  const { t } = useTranslation();
  const guide = useGettingStarted();
  const [visibilityFailed, setVisibilityFailed] = useState(false);
  const [approvalSampleShown, setApprovalSampleShown] = useState(false);
  const state = guide.state;
  const progress = state === null ? null : guideProgress(state);
  // The guide's visibility lives in the host onboarding state, not the settings document, so it registers its own control.
  const visibilityControl = useSettingsControl({
    id: "onboarding.guideHidden",
    section: "getting-started-visibility",
    label: t("gettingStarted.showInSidebar"),
    modified: state?.guideHidden === true,
    loading: state === null,
    reset: async () => {
      if (!(await guide.setHidden(false))) throw new Error("Could not save the Getting Started visibility");
    },
  });

  return (
    <div data-testid="getting-started-tab">
      <SettingsPageHeader title={t("gettingStarted.title")} description={t("gettingStarted.description")} />

      <SettingsSection
        data-settings-section="getting-started-milestones"
        title={t("gettingStarted.milestonesTitle")}
        badge={progress === null ? undefined : (
          <span className="text-dense font-normal text-muted-foreground" data-testid="getting-started:progress">
            {t("gettingStarted.progress", { completed: String(progress.completed), total: String(progress.total) })}
          </span>
        )}
      >
        {state === null ? (
          <p className="text-body-sm text-muted-foreground">{t("gettingStarted.loading")}</p>
        ) : (
          <ul className="space-y-3">
            {GUIDE_MILESTONES.map((milestone) => {
              const done = isMilestoneComplete(state, milestone.id);
              return (
                <li
                  key={milestone.id}
                  className="flex min-w-0 items-start gap-3"
                  data-testid={`getting-started:milestone-${milestone.id}`}
                  data-complete={done ? "true" : "false"}
                >
                  {done
                    ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
                    : <Circle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />}
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="text-body-sm font-medium">
                      {t(milestone.titleKey)}
                      <span className="sr-only">
                        {" "}{t(done ? "gettingStarted.statusDone" : "gettingStarted.statusTodo")}
                      </span>
                    </p>
                    <p className="text-body-sm text-muted-foreground">{t(milestone.bodyKey)}</p>
                    <div className="flex flex-wrap gap-2 pt-1">
                      {milestone.links.map((link) => (
                        <Button
                          key={link.destination}
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => guide.open(link.destination)}
                          data-testid={`getting-started:open-${link.destination}`}
                        >
                          {t(link.labelKey)}
                        </Button>
                      ))}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </SettingsSection>

      <SettingsSection data-settings-section="getting-started-approvals" title={t("gettingStarted.approvalsTitle")}>
        <p className="text-body-sm text-muted-foreground">{t("gettingStarted.approvalsBody")}</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-expanded={approvalSampleShown}
          onClick={() => setApprovalSampleShown((shown) => !shown)}
          data-testid="getting-started:approval-sample"
        >
          {t(approvalSampleShown ? "gettingStarted.hideApprovalSample" : "gettingStarted.showApprovalSample")}
        </Button>
        {approvalSampleShown ? <ApprovalHelpSample /> : null}
      </SettingsSection>

      <SettingsSection data-settings-section="getting-started-visibility" title={t("gettingStarted.visibilityTitle")}>
        <div className="flex items-center justify-between gap-4 text-body-sm" {...visibilityControl}>
          <span id="getting-started-show-in-sidebar">{t("gettingStarted.showInSidebar")}</span>
          <Switch
            checked={state !== null && !state.guideHidden}
            disabled={state === null}
            onCheckedChange={(checked) => {
              setVisibilityFailed(false);
              void guide.setHidden(!checked).then((saved) => setVisibilityFailed(!saved));
            }}
            aria-labelledby="getting-started-show-in-sidebar"
            data-testid="getting-started:show-in-sidebar"
          />
        </div>
        {progress?.allComplete ? (
          <p className="text-body-sm text-muted-foreground">{t("gettingStarted.allDone")}</p>
        ) : null}
        {visibilityFailed ? <p role="alert" className="text-body-sm text-destructive">{t("gettingStarted.saveFailed")}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={guide.replayWelcome} data-testid="getting-started:replay-welcome">
            {t("gettingStarted.replayWelcome")}
          </Button>
        </div>
      </SettingsSection>

      <SettingsSection data-settings-section="getting-started-extras" title={t("gettingStarted.extrasTitle")}>
        <p className="text-body-sm text-muted-foreground">{t("gettingStarted.documentEngineBody")}</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => guide.open("document-engine")}
          data-testid="getting-started:open-document-engine"
        >
          {t("gettingStarted.openDocumentEngine")}
        </Button>
      </SettingsSection>
    </div>
  );
}
