import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "../../../components/ui/button.js";
import { Checkbox } from "../../../components/ui/checkbox.js";
import { Label } from "../../../components/ui/label.js";
import { RadioGroup, RadioGroupItem } from "../../../components/ui/radio-group.js";
import { cn } from "../../../lib/utils.js";
import { useTranslation } from "../../../i18n/react.js";
import type { ChatRouteRef } from "../../../shared/chat-route.js";
import { hasLoopbackAddress, type DecisionModelRef, type DecisionUse } from "../../../shared/decision-model.js";
import type { OrchestratorSettings } from "../../../shared/orchestrator.js";
import { isSubscriptionRuntimeId, subscriptionRuntimeDescriptor } from "../../../shared/subscription-runtime.js";
import { systemSubagentModelKey } from "../../../shared/system-subagent-model.js";
import { choiceOfRow } from "../hooks/use-conversation-model.js";
import { useChatModelCatalog, useModelCatalog } from "../hooks/use-model-catalog.js";
import type { JudgeDraft, Orchestrator } from "../hooks/use-orchestrator.js";
import type { AppSettings, AveApi } from "../types.js";
import { apiModelOption, rowModelChoices, unifiedValue, type UnifiedModelOption } from "../utils/model-options.js";
import { SETUP_ROWS_CLASS, SetupRow } from "./SetupRow.js";
import { UnifiedModelSelect } from "./UnifiedModelSelect.js";

/** A stored route as a row of the list, also when its provider lists it no longer. */
function optionOfRoute(route: ChatRouteRef): UnifiedModelOption {
  if (route.kind === "api") {
    return apiModelOption({ vendor: route.vendor, presetId: route.route.marketplaceProviderPresetId, model: route.model });
  }
  const { label } = subscriptionRuntimeDescriptor(route.provider);
  return {
    value: unifiedValue(route.provider, route.model ?? ""), providerId: route.provider, providerLabel: label, vendorLabel: label,
    modelId: route.model ?? label,
  };
}

export const optionOfJudge = ({ vendor, model, route }: DecisionModelRef) =>
  apiModelOption({ vendor, presetId: route?.marketplaceProviderPresetId, model });

/** Where the questions go, as the person knows it: the provider, and its address when it has one. */
export function destinationOf(option: UnifiedModelOption, { route }: JudgeDraft["route"]): string {
  const host = URL.parse(route.baseUrl)?.host;
  return host ? `${option.providerLabel} (${host})` : option.providerLabel;
}

interface OrchestratorModelsProps {
  api: AveApi;
  settings: AppSettings;
  orchestrator: Orchestrator;
  /** The setup in the composer: the hard model is only named, and a judge is added but not managed. */
  compact?: boolean;
  /** Whether the rows below the first one are in use, so the first is only for hard tasks. */
  byTask?: boolean;
  children?: ReactNode;
  /** The person asked for the choice by task before everything was picked: it turns on with the last pick. */
  turningOn?: boolean;
  onOpenProviders: (() => void) | undefined;
}

