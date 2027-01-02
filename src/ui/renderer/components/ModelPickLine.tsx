import { useContext, useId, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import type { ConversationModelChoice, ModelPick } from "../../../shared/orchestrator.js";
import type { SubAgentModel } from "../../../shared/subagent-events.js";
import { ConversationModelContext, type ConversationModel } from "../hooks/use-conversation-model.js";

const FIRST_TEXT = {
  easy: "modelPick.first.easy",
  hard: "modelPick.first.hard",
  "judge-failed": "modelPick.first.judgeFailed",
  "easy-unavailable": "modelPick.first.easyUnavailable",
  "outside-text": "modelPick.first.outsideText",
  attachment: "modelPick.first.attachment",
  "too-long": "modelPick.first.tooLong",
} as const;
const RAISED_TEXT = {
  "harder-message": "modelPick.raised.harderMessage",
  "answer-was-wrong": "modelPick.raised.answerWasWrong",
  "tools-failed": "modelPick.raised.toolsFailed",
  "same-input-failed": "modelPick.raised.sameInputFailed",
  "long-turn": "modelPick.raised.longTurn",
  "easy-unavailable": "modelPick.raised.easyUnavailable",
  "easy-refused": "modelPick.raised.easyRefused",
  "easy-missing": "modelPick.raised.easyMissing",
  "easy-busy": "modelPick.raised.easyBusy",
  attachment: "modelPick.raised.attachment",
  "too-long": "modelPick.raised.tooLong",
} as const;

const LINK = "rounded text-primary hover:underline focus:outline-none focus-visible:ring-1 focus-visible:ring-ring";

type Step = NonNullable<ModelPick["first"] | ModelPick["raised"]>;

/** Why this conversation runs on its model, under the message that decided it, with the way to the other one. */
export function ModelPickLines({ model, messageId, onOpenProviders }: {
  model: ConversationModel | null;
  messageId: string;
  onOpenProviders: () => void;
}) {
  const { t } = useTranslation();
  if (!model) return null;
  const { view: { pick, easy, hard } } = model;
  const first = pick?.first?.messageId === messageId ? pick.first : undefined;
  const raised = pick?.raised?.messageId === messageId ? pick.raised : undefined;
  if (!pick || (!first && !raised)) return null;
  const { pinned } = pick;
  // Only the latest step offers a change; afterwards the choice is the person's and the last line says so.
  const other: { choice: ConversationModelChoice; label: string } | undefined = pinned ? undefined
    : pick.raised && !pick.raised.held
      ? easy ? { choice: { kind: "easy" }, label: t("modelPick.keep", { model: easy }) } : undefined
      : pick.first?.reason === "easy" ? { choice: { kind: "hard" }, label: t("modelPick.use", { model: hard }) }
        : easy && pick.first?.reason !== "easy-unavailable" ? { choice: { kind: "easy" }, label: t("modelPick.use", { model: easy }) } : undefined;
  const pinnedModel = pinned ? model.view.own?.active : undefined;
  const chosen = pinned
    ? t("modelPick.chosen", { model: (pinnedModel?.kind === "subscription" ? pinnedModel.model ?? pinnedModel.provider : pinnedModel?.model) ?? hard })
    : undefined;
  const isLast = (step: Step) => step === (pick.raised ?? pick.first);
  return (
    <div className="flex flex-col gap-1">
      {first ? (
        <PickLine
          step={first}
          text={t(FIRST_TEXT[first.reason], { model: first.model, easy: easy ?? "" })}
          probabilityLabel={t("modelPick.easyProbability")}
          onConnect={first.reason === "easy-unavailable" && isLast(first) ? onOpenProviders : undefined}
          {...(isLast(first) ? { other, chosen } : {})}
          choose={model.choose}
        />
      ) : null}
      {raised ? (
        <PickLine
          step={raised}
          text={raised.held
            ? t("modelPick.held", { model: raised.model, held: raised.held })
            : t(RAISED_TEXT[raised.reason], { model: raised.model })}
          probabilityLabel={t(raised.reason === "answer-was-wrong" ? "modelPick.wrongProbability" : "modelPick.hardProbability")}
          onConnect={(raised.held || raised.reason === "easy-refused") && !pinned ? onOpenProviders : undefined}
          {...(raised.held ? { chosen } : { other, chosen })}
          choose={model.choose}
        />
      ) : null}
    </div>
  );
}

/** Which model a sub-agent runs on and why, with the way to choose for the next ones of the open conversation. */
export function SubAgentModelLine({ model, parentSessionId }: { model: SubAgentModel; parentSessionId: string | undefined }) {
  const { t } = useTranslation();
  const conversation = useContext(ConversationModelContext);
  const { pick, name } = model;
  const step = pick?.raised ?? pick?.first;
  const text = !step ? t(pick?.pinned ? "modelPick.subAgent.picked" : "modelPick.subAgent.model", { model: name })
    : step === pick?.raised ? pick.raised.held
      ? t("modelPick.held", { model: pick.raised.model, held: pick.raised.held })
      : t(RAISED_TEXT[pick.raised.reason], { model: pick.raised.model })
      : pick?.first ? t(FIRST_TEXT[pick.first.reason], { model: name, easy: conversation?.view.easy ?? "" }) : "";
  const byTask = conversation && conversation.view.sessionId === parentSessionId ? conversation.view.subAgentsByTask : null;
  const other = byTask === null ? undefined : {
    choice: { kind: "sub-agents" as const, byTask: !byTask },
    label: byTask ? t("modelPick.subAgent.keepHard", { model: conversation?.view.hard ?? "" }) : t("modelPick.subAgent.byTask"),
  };
  return (
    <PickLine
      step={step ?? {}}
      text={text}
      probabilityLabel={t(pick?.raised?.reason === "answer-was-wrong" ? "modelPick.wrongProbability" : pick?.raised ? "modelPick.hardProbability" : "modelPick.easyProbability")}
      {...(other ? { other } : {})}
      choose={conversation?.choose ?? (async () => null)}
    />
  );
}

function PickLine({ step, text, probabilityLabel, other, chosen, choose, onConnect }: {
  step: Partial<Pick<Step, "judge" | "probability" | "latencyMs" | "reason">>;
  text: string;
  probabilityLabel: string;
  other?: { choice: ConversationModelChoice; label: string };
  chosen?: string;
  choose: ConversationModel["choose"];
  onConnect?: () => void;
}) {
  const { t } = useTranslation();
  const detailsId = useId();
  const [open, setOpen] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const { judge, probability, latencyMs } = step;
  return (
    <div className="text-caption text-muted-foreground" data-testid="model-pick-line" data-reason={step.reason}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span role="status">{chosen ? `${text} · ${chosen}` : text}</span>
        {other ? (
          <button type="button" className={LINK} data-testid="model-pick-change" onClick={() => { void choose(other.choice).then(setRefusal); }}>
            {other.label}
          </button>
        ) : null}
        {onConnect ? <button type="button" className={LINK} onClick={onConnect}>{t("modelPick.connect")}</button> : null}
        {judge ? (
          <button type="button" className={LINK} aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(!open)}>
            {t("modelPick.why")}
          </button>
        ) : null}
        {refusal ? <span role="alert" className="ave-mark-destructive">{refusal}</span> : null}
      </div>
      {judge && open ? (
        <dl id={detailsId} className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5" data-testid="model-pick-details">
          {probability === undefined ? null : <><dt>{probabilityLabel}</dt><dd>{Math.round(probability * 100)}%</dd></>}
          <dt>{t("modelPick.judge")}</dt>
          <dd>{judge.onThisComputer ? t("modelPick.onThisComputer", { model: judge.model }) : judge.model}</dd>
          {latencyMs === undefined ? null : <><dt>{t("modelPick.duration")}</dt><dd>{t("modelPick.seconds", { seconds: (latencyMs / 1000).toFixed(1) })}</dd></>}
        </dl>
      ) : null}
    </div>
  );
}
