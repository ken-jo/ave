import { ENDED_NOT_SAVED } from "../../../shared/ended-not-saved.js";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import {
  NativeSelect,
  NativeSelectOption,
} from "../../../components/ui/native-select.js";
import {
  TAILNET_INVITATION_DURATION_PRESETS,
  TAILNET_SHARE_DURATION_PRESETS,
  type TailnetInvitationDurationPreset,
  type TailnetShareDurationPreset,
  type TailnetSharePermission,
  type TailnetSharingCreatedInvitation,
  type TailnetSharingErrorCode,
  type TailnetSharingMutationResult,
  type TailnetSharingSnapshot,
} from "../../../shared/tailnet-sharing.js";
import type { SettingsSectionFeedback } from "../components/PageShell.js";
import type { ReactNode } from "react";
import type { TailnetObserverSnapshot } from "../../../shared/tailnet-observer-config.js";
import { TailnetOriginQr } from "./TailnetOriginQr.js";
import { projectTailnetPairingSteps, verifiedTailnetPhoneOrigin } from "./tailnet-pairing-steps.js";
import { TailnetSetupCard } from "./TailnetSetupCard.js";
import { formatMediumDateTime } from "../../../shared/format-time.js";
import type { AveApi } from "../types.js";
import { useCopyFlash } from "../hooks/use-copy-flash.js";

export interface TailnetAccessContentProps {
  api: AveApi;
  /**
   * The owner closed the setup flow after it finished.
   *
   * Reported so an embedding surface can fold this away once the connection is
   * made. A failed connect does not report — the sentence saying why is drawn
   * inside the card, and hiding the card would hide it.
   */
  onCompleted?: () => void;
}

function durationLabel(
  value: TailnetInvitationDurationPreset | TailnetShareDurationPreset,
  t: (key: string) => string,
): string {
  switch (value) {
    case "10m": return t("tailnetAccessTab.duration10m");
    case "1h": return t("tailnetAccessTab.duration1h");
    case "8h": return t("tailnetAccessTab.duration8h");
    case "24h": return t("tailnetAccessTab.duration24h");
    case "until-off": return t("tailnetAccessTab.durationUntilOff");
  }

  return value;
}

/** Map each failure code to its actionable sentence. */
function errorText(error: TailnetSharingErrorCode, t: (key: string) => string): string {
  switch (error) {
    case "user-keyboard-required":
      return t("tailnetAccessTab.userGestureRequired");
    case "tailnet-sharing-disabled":
    case "tailnet-sharing-unavailable":
      return t("tailnetAccessTab.disabled");
    case "unauthorized":
    case "unauthorized-frame":
      return t("tailnetAccessTab.errorUnauthorized");
    case "tailnet-sharing-input-invalid":
      return t("tailnetAccessTab.errorInputInvalid");
    case "tailnet-owner-identity-unavailable":
      return t("tailnetAccessTab.errorOwnerIdentityUnavailable");
    case "tailnet-owner-identity-mismatch":
      return t("tailnetAccessTab.errorOwnerIdentityMismatch");
    case "tailnet-sharing-operation-rejected":
      return t("tailnetAccessTab.errorOperationRejected");
    case ENDED_NOT_SAVED:
      return t("formatIpcError.endedNotSaved");
  }

  return t("tailnetAccessTab.operationFailed");
}

type PairingStep = ReturnType<typeof projectTailnetPairingSteps>["setup"];
const QR_VERIFICATION_LIFETIME_MS = 30_000;