/** The three models of the choice by task: for hard tasks, for easy tasks, and the one that judges. */
export function OrchestratorModels({ api, settings, orchestrator, compact = false, byTask = true, turningOn = false, children, onOpenProviders }: OrchestratorModelsProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const { options, tabs, value: hardValue, pick: pickHard } = useChatModelCatalog(settings);
  const judges = useModelCatalog(settings, { otherKinds: true });
  const { settings: { easy: savedEasy }, proposedEasy, judge } = orchestrator;
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [draft, setDraft] = useState<(JudgeDraft & { option: UnifiedModelOption }) | null>(null);

  const easy = savedEasy ?? proposedEasy ?? undefined;
  const easyOption = useMemo(() => easy && optionOfRoute(easy), [easy]);
  const judgeOption = useMemo(() => judge && optionOfJudge(judge.ref), [judge]);
  const easyChoices = useMemo(() => rowModelChoices({ options, tabs }, easyOption ? [easyOption] : []), [easyOption, options, tabs]);
  const judgeChoices = useMemo(() => {
    const choices = rowModelChoices(judges, judgeOption ? [judgeOption] : []);
    return { ...choices, options: choices.options.map((option) =>
      isSubscriptionRuntimeId(option.providerId) ? { ...option, blocked: t("modelPicker.noSubscription") } : option) };
  }, [judgeOption, judges, t]);
  // The answers to a judge, or its buttons, are gone: the caret goes back to the row they belong to.
  const part = draft ? "draft" : judge ? "judge" : "none";
  const lastPart = useRef(part);
  useEffect(() => {
    const left = lastPart.current === "draft" || part === "none";
    if (lastPart.current !== part && left && document.activeElement === document.body) document.getElementById(`${baseId}-judge`)?.focus();
    lastPart.current = part;
  }, [baseId, part]);
  const hardOption = options.find((option) => option.value === hardValue);

  /** One change at a time. The controls stay enabled, so the caret keeps its place. */
  const rowClass = compact ? undefined : "px-4 py-3";

  const run = async (change: () => Promise<string | null>) => {
    if (busy) return false;
    setBusy(true);
    const refused = await change();
    setBusy(false);
    setRefusal(refused);
    return refused === null;
  };
  /** What one pick completes: the mode turns on once nothing is missing any more. */
  const completed = (change: Partial<OrchestratorSettings>, hasJudge: boolean): Partial<OrchestratorSettings> => {
    const nextEasy = change.easy ?? easy;
    return { ...change, ...(nextEasy ? { easy: nextEasy } : {}), ...(turningOn && hasJudge && nextEasy ? { mode: "by-task" as const } : {}) };
  };
  const routeOf = async (value: string): Promise<ChatRouteRef | null> => {
    const choice = choiceOfRow(value);
    const result = choice && await api.chatRoute(choice).catch(() => null);
    return result?.ok ? result.route : null;
  };
  const pickEasy = (value: string) => run(async () => {
    const route = await routeOf(value);
    return route ? orchestrator.save(completed({ easy: route }, judge !== undefined)) : t("modelPicker.saveFailed");
  });
  const pickJudge = (value: string) => run(async () => {
    const route = await routeOf(value);
    const option = judgeChoices.options.find((candidate) => candidate.value === value);
    if (route?.kind !== "api" || !option) return t("modelPicker.saveFailed");
    const known = orchestrator.judges.find(({ ref }) => systemSubagentModelKey(ref) === systemSubagentModelKey(route));
    if (known) return orchestrator.save(completed({ judge: known.ref }, true));
    setDraft({ route, option, kinds: option.kinds });
    return null;
  });

  const judgeDetail = !judge || !judgeOption ? t("agentSetup.judgeHint")
    : judge.runsOnThisComputer ? t("agentSetup.judgeLocal")
      : t("agentSetup.judgeSends", { destination: judge.ref.route
        ? destinationOf(judgeOption, { kind: "api", ...judge.ref, route: judge.ref.route }) : judgeOption.providerLabel });
  const { answered } = orchestrator;
  const answeredText = !answered || busy ? "" : t(answered.tooSlow ? "agentSetup.tooSlow" : "agentSetup.answered", { seconds: (answered.latencyMs / 1000).toFixed(1) });
  return (
    <div className="space-y-3" aria-busy={busy}>
      <div className={compact ? "space-y-4" : SETUP_ROWS_CLASS}>
      {compact ? (
        <p className="text-body-sm"><span className="font-medium">{t("agentSetup.hard")}</span> · {hardOption?.modelId ?? t("agentSetup.choose")}</p>
      ) : (
        // The chat model of Settings, shown where it is the hard side. Its own page registers it as a setting.
        <div data-settings-transient="chat-model" className={rowClass}>
          <SetupRow labelFor={`${baseId}-hard`} label={t(byTask ? "agentSetup.hard" : "agentSetup.all")} detail={t(byTask ? "agentSetup.hardDetail" : "agentSetup.allDetail")} detailId={`${baseId}-hard-detail`}>
            <UnifiedModelSelect
              job="chat"
              triggerId={`${baseId}-hard`}
              testId="agent-setup-hard"
              descriptionId={`${baseId}-hard-detail`}
              options={options}
              tabs={tabs}
              value={hardValue}
              placeholder={t("agentSetup.choose")}
              onValueChange={(value) => { void run(() => pickHard(value)); }}
              {...(onOpenProviders ? { onOpenProvider: onOpenProviders } : {})}
            />
          </SetupRow>
        </div>
      )}
      <div data-setting-id="orchestrator.easy" className={rowClass}>
        <SetupRow labelFor={`${baseId}-easy`} label={t("agentSetup.easy")} detail={!savedEasy && proposedEasy ? t("agentSetup.easyProposed") : undefined}>
          <UnifiedModelSelect
            job="chat"
            triggerId={`${baseId}-easy`}
            testId="agent-setup-easy"
            options={easyChoices.options}
            tabs={easyChoices.tabs}
            value={easyOption?.value ?? ""}
            placeholder={t("agentSetup.choose")}
            onValueChange={(value) => { void pickEasy(value); }}
            {...(onOpenProviders ? { onOpenProvider: onOpenProviders } : {})}
          />
        </SetupRow>
      </div>
      <div data-setting-id="orchestrator.judge" className={cn("space-y-3", rowClass)}>
        <SetupRow labelFor={`${baseId}-judge`} label={t("agentSetup.judge")} detail={draft ? undefined : judgeDetail}>
          <UnifiedModelSelect
            job="decision"
            triggerId={`${baseId}-judge`}
            testId="agent-setup-judge"
            runsOnThisComputer={!draft && judge?.runsOnThisComputer === true}
            options={judgeChoices.options}
            tabs={judgeChoices.tabs}
            value={draft?.option.value ?? judgeOption?.value ?? ""}
            placeholder={t("agentSetup.choose")}
            disabled={draft !== null}
            openRequested={turningOn && !compact && !judge && !draft}
            onValueChange={(value) => { void pickJudge(value); }}
            {...(onOpenProviders ? { onOpenProvider: onOpenProviders } : {})}
          />
        </SetupRow>
        {draft ? (
          <JudgeConsent
            destination={destinationOf(draft.option, draft.route)}
            model={draft.option.modelId}
            mayBeLocal={hasLoopbackAddress({ ...draft.route, wire: "chat" })}
            busy={busy}
            offersFilter={!orchestrator.filterJudge && !compact}
            onCancel={() => { setDraft(null); setRefusal(null); }}
            onConfirm={(given) => {
              void run(() => orchestrator.addJudge(draft, given, completed({}, true))).then((added) => { if (added) setDraft(null); });
            }}
          />
        ) : null}
        {judge && !draft && !compact ? <JudgeActions key={systemSubagentModelKey(judge.ref)} orchestrator={orchestrator} judge={judge.ref} run={run} /> : null}
        {draft ? null : <p role="status" className="text-micro text-muted-foreground empty:hidden" data-testid="agent-setup-answered">{answeredText}</p>}
      </div>
      {children}
      </div>
      {refusal === null ? null : <p role="alert" className="text-body-sm ave-mark-destructive" data-testid="agent-setup-refusal">{refusal}</p>}
    </div>
  );
}

