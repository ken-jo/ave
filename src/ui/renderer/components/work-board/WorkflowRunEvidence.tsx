import type { ReactNode } from "react";
import { useTranslation } from "../../../../i18n/react.js";
import { revealHiddenCharacters } from "../../../../shared/display-safe-text.js";
import { workflowDecisionHistoryKey, type WorkflowRunView, type WorkflowStageView } from "../../../../shared/workflow-run-view.js";
import { stageDisplayName } from "./workflow-template-graph.js";

function outputReason(detail: string | undefined): { code?: string; message?: string } {
  if (!detail?.startsWith("{")) return { code: detail };
  try {
    const { exit } = JSON.parse(detail) as { exit?: unknown };
    if (typeof exit === "string" && exit !== "ok") return { code: exit };
    if (exit && typeof exit === "object" && "code" in exit && exit.code === "push-authentication") {
      return { code: exit.code, message: "message" in exit && typeof exit.message === "string" ? exit.message : undefined };
    }
  } catch { /* A malformed receipt has no displayable diagnostic. */ }
  return {};
}

export function WorkflowStageEvidence({ stage, stageName, retry }: {
  stage: WorkflowStageView;
  stageName: (id: string) => string;
  retry?: (outputId: string, hash: string) => ReactNode;
}) {
  const { t } = useTranslation();
  const gate = stage.gate;
  const repeatedCalls = new Map<string, number>();
  const deniedCalls = stage.deniedCalls?.map(({ toolName, code }) => {
    const call = `${toolName}:${code}`;
    const occurrence = (repeatedCalls.get(call) ?? 0) + 1;
    repeatedCalls.set(call, occurrence);
    return <li key={`${call}:${occurrence}`}>{stageDisplayName(toolName)} · <code>{code}</code></li>;
  });
  // Rendered from each failure's code, kind and path, so the warning reads in the user's language after the run settles too.
  const seedAttempts = stage.seedAttempts?.map(({ attempt, failures }) => {
    const repeated = new Map<string, number>();
    return <li key={attempt}>
      {t("workflowTemplates.attempt", { attempt })}
      <ul className="list-disc pl-5">{failures.map(({ code, kind, path }) => {
        const failure = `${kind}:${code}:${path ?? ""}`;
        const occurrence = (repeated.get(failure) ?? 0) + 1;
        repeated.set(failure, occurrence);
        return <li key={`${failure}:${occurrence}`}>
          {kind !== "output" && <>{t(`workflowTemplates.seedKind.${kind}`)}{" · "}</>}
          {path !== null && <><code>{revealHiddenCharacters(path, { lineBreaks: true })}</code>{" · "}</>}
          {t(`workflowTemplates.seedFailure.${code}`)}
        </li>;
      })}</ul>
    </li>;
  });
  return (
    <div className="space-y-3">
      {stage.blocked && <p className="ave-mark-destructive">{t(`workflowTemplates.stageBlock.${stage.blocked.reason ?? stage.blocked.code}`)}</p>}
      {stage.failureReason && <p className="ave-mark-destructive">{t(stage.failureReason)}</p>}
      {stage.reportedFailure && <section className="space-y-1" data-testid="workflow-stage-reported-failure">
        <h4 className="font-semibold ave-mark-destructive">{t("workflowTemplates.reportedFailure")}</h4>
        <p className="whitespace-pre-wrap break-words">{revealHiddenCharacters(stage.reportedFailure.what, { lineBreaks: false })}</p>
        {stage.reportedFailure.evidence && <p className="whitespace-pre-wrap break-words text-muted-foreground">
          {revealHiddenCharacters(stage.reportedFailure.evidence, { lineBreaks: false })}
        </p>}
      </section>}
      {stage.gitLfsScanWarning && <p>{t(stage.gitLfsScanWarning)}</p>}
      {!!stage.toolchainReadRoots?.length && <section className="space-y-1">
        <h4 className="font-semibold">{t("workflowTemplates.toolchainReadRoots")}</h4>
        <ul className="list-disc pl-5">{[...new Set(stage.toolchainReadRoots)].map(root =>
          <li key={root}>{revealHiddenCharacters(root, { lineBreaks: true })}</li>)}
        </ul>
      </section>}
      {!!seedAttempts?.length && <section className="space-y-1" data-testid="workflow-stage-seed-warnings">
        <h4 className="font-semibold">{t("workflowTemplates.seedWarnings")}</h4>
        <ul className="space-y-1">{seedAttempts}</ul>
      </section>}
      {stage.breaker && <p>
        {t(stage.breaker.open ? "workflowTemplates.breakerOpen" : "workflowTemplates.breakerClosed", {
          consecutive: stage.breaker.consecutive, total: stage.breaker.total,
        })}
      </p>}
      {!!deniedCalls?.length && <section className="space-y-1">
        <h4 className="font-semibold">{t("workflowTemplates.deniedCalls")}</h4>
        <ul className="list-disc pl-5">{deniedCalls}</ul>
      </section>}
      {stage.result !== undefined && <details>
        <summary className="cursor-pointer font-semibold">{t("workflowTemplates.stageResult")}</summary>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{revealHiddenCharacters(stage.result, { lineBreaks: false })}</pre>
      </details>}
      {!!stage.outputExecutions?.length && <section className="space-y-1">
        <h4 className="font-semibold">{t("workflowTemplates.requestedOutputs")}</h4>
        <ul className="space-y-1">{stage.outputExecutions.map(output => {
          const reason = outputReason(output.detail);
          return <li key={output.id}>
            {stageDisplayName(output.id)} · {t(`workflowTemplates.outputStatus.${output.status}`)}
            {reason.code && ` · ${t(`reasonCodes.${reason.code}`)}`}
            {reason.message && <p>{revealHiddenCharacters(reason.message, { lineBreaks: false })}</p>}
            {reason.code === "push-authentication" && <p>{t("workflowTemplates.pushHttpsAccountsHelp")}</p>}
            {stage.outputRetry?.ids.includes(output.id) && retry?.(output.id, stage.outputRetry.hash)}
          </li>;
        })}</ul>
      </section>}
      {!!stage.receivedInputs?.length && <section className="space-y-1">
        <h4 className="font-semibold">{t("workflowTemplates.receivedInputs")}</h4>
        {stage.receivedInputs.map(input => <details key={input.stageId}>
          <summary className="cursor-pointer">{stageName(input.stageId)}{input.truncated && ` · ${t("workflowTemplates.inputTruncated")}`}</summary>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{revealHiddenCharacters(input.text, { lineBreaks: false })}</pre>
        </details>)}
      </section>}
      {gate?.type === "auto" && <section className="space-y-1">
        <h4 className="font-semibold">{t(gate.judgedBy === "model" ? "workflowTemplates.modelGate" : "workflowTemplates.verdictEvidence")}</h4>
        <pre className="whitespace-pre-wrap break-words">{revealHiddenCharacters(gate.evidence, { lineBreaks: false })}</pre>
      </section>}
      {!!stage.activity?.turns.length && <section className="space-y-1">
        <h4 className="font-semibold">{t("workflowTemplates.stageTurns")}</h4>
        <ul className="space-y-1">{stage.activity.turns.map(turn => <li key={turn.turn}>
          <span>{t("workBoard.liveChipTurn", { turn: turn.turn })}</span>
          {turn.text && <p className="whitespace-pre-wrap break-words">{revealHiddenCharacters(turn.text, { lineBreaks: false })}</p>}
        </li>)}</ul>
      </section>}
      {!!stage.activity?.tools.length && <section className="space-y-1">
        <h4 className="font-semibold">{t("workflowTemplates.stageSteps")}</h4>
        <ul className="space-y-1">{stage.activity.tools.map(step => <li key={step.toolUseId}>
          {[t("workBoard.liveChipTurn", { turn: step.turn }), stageDisplayName(step.name), step.label && stageDisplayName(step.label),
            t(`workflowTemplates.stepStatus.${step.status}`)].filter(Boolean).join(" · ")}
        </li>)}</ul>
      </section>}
    </div>
  );
}

