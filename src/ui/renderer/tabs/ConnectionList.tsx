/** Everything this computer is connected to, in both directions, and the work it does for others. */
import { useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { useTranslation } from "../../../i18n/react.js";
import { formatMediumDateTime } from "../../../shared/format-time.js";
import type { OwnComputerOpenFailure } from "../../../shared/own-computers.js";
import { artifactShareApi, openShareDialog, useArtifactShare } from "../artifact-share/share-store.js";
import { useTimeLeft } from "../artifact-share/use-time-left.js";
import type { AveApi } from "../types.js";
import { Row, Rows } from "./connection-rows.js";
import { relativeTime } from "./git-marketplace/labels.js";
import { useRoomBelowApproval } from "./use-room-below-approval.js";
import { describeRemoteUse } from "../utils/remote-use.js";
import { useOpenUntil } from "./NgrokOpening.js";
import { activePhones, countConnections, isOverNgrok, isOverTailscale, type Change, type Connections } from "./use-connections.js";

const STATE_KEYS = { connected: "ownComputers.stateConnected", offline: "ownComputers.stateOffline", ended: "ownComputers.stateEnded" } as const;

/** Over ngrok a computer that is closed looks like one that is off, and only a refusal is heard. */
const NGROK_STATE_KEYS = { connected: "ownComputers.stateConnected", offline: "connections.unreached", ended: "connections.refusedThere" } as const;

const LOCAL_API_KEYS = {
  on: "connections.localApiOn", "until-restart": "connections.localApiUntilRestart", "after-restart": "connections.localApiAfterRestart",
} as const;

const THIS_COMPUTER_KEYS = {
  closed: "connections.closedNow", opening: "connections.opening", closing: "connections.closing", "close-failed": "connections.closeFailed",
} as const;

const OPEN_FAILURE_KEYS: Record<OwnComputerOpenFailure, string> = {
  offline: "ownComputers.failureOffline",
  "no-answer": "ownComputers.failureNoAnswer",
  "not-paired": "connections.openNotPaired",
  "not-available": "connections.openNotAvailable",
  "keys-unreadable": "connections.openKeysUnreadable",
  "needs-consent": "connections.openNeedsConsent",
};

interface Question {
  readonly title: string;
  readonly text: string;
  readonly action: string;
  readonly run: () => Promise<unknown>;
}

export function ConnectionList({ api, connections, change, onAddRemote, onAddWork, onOpenThis, onEnterKey, onOpenOther }: {
  api: AveApi;
  connections: Connections;
  change: Change;
  onAddRemote: () => void;
  onAddWork: () => void;
  /** Open this computer again over ngrok. */
  onOpenThis: () => void;
  /** Enter the key of a computer whose address is another one now. */
  onEnterKey: () => void;
  onOpenOther: () => void;
}) {
  const { t, locale } = useTranslation();
  const [question, setQuestion] = useState<Question | null>(null);
  const [openProblem, setOpenProblem] = useState<string | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const [undoProblem, setUndoProblem] = useState<string | null>(null);
  const { ref: roomRef, room } = useRoomBelowApproval();
  const { snapshot: share } = useArtifactShare();
  const shareLeft = useTimeLeft(share.state === "running" ? share.endsAt : null);
  const isShared = share.state === "running" || share.state === "stop-failed";
  const own = api.ownComputers;
  const { computers, sharing, telegram, localApi } = connections;
  const { outgoing = [], incoming = [], workers = [], work = [], jobs = [] } = computers ?? {};
  const ngrok = computers?.ngrok ?? null;
  const openUntil = useOpenUntil(ngrok);
  const overNgrok = incoming.filter(isOverNgrok);
  const showsThis = ngrok !== null && (ngrok.state !== "closed" || overNgrok.length > 0);
  const openJobs = (isFrom: (computerId: string) => boolean) => jobs.filter((job) => isFrom(job.computerId) && job.state !== "over").length;
  const counts = countConnections(connections);
  const lastUsed = (at: number) => t("ownComputers.lastUsed", { when: relativeTime(new Date(at).toISOString(), locale) });
  const line = (...parts: readonly (string | null)[]) => parts.filter(Boolean).join(" · ");
  const action = (label: string, spoken: string, onClick: () => void, disabled = false) => (
    <Button type="button" variant="outline" aria-label={spoken} disabled={disabled} onClick={onClick}>{label}</Button>
  );
  const cut = (name: string, kind: string, title: string, text: readonly (string | false)[], run: Parameters<Change>[0]) =>
    action(t("ownComputers.cut"), t("connections.cutNamed", { name, kind }), () => setQuestion({
      title, text: text.filter(Boolean).join(" "), action: t("ownComputers.cut"), run: () => change(run),
    }));
  const closeThis = () => {
    const count = openJobs((computerId) => overNgrok.some(({ id }) => id === computerId));
    // The row says it when ngrok did not end; only another refusal needs the page's own words.
    const run = () => change(async () => {
      const result = await own.closeNgrok();
      return { ok: result.ok || result.error === "own-computers-rejected" };
    });
    if (count === 0) void run();
    else setQuestion({ title: t("connections.closeQuestion"), text: `${t("connections.closeStops", { count })} ${t("connections.reopenNeedsKey")}`, action: t("connections.close"), run });
  };
  const askNow = async (id: string) => {
    setAsked(id);
    await change(() => own.askNow(id));
    setAsked(null);
  };
  const undo = async (id: string) => {
    const result = await own.undoJob(id).catch(() => null);
    setUndoProblem(result?.ok ? null : t(result?.error === "changed" ? "connections.undoChanged" : "ownComputers.changeFailed"));
  };
  const openComputer = async (id: string, name: string) => {
    setOpenProblem(null);
    const result = await own.open(id).catch(() => null);
    setOpenProblem(result?.ok ? null : t(result ? OPEN_FAILURE_KEYS[result.error] : "ownComputers.changeFailed", { name }));
  };
  const telegramName = t("connections.telegram");
  const localApiName = t("localApiSurfaces.sectionTitle");

  return (
    <div data-testid="connection-list">
      <div ref={roomRef} aria-hidden="true" style={{ height: room }} />
      <div className="grid gap-5">
      {openProblem ? <p role="alert" className="text-body-sm ave-mark-destructive">{openProblem}</p> : null}
      <Rows>
        {counts.remote + counts.work + counts.other === 0 && !isShared && !showsThis ? (
          <Row name={t("connections.none")} detail={t("connections.noneHint")}>
            <Button type="button" variant="outline" onClick={onAddRemote}>{t("connections.addRemote")}</Button>
            <Button type="button" variant="outline" onClick={onAddWork}>{t("connections.addWork")}</Button>
          </Row>
        ) : null}
        {outgoing.filter(isOverTailscale).map(({ id, name, way, state, origin }) => (
          <Row key={id} name={name} kind={t("connections.kindOpensThere")} way={way} detail={t(STATE_KEYS[state])} live={state === "connected"}>
            {state === "ended" ? action(t("connections.clear"), t("connections.clearNamed", { name }), () => { void change(() => own.cut(id)); }) : (
              <>
                {action(t("connections.open"), t("connections.openNamed", { name }), () => { void openComputer(id, name); }, origin === null || state === "offline")}
                {cut(name, t("connections.remote"), t("ownComputers.cutQuestion", { name }), [
                  t("ownComputers.cutEffect"),
                  workers.some(({ computerId }) => computerId === id) && t("connections.cutEndsWork"),
                  state === "offline" && t("ownComputers.cutStaysThere", { name }),
                  state === "offline" && workers.some(({ computerId }) => computerId === id) && t("connections.cutLeavesWork"),
                ], () => own.cut(id))}
              </>
            )}
          </Row>
        ))}
        {incoming.filter(isOverTailscale).map(({ id, name, way, lastUsedAt, use }) => (
          <Row key={id} name={name} kind={t("connections.kindOpensHere")} way={way} detail={use ? describeRemoteUse(t, use) : line(t("connections.allowed"), lastUsed(lastUsedAt))} live>
            {cut(name, t("connections.remote"), t("ownComputers.cutQuestion", { name }), [
              use !== null && t("connections.cutStopsUse"),
              t("connections.cutIncoming", { name }),
              work.some(({ computerId }) => computerId === id) && t("connections.cutEndsWork"),
            ], () => own.cut(id))}
          </Row>
        ))}
        {activePhones(sharing).map(({ id, label, lastSeenAt }) => {
          const name = label ?? t("tailnetAccessTab.unknownDevice");
          const ends = sharing?.shares.filter(({ pairingId }) => pairingId === id).map(({ expiresAt }) => expiresAt) ?? [];
          const shared = ends.length === 0 ? t("connections.nothingShared") : ends.includes(null) ? t("connections.sharedUntilOff")
            : t("connections.sharedUntil", { time: formatMediumDateTime(Math.max(...ends.map(Number)), locale) });
          return (
            <Row key={id} name={name} kind={t("connections.kindOpensHere")} way="tailscale" detail={line(shared, lastSeenAt === null ? null : lastUsed(lastSeenAt))} live={ends.length > 0}>
              {cut(name, t("connections.remote"), t("ownComputers.cutQuestion", { name }), [t("connections.cutPhone")], () => api.tailnetSharing.revokePairing(id))}
            </Row>
          );
        })}
        {workers.filter(isOverTailscale).map(({ computerId, name, way, folders, state }) => (
          <Row key={`worker:${computerId}`} name={name} kind={t("connections.kindGives")} way={way} detail={line(t(STATE_KEYS[state]), folders.map((folder) => folder.name).join(", "))} live={state === "connected"}>
            {cut(name, t("connections.work"), t("connections.cutWorkerQuestion", { name }), [
              t("connections.cutWorker"), state !== "connected" && t("connections.cutReachesLater", { name }), t("connections.cutKeepsRemote"),
            ], () => own.leaveWork(computerId))}
          </Row>
        ))}
        {outgoing.filter(isOverNgrok).map(({ id, name, way, state, isOld, isGone }) => {
          const said = t(isOld || asked === id ? "connections.asking" : isGone ? "connections.goneThere" : NGROK_STATE_KEYS[state]);
          const folders = workers.find(({ computerId }) => computerId === id)?.folders.map((folder) => folder.name).join(", ") ?? null;
          return (
            <Row key={id} name={name} kind={t("connections.kindGives")} way={way} detail={isGone ? line(folders, said) : line(said, folders)} live={state === "connected" && !isOld}>
              {isGone ? action(t("connections.enterKey"), t("connections.enterKeyNamed", { name }), onEnterKey) : null}
              {state === "connected" ? null : action(t("connections.askNow"), t("connections.askNowNamed", { name }), () => { void askNow(id); }, asked !== null)}
              {cut(name, t("connections.workOverNgrok"), t("connections.cutWorkerQuestion", { name }), [
                state === "connected" && t("connections.cutNgrokWorker"), t("connections.cutNeedsNewKey"), state === "offline" && t("connections.cutNgrokStaysThere", { name }),
              ], () => own.cut(id))}
            </Row>
          );
        })}
        {work.filter(isOverTailscale).map(({ computerId, way, folders }) => {
          const name = incoming.find(({ id }) => id === computerId)?.name ?? "";
          const open = openJobs((id) => id === computerId);
          return (
            <Row key={`work:${computerId}`} name={name} kind={t("connections.kindTakes")} way={way} detail={line(t("connections.allowed"), folders.join(", "))} live>
              {cut(name, t("connections.work"), t("connections.endWorkQuestion", { name }), [
                t("connections.endWork", { name }), open > 0 && t("connections.endWorkStops", { count: open }), t("connections.cutKeepsRemote"),
              ], () => own.endWork(computerId))}
            </Row>
          );
        })}
        {showsThis ? (
          <Row
            name={t("connections.thisComputer")}
            kind={t("connections.kindTakesByKey")}
            way="ngrok"
            detail={ngrok.state === "open" ? line(openUntil, overNgrok.length > 0 ? t("connections.reopenNeedsKey") : null) : t(THIS_COMPUTER_KEYS[ngrok.state])}
            live={ngrok.state === "open"}
          >
            {ngrok.state === "closing" ? null
              : ngrok.state === "closed" ? action(t("connections.open"), t("connections.openThis"), onOpenThis)
              : action(t(ngrok.state === "close-failed" ? "connections.closeAgain" : "connections.close"), t("connections.closeThis"), closeThis)}
          </Row>
        ) : null}
        {overNgrok.map(({ id, name, way, lastUsedAt, folders }) => {
          const open = openJobs((computerId) => computerId === id);
          return (
            <Row key={id} name={name} kind={t("connections.kindTakes")} way={way} detail={line(t("connections.allowed"), folders.join(", "), lastUsed(lastUsedAt))} live={ngrok?.state === "open"}>
              {cut(name, t("connections.workOverNgrok"), t("connections.endWorkQuestion", { name }), [
                t("connections.endWork", { name }), open > 0 && t("connections.endWorkStops", { count: open }), t("connections.endNgrokWork"),
              ], () => own.cut(id))}
            </Row>
          );
        })}
        {isShared ? (
          <Row name={share.title} kind={t("connections.kindShared")} detail={t(share.state === "running" ? `artifactShare.${share.mode}Running` : "artifactShare.stopFailedTitle", { left: shareLeft })} live>
            {action(t("connections.show"), t("connections.showNamed", { name: share.title }), () => openShareDialog())}
            {action(t("connections.stop"), t("connections.stopNamed", { title: share.title }), () => { void artifactShareApi()?.stop(); })}
          </Row>
        ) : null}
        {telegram ? (
          <Row name={telegramName} kind={t("connections.other")} detail={t(telegram.state === "active" ? "ownComputers.stateConnected" : "connections.notActive")} live={telegram.state === "active"}>
            {action(t("connections.show"), t("connections.showNamed", { name: telegramName }), onOpenOther)}
            {cut(telegramName, t("connections.other"), t("ownComputers.cutQuestion", { name: telegramName }), [t("telegramConnection.disconnectNotice")], () => api.telegramConnection.disconnect())}
          </Row>
        ) : null}
        {localApi ? (
          <Row name={localApiName} kind={t("connections.other")} detail={t(LOCAL_API_KEYS[localApi])} live={localApi !== "after-restart"}>
            {action(t("connections.show"), t("connections.showNamed", { name: localApiName }), onOpenOther)}
          </Row>
        ) : null}
      </Rows>
      {computers?.tailscale === false ? <p className="text-micro text-muted-foreground">{t("connections.tailscaleOff")}</p> : null}
      {jobs.length > 0 ? (
        <section aria-labelledby="work-done-here" className="grid gap-2" data-testid="work-done-here">
          <h3 id="work-done-here" className="text-body-sm font-semibold">{t("connections.workHere")}</h3>
          {undoProblem ? <p role="alert" className="text-body-sm ave-mark-destructive">{undoProblem}</p> : null}
          <Rows>
            {jobs.map(({ id, title, computer, folder, state, undoable: count }) => (
              <Row
                key={id}
                name={title}
                detail={line(t("connections.givenBy", { name: computer }), folder, state === "over" ? t("connections.jobChanged", { count }) : t(state === "running" ? "connections.jobRunning" : "connections.jobWaiting"))}
                live={state === "running"}
              >
                {state === "over"
                  ? action(t("connections.undo"), t("connections.undoNamed", { title }), () => setQuestion({ title: t("connections.undoQuestion", { count }), text: t("connections.undoEffect"), action: t("connections.undo"), run: () => undo(id) }))
                  : action(t("connections.stop"), t("connections.stopNamed", { title }), () => { void change(() => own.stopJob(id)); })}
              </Row>
            ))}
          </Rows>
        </section>
      ) : null}
      </div>

      <Dialog open={question !== null} onOpenChange={(open) => { if (!open) setQuestion(null); }}>
        <DialogContent className="sm:max-w-md" data-testid="connection-question">
          <DialogHeader>
            <DialogTitle>{question?.title}</DialogTitle>
            <DialogDescription>{question?.text}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="sm:justify-start">
            <Button
              type="button"
              onClick={() => {
                setQuestion(null);
                void question?.run();
              }}
            >
              {question?.action}
            </Button>
            <Button type="button" variant="outline" onClick={() => setQuestion(null)}>{t("ownComputers.cancel")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
