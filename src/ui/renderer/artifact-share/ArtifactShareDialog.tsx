import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { Loader } from "../../../components/ui/loader.js";
import { Segmented } from "../../../components/ui/segmented.js";
import { useTranslation } from "../../../i18n/react.js";
import {
  ARTIFACT_SHARE_MINUTES,
  DEFAULT_ARTIFACT_SHARE_MINUTES,
  type ArtifactShareMinutes,
  type ArtifactShareStartResult,
} from "../../../shared/artifact-share.js";
import { InstallCommandRow } from "../components/InstallCommandRow.js";
import { NGROK_SIGN_IN_COMMAND } from "../../../shared/ngrok-setup.js";
import { NgrokInstallGuide } from "../components/NgrokInstallGuide.js";
import { useCopyFlash } from "../hooks/use-copy-flash.js";
import { isRemoteMainWindow } from "../utils/main-window-role.js";
import { artifactShareApi, closeShareDialog, prepareShareAgain, startShare, stepAsideForInstall, useArtifactShare } from "./share-store.js";
import { useTimeLeft } from "./use-time-left.js";

type StartFailure = Extract<ArtifactShareStartResult, { ok: false }>;

const FAILURE_KEYS: Partial<Record<StartFailure["error"], string>> = {
  "limit-reached": "artifactShare.failed.limit-reached",
  "input-invalid": "artifactShare.failed.input-invalid",
  "already-sharing": "artifactShare.failed.already-sharing",
};

function CopyRow({ label, shown, value, testId, large = false }: { label: string; shown: string; value: string; testId: string; large?: boolean }) {
  const { t } = useTranslation();
  const { copied, copy } = useCopyFlash();
  return (
    <div className="grid gap-1">
      <span className="text-micro text-muted-foreground">{label}</span>
      <div className="flex min-w-0 items-center gap-2">
        <code className={`min-w-0 flex-1 select-all truncate rounded bg-muted px-2 py-1 font-mono ${large ? "text-body" : "text-micro"}`} data-testid={testId}>{shown}</code>
        <Button type="button" size="sm" variant="outline" className="gap-1.5" aria-label={t("artifactShare.copyLabel", { label })} onClick={() => copy(value)} data-testid={`${testId}-copy`}>
          {copied ? <Check className="size-3" aria-hidden={true} /> : <Copy className="size-3" aria-hidden={true} />}
          {t(copied ? "subscriptionProvidersSection.commandCopied" : "subscriptionProvidersSection.copyCommand")}
        </Button>
      </div>
    </div>
  );
}

function RunningShare({ url, number }: { url: string; number?: string }) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-3">
      <div className="grid gap-1">
        <CopyRow label={t("artifactShare.link")} shown={url} value={url} testId="artifact-share-link" />
        <p className="text-micro text-muted-foreground">{t("artifactShare.visitHint")}</p>
      </div>
      {number === undefined ? null : (
        <div className="grid gap-1">
          <CopyRow label={t("artifactShare.number")} shown={`${number.slice(0, 3)} ${number.slice(3)}`} value={number} testId="artifact-share-number" large />
          <p className="text-micro text-muted-foreground">{t("artifactShare.numberHint")}</p>
        </div>
      )}
    </div>
  );
}