export function WorkflowRunEvidence({ run, stageName }: { run: WorkflowRunView; stageName: (id: string) => string }) {
  const { t, locale } = useTranslation();
  return (
    <>
      {run.joins.length > 0 && <section className="space-y-1 text-body-sm">
        <h3 className="font-semibold">{t("workflowTemplates.handoffHistory")}</h3>
        <ul className="space-y-1">{run.joins.map(join => <li key={join.joinId}>
          {join.stageIds.map(stageName).join(", ")} · {t(`workflowTemplates.joinStatus.${join.status}`)}
        </li>)}</ul>
      </section>}
      {run.decisions.length > 0 && <section className="space-y-1 text-body-sm">
        <h3 className="font-semibold">{t("workflowTemplates.gateHistory")}</h3>
        <ul className="space-y-1">{run.decisions.map(entry => <li key={workflowDecisionHistoryKey(entry)}>
          {entry.kind === "stage-gate" ? `${stageName(entry.stageId)} · ${t("workflowTemplates.attempt", { attempt: entry.attempt })}` : stageDisplayName(entry.joinId)}
          {" · "}{t(`workflowTemplates.historyDecision.${entry.decision}`)}
          {" · "}<time dateTime={entry.at}>{new Date(entry.at).toLocaleString(locale)}</time>
          {entry.kind === "stage-gate" && entry.note && <p className="whitespace-pre-wrap break-words">{revealHiddenCharacters(entry.note, { lineBreaks: false })}</p>}
        </li>)}</ul>
      </section>}
    </>
  );
}