/** Before a model may judge: where the text goes, and the person's word on it. */
export function JudgeConsent({ destination, model, mayBeLocal, busy, use = "message", offersFilter = false, onCancel, onConfirm }: {
  destination: string;
  model: string;
  /** Its server is on this computer, which does not say where the model runs. Only the person can. */
  mayBeLocal: boolean;
  busy: boolean;
  /** What the model will read, so what the agreement names. */
  use?: DecisionUse;
  /** The safety filter has no model yet, so this one can take it on too. */
  offersFilter?: boolean;
  onCancel: () => void;
  onConfirm: (given: { runsOnThisComputer: boolean; consent: boolean; alsoFilter: boolean }) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [answer, setAnswer] = useState<"local" | "send" | "">("");
  const [alsoFilter, setAlsoFilter] = useState(false);
  const firstRef = useRef<HTMLButtonElement>(null);
  // The list that opened this has closed, so the caret goes to the first answer.
  useEffect(() => { firstRef.current?.focus(); }, []);
  return (
    <fieldset
      className="min-w-0 space-y-3 rounded-md border border-border p-3 text-body-sm"
      aria-label={model}
      data-settings-transient="judge-consent"
      data-testid="agent-setup-consent"
    >
      <p className="wrap-anywhere">{t("agentSetup.judgeTest", { model })}</p>
      {mayBeLocal ? (
        <RadioGroup value={answer} onValueChange={(value) => setAnswer(value === "local" ? "local" : "send")} disabled={busy} aria-label={t("agentSetup.whereItRuns")}>
          <div className="flex items-start gap-2">
            <RadioGroupItem ref={firstRef} value="local" id={`${id}-local`} />
            <Label htmlFor={`${id}-local`} className="min-w-0 font-normal leading-snug">{t("agentSetup.runsHere")}</Label>
          </div>
          <div className="flex items-start gap-2">
            <RadioGroupItem value="send" id={`${id}-consent`} />
            <Label htmlFor={`${id}-consent`} className="min-w-0 font-normal leading-snug wrap-anywhere">{t(use === "message" ? "agentSetup.consentElsewhere" : "safetyFilter.consentElsewhere", { destination })}</Label>
          </div>
        </RadioGroup>
      ) : (
        <div className="flex items-start gap-2">
          <Checkbox ref={firstRef} id={`${id}-consent`} checked={answer === "send"} onCheckedChange={(checked) => setAnswer(checked === true ? "send" : "")} disabled={busy} />
          <Label htmlFor={`${id}-consent`} className="min-w-0 font-normal leading-snug wrap-anywhere">{t(use === "message" ? "agentSetup.consent" : "safetyFilter.consent", { destination })}</Label>
        </div>
      )}
      {offersFilter && answer !== "" ? (
        <div className="flex items-start gap-2">
          <Checkbox id={`${id}-filter`} checked={alsoFilter} onCheckedChange={(checked) => setAlsoFilter(checked === true)} disabled={busy} data-testid="agent-setup-also-filter" />
          <Label htmlFor={`${id}-filter`} className="min-w-0 font-normal leading-snug wrap-anywhere">
            {answer === "local" ? t("safetyFilter.alsoLocal") : t("safetyFilter.alsoConsent", { destination })}
          </Label>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={answer === ""} onClick={() => onConfirm({ runsOnThisComputer: answer === "local", consent: answer === "send", alsoFilter })} data-testid="agent-setup-confirm">
          {t("agentSetup.confirm")}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>{t("agentSetup.cancel")}</Button>
        <span role="status" className="text-micro text-muted-foreground">{busy ? t("agentSetup.checking") : ""}</span>
      </div>
    </fieldset>
  );
}

function JudgeActions({ orchestrator, judge, run }: {
  orchestrator: Orchestrator; judge: DecisionModelRef; run: (change: () => Promise<string | null>) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" data-testid="agent-setup-check" onClick={() => { void run(() => orchestrator.checkJudge(judge)); }}>{t("agentSetup.check")}</Button>
      <Button size="sm" variant="ghost" data-testid="agent-setup-remove" onClick={() => { void run(() => orchestrator.removeJudge(judge)); }}>
        {t("agentSetup.remove")}
      </Button>
    </div>
  );
}
