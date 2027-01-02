/** Work handed to another computer: choosing it at the message box, and one card per job in the conversation. */
import { useState } from "react";
import { Badge } from "../../../components/ui/badge.js";
import { getToolDisplayName } from "../utils/tool-display.js";
import { Button } from "../../../components/ui/button.js";
import { NativeSelect, NativeSelectOption } from "../../../components/ui/native-select.js";
import { useTranslation } from "../../../i18n/react.js";
import type { GivenJob, OwnComputersApi } from "../../../shared/own-computers.js";
import type { WorkChoice, WorkRefusal } from "../hooks/use-given-work.js";
import { ConnectByKeyDialog } from "../tabs/WorkKeyDialogs.js";

/** Over ngrok a refusal is no proof that the connection ended, so nothing says that it did. */
const isRefusing = ({ way, state }: WorkChoice["workers"][number]) => way === "ngrok" && state === "ended";

const REFUSAL_KEYS: Record<WorkRefusal["error"], string> = {
  "not-paired": "givenWork.refusedNotPermitted",
  "not-permitted": "givenWork.refusedNotPermitted",
  "folder-gone": "givenWork.refusedFolderGone",
  "job-gone": "givenWork.refused",
  refused: "givenWork.refused",
  "too-long": "givenWork.refusedTooLong",
  "own-computers-rejected": "givenWork.refused",
};

export function WorkerChoice({ choice: { workers, worker, folder, gone, choose }, onlyText, refusal }: {
  choice: WorkChoice;
  /** False while the draft holds something that cannot be handed over. */
  onlyText: boolean;
  refusal: WorkRefusal | null;
}) {
  const { t } = useTranslation();
  if (workers.length === 0 && !worker && !refusal) return null;
  const computers = worker && gone === "not-permitted" ? [...workers, worker] : workers;
  const folders = worker && folder && gone === "folder-gone" ? [...worker.folders, folder] : worker?.folders ?? [];
  const isProblem = refusal !== null || gone !== null;
  const hint = refusal ? t(REFUSAL_KEYS[refusal.error], { name: refusal.computer })
    : !worker ? null
    : gone === "not-permitted" && worker.way === "ngrok" ? t("givenWork.chooseAgain", { name: worker.name })
    : gone ? t(REFUSAL_KEYS[gone], { name: worker.name })
    : isRefusing(worker) ? t("connections.refusedThere")
    : worker.isGone ? t("connections.goneThere")
    : worker.state !== "connected" ? t("givenWork.unreachable", { name: worker.name })
    : t(onlyText ? "givenWork.textOnly" : "givenWork.textOnlyBlocked");
  return (
    <div className="grid gap-1.5 px-3 pt-1 pb-1.5" data-testid="worker-choice">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <NativeSelect size="sm" aria-label={t("givenWork.who")} value={worker?.computerId ?? ""} onChange={(event) => choose(event.target.value || null)} className="max-w-full">
          <NativeSelectOption value="">{t("givenWork.thisComputer")}</NativeSelectOption>
          {computers.map((computer) => {
            const { computerId, way, name, state } = computer;
            // The same computer can be there over both ways.
            const label = way === "ngrok" ? `${name} · ngrok` : name;
            // Connected again, it is in the list a second time.
            if (gone === "not-permitted" && computer === worker && way === "ngrok") return <NativeSelectOption key={computerId} value={computerId}>{`${label} · ${t("givenWork.connectionOver")}`}</NativeSelectOption>;
            const stateKey = isRefusing(computer) ? "givenWork.notTaking" : way === "ngrok" ? "givenWork.notReached" : "ownComputers.stateOffline";
            return <NativeSelectOption key={computerId} value={computerId}>{state === "connected" ? label : `${label} · ${t(stateKey)}`}</NativeSelectOption>;
          })}
        </NativeSelect>
        {worker ? (
          <NativeSelect size="sm" aria-label={t("givenWork.folder")} value={folder?.id} disabled={gone === "not-permitted"} onChange={(event) => choose(worker.computerId, event.target.value)} className="max-w-full">
            {folders.map(({ id, name }) => <NativeSelectOption key={id} value={id}>{name}</NativeSelectOption>)}
          </NativeSelect>
        ) : null}
      </div>
      {hint ? <p role={isProblem ? "alert" : "status"} className={`text-micro ${isProblem ? "ave-mark-destructive" : "text-muted-foreground"}`}>{hint}</p> : null}
    </div>
  );
}

const FAILURE_KEYS: Record<NonNullable<GivenJob["failure"]>, string> = {
  "not-paired": "givenWork.endedConnection",
  "not-permitted": "givenWork.endedConnection",
  "folder-gone": "givenWork.endedFolder",
  "job-gone": "givenWork.endedUnknown",
  refused: "givenWork.endedUnknown",
  "too-long": "givenWork.refusedTooLong",
};

const PHASE_KEYS = {
  sending: "givenWork.phaseSending",
  undelivered: "givenWork.phaseUndelivered",
  waiting: "givenWork.phaseWaiting",
  running: "givenWork.phaseRunning",
  done: "givenWork.phaseDone",
  failed: "givenWork.phaseFailed",
  stopped: "givenWork.phaseStopped",
} as const;

