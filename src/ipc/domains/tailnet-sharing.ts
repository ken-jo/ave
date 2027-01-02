import { ENDED_NOT_SAVED, EndedNotSavedError } from "../../shared/ended-not-saved.js";
import { TailnetOwnerIdentityError } from "../../main/tailnet-owner-identity.js";
// Pairing and sharing mutations require live local keyboard intent and the active conversation as the core knows it.
import { CHANNELS } from "../../contract/app-contract.js";
import { hasUserKeyboardIntentPayload, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";
import {
  isTailnetSharingActivatePairingInput,
  isTailnetSharingCreateCurrentConversationShareInput,
  isTailnetSharingCreateInvitationInput,
  isTailnetSharingRevokeInput,
  parseTailnetSharingCreatedInvitation,
  parseTailnetSharingSnapshot,
} from "../../shared/tailnet-sharing.js";
import { createCoreChannels, createCoreCommands, type CommandBody } from "../core-command.js";
import { announceStateChange } from "../state-changes.js";
import type { IpcDeps } from "../types.js";

const DISABLED = Object.freeze({ ok: false as const, error: "tailnet-sharing-disabled" as const });
const INPUT_INVALID = Object.freeze({ ok: false as const, error: "tailnet-sharing-input-invalid" as const });
const OPERATION_REJECTED = Object.freeze({
  ok: false as const,
  error: "tailnet-sharing-operation-rejected" as const,
});
const UNAVAILABLE = Object.freeze({ ok: false as const, error: "tailnet-sharing-unavailable" as const });

type Owner = NonNullable<ReturnType<NonNullable<IpcDeps["tailnetSharing"]>["owner"]>>;

export function registerTailnetSharingHandlers(deps: IpcDeps): void {
  const current = () => deps.tailnetSharing?.owner();
  const commands = createCoreCommands();
  const { handleRead, handleChange } = createCoreChannels(commands);
  /** Main refuses what it will not send. That the service is off is the core's answer, and it comes first. */
  const off = commands.command(`${CHANNELS.tailnetSharing.snapshot}:off`, () => current() ? null : DISABLED);
  const refused = async (refusal: object) => await off({}) ?? refusal;
  deps.tailnetSharing?.subscribe(() => announceStateChange(deps, { change: "tailnetSharing" }));

  handleRead(CHANNELS.tailnetSharing.snapshot, async () => {
    const owner = current();
    if (!owner) return DISABLED;
    try {
      const snapshot = parseTailnetSharingSnapshot(await owner.snapshot());
      return snapshot === null
        ? UNAVAILABLE : { ok: true as const, snapshot };
    } catch {
      return UNAVAILABLE;
    }
  });

  const change = <A>(channel: string, accepts: (payload: unknown) => payload is A, run: (owner: Owner, input: A) => Promise<object | null>) =>
    handleChange(channel, async (body: CommandBody) => {
      const owner = current();
      if (!owner) return DISABLED;
      try {
        return await run(owner, body as A) ?? OPERATION_REJECTED;
      } catch (error) {
        if (error instanceof TailnetOwnerIdentityError) return { ok: false as const, error: error.code };
        if (error instanceof EndedNotSavedError) return { ok: false as const, error: ENDED_NOT_SAVED };
        return OPERATION_REJECTED;
      }
    }, undefined, payload => {
      if (!hasUserKeyboardIntentPayload(payload)) return refused(USER_KEYBOARD_REQUIRED);
      return accepts(payload) ? undefined : refused(INPUT_INVALID);
    });
  const done = (accepted: boolean) => accepted ? { ok: true as const } : null;

  const { createInvitation, activatePairing, createCurrentConversationShare, revokeShare, revokePairing } = CHANNELS.tailnetSharing;
  change(createInvitation, isTailnetSharingCreateInvitationInput, async (owner, { duration }) => {
    const invitation = parseTailnetSharingCreatedInvitation(await owner.createInvitation(duration));
    return invitation && { ok: true as const, invitation };
  });
  change(activatePairing, isTailnetSharingActivatePairingInput, async (owner, { id }) => done(await owner.activatePairing(id)));
  change(createCurrentConversationShare, isTailnetSharingCreateCurrentConversationShareInput, async (owner, { pairingId, permission, duration }) =>
    done(await owner.createCurrentConversationShare(pairingId, permission, duration)));
  change(revokeShare, isTailnetSharingRevokeInput, async (owner, { id }) => done(await owner.revokeShare(id)));
  change(revokePairing, isTailnetSharingRevokeInput, async (owner, { id }) => done(await owner.revokePairing(id)));
}
