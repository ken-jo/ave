import type { TailnetObserverSnapshot } from "../../../shared/tailnet-observer-config.js";
import { isTailnetShareOver, type TailnetSharingSnapshot } from "../../../shared/tailnet-sharing.js";
import { isTailnetWebOrigin } from "../../../shared/tailnet-web-origin.js";

export function verifiedTailnetPhoneOrigin(snapshot: TailnetObserverSnapshot | null): string | null {
  if (snapshot === null) return null;
  return isTailnetWebOrigin(snapshot.verifiedWebOrigin) ? snapshot.verifiedWebOrigin : null;
}

type StepStatus = "done" | "current" | "waiting" | "blocked";
type StepReason =
  | "checking" | "observer-unavailable" | "tailnet-not-ready" | "setup-required" | "web-unavailable"
  | "sharing-unavailable" | "identity" | "create-code" | "enter-code" | "paired"
  | "own-device" | "await-visit" | "approve" | "no-active-pairing" | "create-share" | "share-again" | "no-devices";
type Step = { readonly status: StepStatus; readonly reason?: StepReason };

/** Summarizes progress for display. Controls use the original host snapshots. */
export function projectTailnetPairingSteps(input: {
  observer: TailnetObserverSnapshot | null | undefined;
  sharing: TailnetSharingSnapshot | null;
  loading: boolean;
  now: number;
}) {
  const { observer, sharing, loading, now } = input;
  const origin = verifiedTailnetPhoneOrigin(observer ?? null);
  const pairings = sharing?.pairings.filter(pairing => pairing.expiresAt === null || pairing.expiresAt > now) ?? [];
  const pending = pairings.filter(pairing => pairing.state === "pending");
  const active = pairings.filter(pairing => pairing.state === "active");
  const shares = sharing?.shares.filter(share => !isTailnetShareOver(share.expiresAt, now)) ?? [];
  const currentShares = shares.filter(share => share.isCurrentConversation);
  const sharingCurrentConversation = currentShares.length > 0;
  // A share from a setup that let phones only watch. Sharing again replaces it, which helps once this computer lets phones act.
  const watchOnlyShare = observer?.effective.controllerEnabled === true && currentShares.some(share => share.permission === "observe");
  const hasInvitation = sharing?.invitations.some(invitation => invitation.expiresAt > now) ?? false;
  const done: Step = { status: "done" };
  const setup: Step = origin !== null ? done
    : observer === undefined ? { status: "waiting", reason: "checking" }
    : observer === null ? { status: "blocked", reason: "observer-unavailable" }
    : observer.environment.state !== "ready" ? { status: "blocked", reason: "tailnet-not-ready" }
    : observer.listeningPort === null ? { status: "current", reason: "setup-required" }
    : { status: "blocked", reason: "web-unavailable" };

  // A configured listener may still support native invites and sharing when its phone URL is unavailable.
  const sharingStatus: Step | null = sharing?.ownerIdentityError ? { status: "blocked", reason: "identity" }
    : sharing === null && loading ? { status: "waiting", reason: "checking" }
    : sharing === null ? { status: origin === null ? "waiting" : "blocked", reason: "sharing-unavailable" }
    : null;
  const ownDevice = observer?.ownDeviceAdmission === true;
  const invite: Step = sharingStatus ?? (hasInvitation ? { status: "current", reason: "enter-code" }
    : pairings.length > 0 ? { status: "done", reason: "paired" }
    : ownDevice ? { status: "done", reason: "own-device" }
    : origin === null ? { status: "waiting", reason: "web-unavailable" }
    : { status: "waiting", reason: "create-code" });
  const approval: Step = sharingStatus ?? (pending.length > 0 ? { status: "current", reason: "approve" }
    : ownDevice ? { status: "done", reason: "own-device" }
    : active.length > 0 ? done
    : { status: "waiting", reason: origin === null ? "web-unavailable" : "await-visit" });
  const share: Step = sharingStatus ?? (watchOnlyShare && active.length > 0 ? { status: "current", reason: "share-again" }
    : sharingCurrentConversation ? done
    : active.length === 0 ? { status: "waiting", reason: "no-active-pairing" }
    : { status: "current", reason: "create-share" });
  const devices: Step = sharingStatus ?? (active.length > 0 && shares.length > 0 ? done
    : pairings.length > 0 ? { status: "waiting", reason: pending.length > 0 ? "approve" : "create-share" }
    : { status: "waiting", reason: "no-devices" });

  return { origin, sharingCurrentConversation, setup, invite, approval, share, devices, pending, active, shares };
}