/** What was handed over, and what became of it. */
export function GivenJobCard({ given, worker, api, onGiveAgain, onUseResult }: {
  given: GivenJob;
  /** The computer it was handed to, while that is connected. */
  worker?: WorkChoice["workers"][number];
  api: OwnComputersApi;
  /** Puts the text back into the message box for the same computer, connected anew. Absent while there is none. */
  onGiveAgain?: () => void;
  /** Puts the result into the message box; false when it did not fit there. */
  onUseResult: (text: string) => boolean;
}) {
  const { t } = useTranslation();
  const [used, setUsed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [isEntering, setIsEntering] = useState(false);
  const [isAsking, setIsAsking] = useState(false);
  const { id, computerId, computerName: name, folder, text, job, reached, failure } = given;
  // The connection ended before the other computer confirmed the job. A new one does not carry it on.
  const isUndelivered = job === null && (failure === "not-paired" || failure === "not-permitted");
  const phase = isUndelivered ? "undelivered" : failure ? "failed" : job?.phase ?? "sending";
  const isOpen = phase === "sending" || phase === "waiting" || phase === "running";
  const note = isUndelivered ? t("givenWork.undelivered", { name })
    : failure ? t(FAILURE_KEYS[failure], { name })
    : isOpen && !reached && worker && isRefusing(worker) ? t("connections.refusedThere")
    : isOpen && !reached && worker?.isGone ? t("connections.goneThere")
    : isOpen && !reached ? t(job ? "givenWork.lost" : "givenWork.notSent", { name })
    // While it runs the note is its last step, a tool, or a sentence of the other computer, which stays as it is.
    : job?.note ? phase === "running" ? getToolDisplayName(job.note) : job.note : null;
  const result = job?.result ?? null;
  const change = async (run: () => Promise<{ readonly ok: boolean }>) => {
    const changed = await run().catch(() => null);
    setFailed(changed?.ok !== true);
  };
  return (
    <div className="grid min-w-0 gap-3" data-testid="given-job">
      <div className="ml-auto w-fit min-w-0 max-w-[75%] whitespace-pre-wrap break-words rounded-lg bg-message-user px-3.5 py-2.5 text-body-sm text-message-user-foreground shadow-(--depth-plane)">{text}</div>
      <section aria-label={t("givenWork.cardLabel", { name })} className="min-w-0 overflow-hidden rounded-lg bg-card text-body-sm shadow-(--depth-plane)">
        <h4 className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border px-3.5 py-2.5 font-semibold">
          <span className="min-w-0 break-words">{t(PHASE_KEYS[phase], { name })}</span>
          <Badge variant="secondary" className="font-normal">{folder.name}</Badge>
        </h4>
        <div className="grid min-w-0 gap-3 px-3.5 py-3">
          {note ? <p role="status" className="min-w-0 break-words text-muted-foreground">{note}</p> : null}
          {result ? <p className="max-h-80 min-w-0 overflow-y-auto whitespace-pre-wrap break-words" data-testid="given-job-result">{result}</p> : null}
          {job && job.refused.length > 0 ? (
            <div className="text-micro text-muted-foreground">
              <p className="font-medium">{t("givenWork.refusedActions", { count: job.refused.length })}</p>
              <ul className="my-1 list-disc pl-4">{[...new Set(job.refused.map(getToolDisplayName))].map((label) => <li key={label} className="break-words">{label}</li>)}</ul>
              <p>{t("givenWork.refusedWhy", { name })}</p>
            </div>
          ) : null}
          {failed ? <p role="alert" className="ave-mark-destructive">{t("ownComputers.changeFailed")}</p> : null}
          <div className="flex flex-wrap gap-2">
            {isOpen ? <Button type="button" size="sm" variant="outline" disabled={!reached || job === null} onClick={() => { void change(() => api.stopGivenJob(id)); }}>{t("connections.stop")}</Button> : null}
            {result ? <Button type="button" size="sm" disabled={used} onClick={() => setUsed(onUseResult(`${t("givenWork.resultFrom", { name })}\n\n${result}`))}>{t(used ? "givenWork.used" : "givenWork.use")}</Button> : null}
            {isUndelivered && onGiveAgain ? (
              <Button type="button" size="sm" onClick={() => {
                onGiveAgain();
                void change(() => api.closeGivenJob(id));
              }}>{t("givenWork.giveAgain")}</Button>
            ) : null}
            {isOpen && !reached && worker?.isGone ? <Button type="button" size="sm" onClick={() => setIsEntering(true)}>{t("connections.enterKey")}</Button> : null}
            {isOpen && !reached ? (
              <Button type="button" size="sm" variant={worker?.isGone ? "outline" : "default"} disabled={isAsking} onClick={() => {
                setIsAsking(true);
                void change(() => api.askNow(computerId)).finally(() => setIsAsking(false));
              }}>{t(isAsking ? "connections.asking" : "connections.askNow")}</Button>
            ) : null}
            {!isOpen || !reached ? <Button type="button" size="sm" variant="outline" onClick={() => { void change(() => api.closeGivenJob(id)); }}>{t("givenWork.close")}</Button> : null}
          </div>
        </div>
      </section>
      {isEntering ? <ConnectByKeyDialog connect={api.connectNgrok} onConnected={() => setIsEntering(false)} onClose={() => setIsEntering(false)} /> : null}
    </div>
  );
}
