// Connection mutations require live local keyboard intent; the core derives the conversation, never the page.
import { CHANNELS } from "../../contract/app-contract.js";
import { hasUserKeyboardIntentPayload, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";
import {
  isTelegramApproveCurrentConversationInput,
  isTelegramConnectInput,
  isTelegramSetOwnerUserIdInput,
  isTelegramIntentOnlyInput,
  isTelegramRevokeInput,
  parseTelegramConnectionMutationResult,
  parseTelegramConnectionSnapshotResult,
  parseTelegramCreatePairingCodeResult,
} from "../../shared/telegram-connection.js";
import { createCoreChannels, createCoreCommands, type CommandBody } from "../core-command.js";
import { announceStateChange } from "../state-changes.js";
import type { IpcDeps } from "../types.js";

const DISABLED = Object.freeze({
  ok: false as const,
  error: "telegram-connection-disabled" as const,
});
const INPUT_INVALID = Object.freeze({
  ok: false as const,
  error: "telegram-connection-input-invalid" as const,
});
const OPERATION_REJECTED = Object.freeze({
  ok: false as const,
  error: "telegram-connection-operation-rejected" as const,
});
const UNAVAILABLE = Object.freeze({
  ok: false as const,
  error: "telegram-connection-unavailable" as const,
});

type Service = NonNullable<IpcDeps["telegramConnectionService"]>;

export function registerTelegramConnectionHandlers(deps: IpcDeps): void {
  const service = deps.telegramConnectionService;
  const commands = createCoreCommands();
  const { handleRead, handleChange } = createCoreChannels(commands);
  /** Main refuses what it will not send. That the service is off is the core's answer, and it comes first. */
  const off = commands.command(`${CHANNELS.telegramConnection.snapshot}:off`, () => service ? null : DISABLED);
  const refused = async (refusal: object) => await off({}) ?? refusal;
  service?.subscribe(() => announceStateChange(deps, { change: "telegram" }));

  handleRead(CHANNELS.telegramConnection.snapshot, async () => {
    if (!service) return DISABLED;
    try {
      return parseTelegramConnectionSnapshotResult(await service.snapshot()) ?? UNAVAILABLE;
    } catch {
      return UNAVAILABLE;
    }
  });

  /** The page's payload is judged in main, so a malformed one, or a token that is none, never crosses. */
  const change = <A>(
    channel: string, accepts: (payload: unknown) => payload is A, run: (service: Service, input: A) => Promise<unknown>,
    parse: (reply: unknown) => object | null = parseTelegramConnectionMutationResult,
  ) => handleChange(channel, async (body: CommandBody) => {
    if (!service) return DISABLED;
    try {
      return parse(await run(service, body as A)) ?? OPERATION_REJECTED;
    } catch {
      return OPERATION_REJECTED;
    }
  }, undefined, payload => {
    if (!hasUserKeyboardIntentPayload(payload)) return refused(USER_KEYBOARD_REQUIRED);
    return accepts(payload) ? undefined : refused(INPUT_INVALID);
  });

  const { connect, setOwnerUserId, disconnect, pause, resume, createPairingCode, revokePairing, approveCurrentConversation, revokeApproval } =
    CHANNELS.telegramConnection;
  change(connect, isTelegramConnectInput, (service, { botToken }) => service.connect(botToken));
  change(setOwnerUserId, isTelegramSetOwnerUserIdInput, (service, { ownerUserId }) => service.setOwnerUserId(ownerUserId));
  change(disconnect, isTelegramIntentOnlyInput, service => service.disconnect());
  change(pause, isTelegramIntentOnlyInput, service => service.pause());
  change(resume, isTelegramIntentOnlyInput, service => service.resume());
  change(createPairingCode, isTelegramIntentOnlyInput, service => service.createPairingCode(), parseTelegramCreatePairingCodeResult);
  change(revokePairing, isTelegramRevokeInput, (service, { id }) => service.revokePairing(id));
  change(approveCurrentConversation, isTelegramApproveCurrentConversationInput, (service, { duration }) => service.approveCurrentConversation(duration));
  change(revokeApproval, isTelegramRevokeInput, (service, { id }) => service.revokeApproval(id));
}
