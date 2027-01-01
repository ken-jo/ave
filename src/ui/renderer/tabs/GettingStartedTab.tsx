import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Circle } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import { Switch } from "../../../components/ui/switch.js";
import { SettingsPageHeader, SettingsSection } from "../components/PageShell.js";
import { GUIDE_MILESTONES, guideProgress, isMilestoneComplete } from "../onboarding/getting-started.js";
import { SURFACE_GUIDES, SURFACE_GUIDE_IDS } from "../onboarding/surface-guides.js";
import { RELEASE_NOTES } from "../onboarding/release-notes.js";
import { useGettingStarted } from "../onboarding/getting-started-context.js";
import { useSettingsControl } from "../context/SettingsEditorContext.js";
import { ApprovalHelpSample } from "../components/permissions/ApprovalHelpSample.js";

/**
 * Getting Started: the first-step milestones with live completion, the surface guides on demand, the switch for automatic
 * guides and tips, the sidebar row's visibility, and Welcome replay.
 */
export function GettingStartedTab() {
  const { t } = useTranslation();
  const guide = useGettingStarted();
  const [visibilityFailed, setVisibilityFailed] = useState(false);
  // Focus handed on to the guide (Welcome finishing into it) lands on the guide itself once it is drawn.
  const rootRef = useRef<HTMLElement>(null);
  const { focusRequestSeq, takeFocusRequest } = guide;
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new request is taken once, here or on the guide's next mount.
  useEffect(() => {
    if (takeFocusRequest()) rootRef.current?.focus();
  }, [focusRequestSeq, takeFocusRequest]);
  const [tipsFailed, setTipsFailed] = useState(false);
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

  const tipsControl = useSettingsControl({
    id: "onboarding.tipsEnabled",
    section: "getting-started-guides",
    label: t("gettingStarted.tipsEnabled"),
    modified: state?.tipsEnabled === false,
    loading: state === null,
    reset: async () => {
      if (!(await guide.setTipsEnabled(true))) throw new Error("Could not save the automatic guides setting");
    },
  });

  return (
    <section ref={rootRef} tabIndex={-1} aria-label={t("gettingStarted.title")} className="outline-none" data-testid="getting-started-tab">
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
                    ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success-fill" aria-hidden />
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

      <SettingsSection data-settings-section="getting-started-guides" title={t("gettingStarted.guidesTitle")}>
        <p className="text-body-sm text-muted-foreground">{t("gettingStarted.guidesDescription")}</p>
        <ul className="divide-y divide-divider">
          {SURFACE_GUIDE_IDS.map((lesson) => {
            const name = t(SURFACE_GUIDES[lesson].titleKey);
            return (
              <li key={lesson} className="flex min-w-0 items-center justify-between gap-4 py-2 text-body-sm">
                <span className="min-w-0 truncate">{name}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={(event) => guide.replayGuide(lesson, event.currentTarget)}
                  aria-label={t("gettingStarted.showGuideLabel", { guide: name })}
                  data-testid={`getting-started:guide-${lesson}`}
                >
                  {t("gettingStarted.showGuide")}
                </Button>
              </li>
            );
          })}
        </ul>
        <div className="flex items-start justify-between gap-4 text-body-sm" {...tipsControl}>
          <div className="min-w-0 space-y-1">
            <span id="getting-started-tips-enabled" className="block">{t("gettingStarted.tipsEnabled")}</span>
            <span id="getting-started-tips-enabled-help" className="block text-muted-foreground">{t("gettingStarted.tipsEnabledHelp")}</span>
          </div>
          <Switch
            checked={state?.tipsEnabled === true}
            disabled={state === null}
            onCheckedChange={(checked) => {
              setTipsFailed(false);
              void guide.setTipsEnabled(checked).then((saved) => setTipsFailed(!saved));
            }}
            aria-labelledby="getting-started-tips-enabled"
            aria-describedby="getting-started-tips-enabled-help"
            data-testid="getting-started:tips-enabled"
          />
        </div>
        {tipsFailed ? (
          <p role="alert" className="text-body-sm ave-mark-destructive" data-testid="getting-started:tips-save-failed">
            {t("gettingStarted.saveFailed")}
          </p>
        ) : null}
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
        {visibilityFailed ? <p role="alert" className="text-body-sm ave-mark-destructive">{t("gettingStarted.saveFailed")}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={guide.replayWelcome} data-testid="getting-started:replay-welcome">
            {t("gettingStarted.replayWelcome")}
          </Button>
        </div>
      </SettingsSection>

      {guide.whatsNew ? (
        <SettingsSection data-settings-section="getting-started-release-notes" title={t("releaseNotes.title", { version: RELEASE_NOTES[guide.whatsNew].version })}>
          <ul className="divide-y divide-divider">
            {RELEASE_NOTES[guide.whatsNew].items.map(({ titleKey, bodyKey }) => (
              <li key={titleKey} className="space-y-1 py-2 text-body-sm">
                <h4 className="font-medium">{t(titleKey)}</h4>
                <p className="text-muted-foreground">{t(bodyKey)}</p>
              </li>
            ))}
          </ul>
        </SettingsSection>
      ) : null}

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
    </section>
  );
}