/** Before a share starts: who will see it, for how long, and whatever ngrok still needs. */
function ShareSetup() {
  const { t } = useTranslation();
  const { draft } = useArtifactShare();
  const [minutes, setMinutes] = useState<ArtifactShareMinutes>(DEFAULT_ARTIFACT_SHARE_MINUTES);
  const [failure, setFailure] = useState<StartFailure | null>(null);
  const [installed, setInstalled] = useState(true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void artifactShareApi()?.ngrokInstalled().then(setInstalled, () => undefined);
  }, []);
  const api = artifactShareApi();
  if (!draft || !api) return null;

  const start = async (): Promise<void> => {
    setBusy(true);
    const result = await startShare(api, draft, minutes);
    setBusy(false);
    if (result.ok) return;
    setFailure(result);
    setInstalled(result.error !== "not-installed");
  };
  const usedBy = failure?.error === "in-use" && "usedBy" in failure ? failure.usedBy : null;
  const needsSignIn = failure?.error === "not-signed-in";
  const message = usedBy ? t(`ngrokSetup.inUse.${usedBy}`)
    : failure && failure.error !== "not-installed" && !needsSignIn ? t(FAILURE_KEYS[failure.error] ?? "artifactShare.failed.start-failed") : null;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t(`artifactShare.${draft.mode}Action`)}</DialogTitle>
        <DialogDescription className={draft.mode === "public" ? "text-warning" : undefined} data-testid="artifact-share-audience">{t(`artifactShare.${draft.mode}Audience`)}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-3 text-body-sm">
        <p className="truncate font-medium">{draft.title}</p>
        <p className="text-micro text-muted-foreground">{t(isRemoteMainWindow() ? "artifactShare.relayFromAfar" : "artifactShare.relay")}</p>
        <div className="grid justify-items-start gap-1">
          <span className="text-micro text-muted-foreground">{t("artifactShare.duration")}</span>
          <Segmented aria-label={t("artifactShare.duration")} size="sm" value={String(minutes)}
            onValueChange={(value) => setMinutes(ARTIFACT_SHARE_MINUTES.find((entry) => String(entry) === value) as ArtifactShareMinutes)}
            options={ARTIFACT_SHARE_MINUTES.map((value) => ({ value: String(value), label: t(value === null ? "artifactShare.untilStopped" : `artifactShare.minutes.${value}`) }))} />
          {minutes === null ? <p className="text-micro" data-testid="artifact-share-until-stopped">{t(isRemoteMainWindow() ? "artifactShare.untilStoppedHintFromAfar" : "artifactShare.untilStoppedHint")}</p> : null}
        </div>
        {installed ? null : <NgrokInstallGuide checking={busy} onCheckAgain={() => void start()} onRun={stepAsideForInstall} />}
        {needsSignIn ? (
          <div className="grid gap-2 rounded-md border border-dashed px-3 py-2 text-micro text-muted-foreground" data-testid="artifact-share-sign-in">
            <p role="alert" className="font-medium text-foreground">{t(isRemoteMainWindow() ? "ngrokSetup.signInNeededFromAfar" : "ngrokSetup.signInNeeded")}</p>
            <InstallCommandRow command={`${NGROK_SIGN_IN_COMMAND} <${t("ngrokSetup.tokenPlaceholder")}>`} testIdPrefix="ngrok-sign-in" />
          </div>
        ) : null}
        {message ? <p role="alert" className="text-destructive" data-testid="artifact-share-failure">{message}</p> : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={closeShareDialog}>{t("artifactShare.cancel")}</Button>
        {usedBy ? (
          <Button type="button" variant="danger" onClick={() => void api.stopOther().then(() => setFailure(null), () => undefined)}>{t(`ngrokSetup.stop.${usedBy}`)}</Button>
        ) : installed ? (
          <Button type="button" disabled={busy} onClick={() => void start()} data-testid="artifact-share-start">
            {busy ? <Loader size={14} /> : null}
            {t(needsSignIn ? "subscriptionProvidersSection.checkAgain" : "artifactShare.start")}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

function CurrentShare() {
  const { t } = useTranslation();
  const { snapshot, draft } = useArtifactShare();
  const left = useTimeLeft(snapshot.state === "running" ? snapshot.endsAt : null);
  const close = <Button type="button" variant="outline" onClick={closeShareDialog}>{t("artifactShare.close")}</Button>;
  if (snapshot.state === "ended") {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{t("artifactShare.endedTitle")}</DialogTitle>
          <DialogDescription data-testid="artifact-share-ended">{t(`artifactShare.ended.${snapshot.reason}`)}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          {close}
          {draft ? <Button type="button" onClick={prepareShareAgain} data-testid="artifact-share-again">{t(draft.mode === "private" ? "artifactShare.againWithNumber" : "artifactShare.again")}</Button> : null}
        </DialogFooter>
      </>
    );
  }
  if (snapshot.state === "stop-failed") {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{t("artifactShare.stopFailedTitle")}</DialogTitle>
          <DialogDescription className="text-warning" data-testid="artifact-share-stop-failed">{t("artifactShare.stopFailed")}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="danger" onClick={() => void artifactShareApi()?.stop()} data-testid="artifact-share-dialog-stop">{t("artifactShare.stopAgain")}</Button>
          {close}
        </DialogFooter>
      </>
    );
  }
  if (snapshot.state !== "running") return null;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t(`artifactShare.${snapshot.mode}Running`, { left })}</DialogTitle>
        <DialogDescription className="truncate">{snapshot.title}</DialogDescription>
      </DialogHeader>
      <RunningShare url={snapshot.url} number={snapshot.number} />
      <DialogFooter>
        <Button type="button" variant="danger" onClick={() => void artifactShareApi()?.stop()} data-testid="artifact-share-dialog-stop">{t("artifactShare.stop")}</Button>
        {close}
      </DialogFooter>
    </>
  );
}

export function ArtifactShareDialog() {
  const { dialogOpen, snapshot } = useArtifactShare();
  return (
    <Dialog open={dialogOpen} onOpenChange={(open) => { if (!open) closeShareDialog(); }}>
      <DialogContent size="sm" data-testid="artifact-share-dialog">
        {/* The setup stays mounted while a start is tried, so a refusal finds what the person chose. */}
        {snapshot.state === "idle" || snapshot.state === "starting" ? <ShareSetup /> : <CurrentShare />}
      </DialogContent>
    </Dialog>
  );
}