const STEP_REASONS = {
  checking: "tailnetAccessTab.loading",
  "observer-unavailable": "tailnetObserver.errorUnavailable",
  "tailnet-not-ready": "tailnetSetup.errorNotReady",
  "setup-required": "tailnetAccessTab.finishSetup",
  "web-unavailable": "tailnetAccessTab.webUnavailable",
  "sharing-unavailable": "tailnetAccessTab.disabled",
  identity: "tailnetAccessTab.errorOwnerIdentityUnavailable",
  "create-code": "tailnetAccessTab.inviteDescription",
  "enter-code": "tailnetAccessTab.enterCode",
  paired: "tailnetAccessTab.devicePaired",
  "own-device": "tailnetSetup.ownDeviceAdmissionOn",
  "await-visit": "tailnetAccessTab.awaitVisit",
  approve: "tailnetAccessTab.pairingsDescription",
  "no-active-pairing": "tailnetAccessTab.noActivePairing",
  "create-share": "tailnetAccessTab.awaitShare",
  "no-devices": "tailnetAccessTab.noPairings",
} as const;

const STEP_STATUS = {
  done: "tailnetAccessTab.stepDone",
  current: "tailnetAccessTab.stepCurrent",
  waiting: "tailnetAccessTab.stepWaiting",
  blocked: "tailnetAccessTab.stepBlocked",
} as const;

const PHONE_PREVIEW = {
  identity: "tailnetWorkReviews.reauthorizeHeading",
  unavailable: "tailnetAccessTab.webUnavailable",
  shared: "tailnetWorkReviews.connected",
  approval: "tailnetAccessTab.awaitApproval",
  connected: "tailnetAccessTab.awaitShare",
  visit: "tailnetAccessTab.awaitVisit",
} as const;

/** The page is long and its buttons stand far below the message, so an error is brought into view. */
function showFeedback(element: HTMLElement | null): void {
  element?.scrollIntoView?.({ block: "center" });
}

