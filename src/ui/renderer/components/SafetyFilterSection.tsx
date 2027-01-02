import { useId, useMemo, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { NativeSelect, NativeSelectOption } from "../../../components/ui/native-select.js";
import { Slider } from "../../../components/ui/slider.js";
import { Switch } from "../../../components/ui/switch.js";
import { cn } from "../../../lib/utils.js";
import { useTranslation } from "../../../i18n/react.js";
import { hasLoopbackAddress } from "../../../shared/decision-model.js";
import { DEFAULT_SAFETY_FILTER_SETTINGS, SAFETY_FILTER_HIDE, SAFETY_FILTER_WARN_FROM, type SafetyFilterSettings } from "../../../shared/safety-filter.js";
import { isSubscriptionRuntimeId } from "../../../shared/subscription-runtime.js";
import { systemSubagentModelKey } from "../../../shared/system-subagent-model.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import { useSettingsControls } from "../context/SettingsEditorContext.js";
import { choiceOfRow } from "../hooks/use-conversation-model.js";
import { useModelCatalog } from "../hooks/use-model-catalog.js";
import type { JudgeDraft } from "../hooks/use-orchestrator.js";
import { useSafetyFilter, type SafetyFilter } from "../hooks/use-safety-filter.js";
import type { AppSettings, AveApi } from "../types.js";
import { rowModelChoices, type UnifiedModelOption } from "../utils/model-options.js";
import { destinationOf, JudgeConsent, optionOfJudge } from "./OrchestratorModels.js";
import { SettingsSection } from "./PageShell.js";
import { SETUP_ROWS_CLASS, SetupRow } from "./SetupRow.js";
import { UnifiedModelSelect } from "./UnifiedModelSelect.js";

const SECTION = "agent-safety-filter";
const percent = (part: number) => Math.round(part * 100);

const LIMIT_SECONDS = TOOL_TIMEOUT_POLICY.safetyFilterMs / 1000;

/** Which model reads web pages and tool results before the agent does, and what happens to what it finds. */
export function SafetyFilterSection({ api, settings, onOpenProviders }: { api: AveApi; settings: AppSettings | null | undefined; onOpenProviders: () => void }) {
  const { t } = useTranslation();
  const filter = useSafetyFilter(api);
  if (!filter || !settings) return <SettingsSection data-settings-section="agent-safety-filter" title={t("safetyFilter.title")} description={t("safetyFilter.description")}>{null}</SettingsSection>;
  return <SafetyFilterRows api={api} appSettings={settings} filter={filter} onOpenProviders={onOpenProviders} />;
}

function SafetyFilterRows({ api, appSettings, filter, onOpenProviders }: { api: AveApi; appSettings: AppSettings; filter: SafetyFilter; onOpenProviders: () => void }) {
  const { t } = useTranslation();
  const id = useId();
  const { settings, judge, models } = filter;
  const catalog = useModelCatalog(appSettings, { otherKinds: true });
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [draft, setDraft] = useState<(JudgeDraft & { option: UnifiedModelOption }) | null>(null);
  // Switched on before a model was there: the pick turns it on.
  const [turningOn, setTurningOn] = useState(false);
  const [dragged, setDragged] = useState<number | null>(null);

  const judgeOption = useMemo(() => judge && optionOfJudge(judge.ref), [judge]);
  const choices = useMemo(() => {
    const rows = rowModelChoices(catalog, judgeOption ? [judgeOption] : []);
    return { ...rows, options: rows.options.map((option) => isSubscriptionRuntimeId(option.providerId) ? { ...option, blocked: t("modelPicker.noSubscription") } : option) };
  }, [catalog, judgeOption, t]);

  const run = async (change: () => Promise<string | null>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    const refused = await change();
    setBusy(false);
    setRefusal(refused);
    return refused === null;
  };
  const save = (change: Partial<SafetyFilterSettings>) => run(() => filter.save(change));
  const withOn = turningOn ? { on: true } : {};
  const pick = (value: string) => run(async () => {
    const choice = choiceOfRow(value);
    const result = choice && await api.chatRoute(choice).catch(() => null);
    const option = choices.options.find((candidate) => candidate.value === value);
    if (!result?.ok || result.route.kind !== "api" || !option) return t("modelPicker.saveFailed");
    const { route } = result;
    const known = models.find(({ ref }) => systemSubagentModelKey(ref) === systemSubagentModelKey(route));
    if (!known) { setDraft({ route, option, kinds: option.kinds }); return null; }
    const refused = await filter.save({ judge: known.ref, ...withOn });
    if (refused === null) setTurningOn(false);
    return refused;
  });
  const chooseOn = (on: boolean) => {
    setRefusal(null);
    if (on && !judge) { setTurningOn(true); return; }
    setTurningOn(false);
    setDraft(null);
    if (settings.on !== on) void save({ on });
  };

  const reset = (change: Partial<SafetyFilterSettings>) => async () => {
    const refused = await filter.save(change);
    if (refused !== null) throw new Error(refused);
  };
  const { web, extensions, hideFrom, unchecked } = DEFAULT_SAFETY_FILTER_SETTINGS;
  useSettingsControls([
    { id: "safetyFilter.on", section: SECTION, label: t("safetyFilter.title"), modified: settings.on, reset: reset({ on: false }) },
    { id: "safetyFilter.judge", section: SECTION, label: t("agentSetup.judge"), modified: settings.judge !== undefined, reset: reset({ judge: undefined, on: false }) },
    { id: "safetyFilter.web", section: SECTION, label: t("safetyFilter.web"), modified: settings.web !== web, reset: reset({ web }) },
    { id: "safetyFilter.extensions", section: SECTION, label: t("safetyFilter.extensions"), modified: settings.extensions !== extensions, reset: reset({ extensions }) },
    { id: "safetyFilter.hideFrom", section: SECTION, label: t("safetyFilter.hideFrom"), modified: settings.hideFrom !== hideFrom, reset: reset({ hideFrom }) },
    { id: "safetyFilter.unchecked", section: SECTION, label: t("safetyFilter.unchecked"), modified: settings.unchecked !== unchecked, reset: reset({ unchecked }) },
  ]);

  const isOn = settings.on && judge !== undefined;
  const shown = isOn || turningOn;
  const rowClass = cn("px-4 py-3", !shown && "opacity-(--opacity-half)");
  const judgeDetail = !judge || !judgeOption ? t("safetyFilter.judgeHint")
    : judge.runsOnThisComputer ? t("safetyFilter.judgeLocal")
      : t("safetyFilter.judgeSends", { destination: judge.ref.route
        ? destinationOf(judgeOption, { kind: "api", ...judge.ref, route: judge.ref.route }) : judgeOption.providerLabel });
  const { answeredMs } = filter;
  const answered = answeredMs === null || busy ? "" : t(answeredMs > TOOL_TIMEOUT_POLICY.safetyFilterMs ? "safetyFilter.tooSlow" : "agentSetup.answered", { seconds: (answeredMs / 1000).toFixed(1), limit: LIMIT_SECONDS });
  return (
    <SettingsSection data-settings-section="agent-safety-filter" title={t("safetyFilter.title")} description={t("safetyFilter.description")}
      actions={(
        <Switch className="after:right-0" checked={shown} aria-label={t("safetyFilter.title")} data-testid="safety-filter-on" data-setting-id="safetyFilter.on"
          onCheckedChange={(checked) => chooseOn(checked === true)} />
      )}>
      <div className={SETUP_ROWS_CLASS} aria-busy={busy}>
        <div data-setting-id="safetyFilter.judge" className={cn("space-y-3", rowClass)}>
          <SetupRow labelFor={`${id}-judge`} label={t("agentSetup.judge")} detail={draft ? undefined : judgeDetail}>
            <UnifiedModelSelect
              job="decision"
              triggerId={`${id}-judge`}
              testId="safety-filter-judge"
              runsOnThisComputer={!draft && judge?.runsOnThisComputer === true}
              options={choices.options}
              tabs={choices.tabs}
              value={draft?.option.value ?? judgeOption?.value ?? ""}
              placeholder={t("agentSetup.choose")}
              disabled={draft !== null}
              openRequested={turningOn && !judge && !draft}
              onValueChange={(value) => { void pick(value); }}
              onOpenProvider={onOpenProviders}
            />
          </SetupRow>
          {draft ? (
            <JudgeConsent
              use="tool-results"
              destination={destinationOf(draft.option, draft.route)}
              model={draft.option.modelId}
              mayBeLocal={hasLoopbackAddress({ ...draft.route, wire: "chat" })}
              busy={busy}
              onCancel={() => { setDraft(null); setTurningOn(false); setRefusal(null); }}
              onConfirm={({ runsOnThisComputer, consent }) => {
                void run(() => filter.add(draft, { runsOnThisComputer, consent }, withOn)).then((added) => { if (added) { setDraft(null); setTurningOn(false); } });
              }}
            />
          ) : null}
          {judge && !draft ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" data-testid="safety-filter-check" onClick={() => { void run(() => filter.check(judge.ref)); }}>{t("agentSetup.check")}</Button>
              <Button size="sm" variant="ghost" data-testid="safety-filter-remove" onClick={() => { void run(() => filter.remove(judge.ref)); }}>{t("safetyFilter.remove")}</Button>
            </div>
          ) : null}
          {draft ? null : <p role="status" className="text-micro text-muted-foreground empty:hidden">{answered}</p>}
        </div>
        {(["web", "extensions"] as const).map((source) => (
          <div key={source} className={rowClass}>
            <SetupRow label={t(`safetyFilter.${source}`)} detail={t(`safetyFilter.${source}Detail`)} inline>
              <Switch checked={settings[source]} disabled={!shown} aria-label={t(`safetyFilter.${source}`)} data-testid={`safety-filter-${source}`}
                data-setting-id={`safetyFilter.${source}`} onCheckedChange={(checked) => { void save({ [source]: checked === true }); }} />
            </SetupRow>
          </div>
        ))}
        <div className={rowClass}>
          <SetupRow label={t("safetyFilter.hideFrom")} detail={t("safetyFilter.hideFromDetail", { percent: percent(SAFETY_FILTER_WARN_FROM) })}>
            <div className="flex items-center gap-3" data-setting-id="safetyFilter.hideFrom">
              <Slider
                min={percent(SAFETY_FILTER_HIDE.min)} max={percent(SAFETY_FILTER_HIDE.max)} step={percent(SAFETY_FILTER_HIDE.step)}
                value={[dragged ?? percent(settings.hideFrom)]}
                disabled={!shown}
                aria-label={t("safetyFilter.hideFrom")}
                aria-valuetext={`${dragged ?? percent(settings.hideFrom)}%`}
                onValueChange={([value]) => { if (value !== undefined) setDragged(value); }}
                onValueCommit={([value]) => { if (value !== undefined) void save({ hideFrom: value / 100 }).then(() => setDragged(null)); }}
              />
              <span className="w-10 shrink-0 text-right text-body-sm tabular-nums">{dragged ?? percent(settings.hideFrom)}%</span>
            </div>
          </SetupRow>
        </div>
        <div className={rowClass}>
          <SetupRow labelFor={`${id}-unchecked`} label={t("safetyFilter.unchecked")} detail={t("safetyFilter.uncheckedDetail", { limit: LIMIT_SECONDS })}>
            <NativeSelect id={`${id}-unchecked`} value={settings.unchecked} disabled={!shown} data-testid="safety-filter-unchecked" data-setting-id="safetyFilter.unchecked"
              onChange={(event) => { void save({ unchecked: event.target.value === "hide" ? "hide" : "pass" }); }}>
              <NativeSelectOption value="pass">{t("safetyFilter.uncheckedPass")}</NativeSelectOption>
              <NativeSelectOption value="hide">{t("safetyFilter.uncheckedHide")}</NativeSelectOption>
            </NativeSelect>
          </SetupRow>
        </div>
      </div>
      <p className="mt-2 text-micro text-muted-foreground">{t("safetyFilter.limits")}</p>
      {refusal === null ? null : <p role="alert" className="text-body-sm ave-mark-destructive" data-testid="safety-filter-refusal">{refusal}</p>}
    </SettingsSection>
  );
}