function formatCountdown(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

function PairingStepRow({ step, number, title, reason, children }: {
  step: PairingStep;
  number: number;
  title: string;
  reason: string | null;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <li data-testid={`tailnet-access-step-${number}`} data-status={step.status} data-reason={step.reason}
      aria-current={step.status === "current" ? "step" : undefined}
      className="flex gap-3 rounded-md border p-3">
      <span aria-hidden="true" className="grid size-6 shrink-0 place-content-center rounded-full bg-muted text-micro">{number}</span>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-body-sm font-medium">{title}</h3>
          <span className={step.status === "blocked" ? "text-micro ave-mark-destructive" : "text-micro text-muted-foreground"}>
            {t(STEP_STATUS[step.status])}
          </span>
        </div>
        {reason ? <p className={step.status === "blocked" ? "text-micro ave-mark-destructive" : "text-micro text-muted-foreground"}>{reason}</p> : null}
        {children}
      </div>
    </li>
  );
}

function formatPairingTime(time: number | null, unknown: string, locale: string): string {
  return time === null || Number.isNaN(new Date(time).getTime()) ? unknown : formatMediumDateTime(time, locale);
}

/** Local-owner controls for the Tailnet pairing/share boundary. The renderer may choose a fixed-duration preset and opaque
 * pairing id only; main resolves the current conversation and inserts fresh keyboard intent at the preload edge. */
export function TailnetAccessContent({ api, onCompleted }: TailnetAccessContentProps) {
  const { t, locale } = useTranslation();
  const invitationDurationId = useId();
  const sharePermissionId = useId();
  const shareDurationId = useId();
  const [snapshot, setSnapshot] = useState<TailnetSharingSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [observer, setObserver] = useState<TailnetObserverSnapshot | null>();
  const observerRevision = useRef(0);
  const [qrVerification, setQrVerification] = useState<{ invitationId: string; origin: string; expiresAt: number } | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [admissionTarget, setAdmissionTarget] = useState<HTMLDivElement | null>(null);
  const [now, setNow] = useState(Date.now);
  const refreshRequest = useRef(0);
  const [feedback, setFeedback] = useState<SettingsSectionFeedback>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [invitationDuration, setInvitationDuration] = useState<TailnetInvitationDurationPreset>("10m");
  const [shareDuration, setShareDuration] = useState<TailnetShareDurationPreset>("8h");
  const [sharePermission, setSharePermission] = useState<TailnetSharePermission>("observe");
  const [issuedInvitation, setIssuedInvitation] = useState<TailnetSharingCreatedInvitation | null>(null);
  /**
   * Pairing whose control share is one confirmation away.
   *
   * Enabling another device to control the running conversation is the action here
   * that cannot be taken back by revoking it later — whatever they drove has
   * already run — so it is asked twice. The question is drawn in the row it
   * belongs to rather than in a window-modal dialog, which would freeze the
   * whole app for a decision about one pairing.
   */
  const [controlShareToConfirm, setControlShareToConfirm] = useState<string | null>(null);
  const { copied, copy: copyToClipboard, reset: resetCopied } = useCopyFlash();
  const invitationButtonRef = useRef<HTMLButtonElement | null>(null);

  const handleObserverSnapshot = useCallback((next: TailnetObserverSnapshot | null) => {
    observerRevision.current += 1;
    const origin = verifiedTailnetPhoneOrigin(next);
    setQrVerification(current => current?.origin === origin ? current : null);
    setObserver(next);
  }, []);

  const refresh = useCallback(async () => {
    const request = ++refreshRequest.current;
    setLoading(true);
    try {
      const result = await api.tailnetSharing.snapshot();
      if (request !== refreshRequest.current) return;
      if (result.ok) {
        setSnapshot(result.snapshot);
        return;
      }
      setSnapshot(null);
      setFeedback({ tone: "error", text: errorText(result.error, t) });
    } catch {
      if (request !== refreshRequest.current) return;
      setSnapshot(null);
      setFeedback({ tone: "error", text: t("tailnetAccessTab.operationFailed") });
    } finally {
      if (request === refreshRequest.current) setLoading(false);
    }
  }, [api, t]);

  useEffect(() => {
    void refresh();
    return api.tailnetSharing.onChanged(() => {
      void refresh();
    });
  }, [api, refresh]);

  useEffect(() => {
    if (issuedInvitation === null && !snapshot?.invitations.length && !snapshot?.pairings.some(pairing => pairing.expiresAt !== null) && !snapshot?.shares.length) return;
    const timer = window.setInterval(() => {
      const time = Date.now();
      setNow(time);
      setQrVerification(current => current !== null && current.expiresAt <= time ? null : current);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [issuedInvitation, snapshot]);

  const issuedInvitationId = issuedInvitation?.id;
  useEffect(() => {
    if (issuedInvitationId === undefined) return;
    let current = true;
    const revision = observerRevision.current;
    const expiresAt = Date.now() + QR_VERIFICATION_LIFETIME_MS;
    void (async () => {
      const verification = await api.tailnetObserver.snapshot().catch(() => null);
      if (!current || revision !== observerRevision.current) return;
      const next = verification?.ok ? verification.snapshot : null;
      handleObserverSnapshot(next);
      const origin = verifiedTailnetPhoneOrigin(next);
      if (origin !== null) setQrVerification({ invitationId: issuedInvitationId, origin, expiresAt });
    })();
    return () => { current = false; };
  }, [api, handleObserverSnapshot, issuedInvitationId]);

  const steps = projectTailnetPairingSteps({ observer, sharing: snapshot, loading, now });
  const pendingPairings = snapshot?.pairings.filter(pairing => pairing.state === "pending") ?? [];
  const activePairings = snapshot?.pairings.filter(pairing => pairing.state === "active") ?? [];
  const visibleInvitation = issuedInvitation !== null && issuedInvitation.expiresAt > now
    && snapshot?.invitations.some(entry => entry.id === issuedInvitation.id)
    ? issuedInvitation : null;
  const qrOrigin = qrVerification !== null && qrVerification.invitationId === visibleInvitation?.id
    && qrVerification.expiresAt > now ? qrVerification.origin : null;

  const runMutation = useCallback(async (
    key: string,
    operation: () => Promise<TailnetSharingMutationResult>,
  ) => {
    setBusy(key);
    setFeedback(null);
    try {
      const result = await operation();
      if (!result.ok) {
        setFeedback({ tone: "error", text: errorText(result.error, t) });
        return;
      }
      setFeedback({ tone: "success", text: t("tailnetAccessTab.operationSucceeded") });
      await refresh();
    } catch {
      setFeedback({ tone: "error", text: t("tailnetAccessTab.operationFailed") });
    } finally {
      setBusy(null);
    }
  }, [refresh, t]);

  const createInvitation = useCallback(async () => {
    setBusy("invitation");
    setFeedback(null);
    resetCopied();
    try {
      const result = await api.tailnetSharing.createInvitation(invitationDuration);
      if (!result.ok) {
        setFeedback({ tone: "error", text: errorText(result.error, t) });
        return;
      }
      // This component state is the sole renderer home of the raw code. A snapshot/change event can never recreate it after
      // unmount.
      setIssuedInvitation(result.invitation);
      setFeedback({ tone: "success", text: t("tailnetAccessTab.operationSucceeded") });
      await refresh();
    } catch {
      setFeedback({ tone: "error", text: t("tailnetAccessTab.operationFailed") });
    } finally {
      setBusy(null);
    }
  }, [api, invitationDuration, refresh, t]);

  const copyInvitation = useCallback(() => {
    if (visibleInvitation && visibleInvitation.expiresAt > Date.now()) copyToClipboard(visibleInvitation.code);
  }, [copyToClipboard, visibleInvitation]);

  /**
   * Hand the reader to the invitation control rather than draw a second one.
   *
   * Setup finishes at the account connection step, and the one-use code that does
   * that already has a home below. Minting it from two places would put the
   * same secret on screen twice, so the last wizard step moves focus here.
   */
  const focusInvitationControl = useCallback(() => {
    const button = invitationButtonRef.current;
    if (button === null) return;
    button.scrollIntoView({ block: "center" });
    button.focus();
  }, []);

  const createShare = useCallback((pairingId: string) => {
    if (sharePermission === "control") {
      setControlShareToConfirm(pairingId);
      return;
    }
    void runMutation(
      `share:${pairingId}`,
      () => api.tailnetSharing.createCurrentConversationShare(pairingId, sharePermission, shareDuration),
    );
  }, [api, runMutation, shareDuration, sharePermission]);

  const confirmControlShare = useCallback((pairingId: string) => {
    setControlShareToConfirm(null);
    void runMutation(
      `share:${pairingId}`,
      () => api.tailnetSharing.createCurrentConversationShare(pairingId, "control", shareDuration),
    );
  }, [api, runMutation, shareDuration]);

  const identityError = snapshot?.ownerIdentityError;
  const reason = (step: PairingStep) => {
    if (step.reason === "identity" && identityError) return errorText(identityError, t);
    return step.reason ? t(STEP_REASONS[step.reason]) : null;
  };
  const preview = identityError ? "identity"
    : steps.origin === null ? "unavailable"
    : steps.sharingCurrentConversation ? "shared"
    : steps.pending.length > 0 ? "approval"
    : steps.active.length > 0 || observer?.ownDeviceAdmission ? "connected"
    : "visit";

  return (
    <div className="space-y-4" data-testid="tailnet-access-content" data-settings-section="remote-tailnet" tabIndex={-1}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="max-w-prose space-y-1 text-body-sm text-muted-foreground">
          <p>{t("tailnetAccessTab.pageDescription")}</p>
          <p>{t("tailnetAccessTab.pairingIsNotAccess")}</p>
        </div>
        <Button variant="outline" disabled={busy !== null} onClick={() => {
          setFeedback(null);
          setRefreshVersion(version => version + 1);
          void refresh();
        }}>
          {t("tailnetAccessTab.refresh")}
        </Button>
      </div>
      {feedback ? <p ref={feedback.tone === "error" ? showFeedback : undefined} role={feedback.tone === "error" ? "alert" : "status"} data-testid="tailnet-access-feedback" className={feedback.tone === "error" ? "text-body-sm ave-mark-destructive" : "text-body-sm"}>{feedback.text}</p> : null}
      {identityError ? <p role="alert" data-testid="tailnet-access-identity-warning" className="text-body-sm ave-mark-destructive">{errorText(identityError, t)}</p> : null}
      <div className="flex flex-wrap items-start gap-4">
        <ol className="min-w-0 flex-[3_1_26rem] space-y-2" aria-label={t("tailnetAccessTab.stepsLabel")}>
          <PairingStepRow step={steps.setup} number={1} title={t("tailnetAccessTab.detectedTitle")} reason={reason(steps.setup)}>
            <TailnetSetupCard
              api={api}
              onSnapshot={handleObserverSnapshot}
              refreshVersion={refreshVersion}
              admissionTarget={admissionTarget}
              onCreateInvitation={focusInvitationControl}
              {...(onCompleted ? { onSetupClosed: onCompleted } : {})}
            />
          </PairingStepRow>

          <PairingStepRow step={steps.invite} number={2} title={t("tailnetAccessTab.inviteTitle")} reason={reason(steps.invite)}>
            {snapshot ? <>
            <div className="flex flex-wrap items-end gap-3">
              <label htmlFor={invitationDurationId} className="grid gap-1 text-micro font-medium">
                <span>{t("tailnetAccessTab.inviteDurationLabel")}</span>
                <NativeSelect
                  id={invitationDurationId}
                  data-settings-transient="invitation-and-share-draft"
                  value={invitationDuration}
                  disabled={busy !== null}
                  onChange={(event) => setInvitationDuration(event.target.value as TailnetInvitationDurationPreset)}
                  data-testid="tailnet-access-invitation-duration"
                >
                  {TAILNET_INVITATION_DURATION_PRESETS.map((duration) => (
                    <NativeSelectOption key={duration} value={duration}>{durationLabel(duration, t)}</NativeSelectOption>
                  ))}
                </NativeSelect>
              </label>
              <Button
                ref={invitationButtonRef}
                disabled={busy !== null}
                onClick={() => void createInvitation()}
                data-testid="tailnet-access-create-invitation"
              >
                {t(visibleInvitation ? "tailnetAccessTab.newCode" : "tailnetAccessTab.createInvitation")}
              </Button>
            </div>

            {visibleInvitation ? (
              <div className="mt-3 flex flex-wrap gap-3 rounded-md border bg-card p-3" data-testid="tailnet-access-issued-invitation">
                {qrOrigin ? <TailnetOriginQr origin={qrOrigin} label={t("tailnetAccessTab.qrLabel")} /> : null}
                <div className="min-w-0 flex-1">
                  <p className="text-micro font-medium">{t("tailnetAccessTab.createdInvitationTitle")}</p>
                  <p className="mt-1 text-micro text-muted-foreground">{t("tailnetAccessTab.createdInvitationDescription")}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <code className="max-w-full overflow-x-auto rounded bg-background px-2 py-1 font-mono text-micro" data-testid="tailnet-access-invitation-code">
                      {visibleInvitation.code}
                    </code>
                    <Button variant="outline" onClick={copyInvitation} data-testid="tailnet-access-copy-invitation">
                      {copied ? t("tailnetAccessTab.copied") : t("tailnetAccessTab.copy")}
                    </Button>
                  </div>
                  <p className="mt-2 text-dense text-muted-foreground">
                    {t("tailnetAccessTab.expiresAt", { time: formatMediumDateTime(visibleInvitation.expiresAt, locale) })}
                    {" · "}
                    {t("tailnetAccessTab.countdown", { time: formatCountdown(visibleInvitation.expiresAt - now) })}
                  </p>
                </div>
              </div>
            ) : null}
            </> : null}
          </PairingStepRow>

          <PairingStepRow step={steps.approval} number={3} title={t("tailnetAccessTab.pairingsTitle")} reason={reason(steps.approval)}>
            <div ref={setAdmissionTarget} />
            {pendingPairings.length > 0 ? (
              <ul className="space-y-2" data-testid="tailnet-access-pairings">
                {pendingPairings.map(pairing => (
                  <li key={pairing.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-3 py-2">
                    <div className="min-w-0">
                      <p className="break-words text-micro font-medium"><bdi>{pairing.label ?? t("tailnetAccessTab.unknownDevice")}</bdi></p>
                      <code className="font-mono text-micro">Tailnet · {pairing.actorFingerprint}</code>
                      <p className="text-micro text-muted-foreground">
                        {t("tailnetAccessTab.claimedAt", { time: formatPairingTime(pairing.claimedAt, t("tailnetAccessTab.unknownTime"), locale) })}
                      </p>
                    </div>
                    <Button size="sm" disabled={busy !== null} onClick={() => void runMutation(`activate:${pairing.id}`, () => api.tailnetSharing.activatePairing(pairing.id))}>
                      {t("tailnetAccessTab.activate")}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
          </PairingStepRow>

          <PairingStepRow step={steps.share} number={4} title={t("tailnetAccessTab.shareTitle")} reason={reason(steps.share)}>
            {activePairings.length > 0 ? <>
              <p className="mb-2 text-micro text-muted-foreground">{t("tailnetAccessTab.shareDescription")}</p>
            <div className="mb-3 flex flex-wrap items-end gap-3">
              <label htmlFor={sharePermissionId} className="grid gap-1 text-micro font-medium">
                <span>{t("tailnetAccessTab.sharePermissionLabel")}</span>
                <NativeSelect
                  id={sharePermissionId}
                  data-settings-transient="invitation-and-share-draft"
                  value={sharePermission}
                  disabled={busy !== null}
                  onChange={(event) => {
                    // The pending question was about a control grant; changing the access level makes it a question about something else.
                    setControlShareToConfirm(null);
                    setSharePermission(event.target.value as TailnetSharePermission);
                  }}
                  data-testid="tailnet-access-share-permission"
                >
                  <NativeSelectOption value="observe">{t("tailnetAccessTab.observe")}</NativeSelectOption>
                  <NativeSelectOption value="control">{t("tailnetAccessTab.control")}</NativeSelectOption>
                </NativeSelect>
              </label>
              <label htmlFor={shareDurationId} className="grid gap-1 text-micro font-medium">
                <span>{t("tailnetAccessTab.shareDurationLabel")}</span>
                <NativeSelect
                  id={shareDurationId}
                  data-settings-transient="invitation-and-share-draft"
                  value={shareDuration}
                  disabled={busy !== null}
                  onChange={(event) => setShareDuration(event.target.value as TailnetShareDurationPreset)}
                  data-testid="tailnet-access-share-duration"
                >
                  {TAILNET_SHARE_DURATION_PRESETS.map((duration) => (
                    <NativeSelectOption key={duration} value={duration}>{durationLabel(duration, t)}</NativeSelectOption>
                  ))}
                </NativeSelect>
              </label>
            </div>

              <ul className="space-y-2" data-testid="tailnet-access-active-pairings">
                {activePairings.map((pairing) => (
                  <li key={pairing.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-card/(--opacity-half) px-3 py-2">
                    <code className="font-mono text-micro">Tailnet · {pairing.actorFingerprint}</code>
                    {controlShareToConfirm === pairing.id ? (
                      <div
                        className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2"
                        data-testid="tailnet-access-control-confirm"
                      >
                        <p className="min-w-0 flex-1 text-dense text-muted-foreground">
                          {t("tailnetAccessTab.controlConfirm")}
                        </p>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy !== null}
                          onClick={() => setControlShareToConfirm(null)}
                          data-testid="tailnet-access-control-confirm-cancel"
                        >
                          {t("tailnetAccessTab.controlConfirmCancel")}
                        </Button>
                        <Button
                          size="sm"
                          disabled={busy !== null}
                          onClick={() => confirmControlShare(pairing.id)}
                          data-testid="tailnet-access-control-confirm-accept"
                        >
                          {t("tailnetAccessTab.controlConfirmAccept")}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => createShare(pairing.id)}
                        data-testid="tailnet-access-create-share"
                      >
                        {t("tailnetAccessTab.createShare")}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </> : null}
            {snapshot ? <div className="mt-4">
              {snapshot.shares.length === 0 ? (
                <p className="text-body-sm text-muted-foreground">{t("tailnetAccessTab.noShares")}</p>
              ) : (
                <ul className="space-y-2" data-testid="tailnet-access-shares">
                  {snapshot.shares.map((share) => (
                    <li key={share.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-card/(--opacity-half) px-3 py-2">
                      <div className="min-w-0">
                                                <p className="text-micro font-medium">
                          {t(share.isCurrentConversation ? "tailnetAccessTab.currentConversation" : "tailnetAccessTab.otherConversation")}
                          {" · "}<code className="font-mono">Tailnet · {share.actorFingerprint}</code>
                        </p>
                        <p className="mt-0.5 text-dense text-muted-foreground">
                          {share.permission === "observe" ? t("tailnetAccessTab.observe") : t("tailnetAccessTab.control")}
                          {" · "}{share.expiresAt === null ? t("tailnetAccessTab.durationUntilOff") : t("tailnetAccessTab.expiresAt", { time: formatMediumDateTime(share.expiresAt, locale) })}
                        </p>
                      </div>
                      <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void runMutation(`revoke-share:${share.id}`, () => api.tailnetSharing.revokeShare(share.id))}>
                        {t("tailnetAccessTab.revokeShare")}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div> : null}
          </PairingStepRow>

          <PairingStepRow step={steps.devices} number={5} title={t("tailnetAccessTab.devicesTitle")} reason={reason(steps.devices)}>
            {snapshot && snapshot.pairings.length > 0 ? (
              <ul className="space-y-2" data-testid="tailnet-access-devices">
                {snapshot.pairings.map(pairing => (
                  <li key={pairing.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-3 py-2">
                    <div className="min-w-0">
                      <p className="break-words text-micro font-medium"><bdi>{pairing.label ?? t("tailnetAccessTab.unknownDevice")}</bdi></p>
                      <p className="text-micro text-muted-foreground">
                        <code className="font-mono">Tailnet · {pairing.actorFingerprint}</code>
                        {" · "}{t(pairing.state === "active" ? "tailnetAccessTab.active" : "tailnetAccessTab.pending")}
                        {" · "}{t("tailnetAccessTab.shareCount", { count: snapshot.shares.filter(share => share.pairingId === pairing.id).length })}
                      </p>
                      <p className="text-micro text-muted-foreground">{t("tailnetAccessTab.lastSeenAt", {
                        time: formatPairingTime(pairing.lastSeenAt, t("tailnetAccessTab.unknownTime"), locale),
                      })}</p>
                    </div>
                    {pairing.state === "active" ? <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void runMutation(`revoke-pairing:${pairing.id}`, () => api.tailnetSharing.revokePairing(pairing.id))}>
                      {t("tailnetAccessTab.revokePairing")}
                    </Button> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </PairingStepRow>
        </ol>

        <aside className="min-w-0 flex-[1_1_12rem] rounded-lg border bg-card p-3">
          <p className="text-micro font-medium">{t("tailnetAccessTab.phonePreview")}</p>
          <p className="mt-2 text-body-sm text-muted-foreground" data-testid="tailnet-access-phone-preview">
            {t(PHONE_PREVIEW[preview])}
          </p>
        </aside>
      </div>
    </div>
  );
}
