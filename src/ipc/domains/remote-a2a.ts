import { ipcMain } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import { isValidRemoteA2ATargetAgentId, isValidRemoteA2ATaskHandle } from "../../shared/a2a-remote-input.js";
import { hasUserKeyboardIntent, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";
import { createCoreChannels, createCoreCommands } from "../core-command.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import type { IpcDeps } from "../types.js";
import { snapshotA2ARemoteGates } from "../../main/a2a-remote-gates.js";
import { activeRemoteA2AReceiverPort } from "../../main/a2a-remote-receiver-server.js";

const DISABLED = { ok: false as const, error: "a2a-remote-disabled" as const };
// Distinguish enabled-but-unavailable from disabled; all remote requests remain refused until the runtime starts.
function unavailable(deps: IpcDeps): { ok: false; error: "a2a-remote-disabled" } | { ok: false; error: "a2a-remote-start-failed"; reason: string } {
  const reason = deps.remoteA2AStartFailureReason;
  return reason === undefined ? DISABLED : { ok: false, error: "a2a-remote-start-failed", reason };
}
const INPUT_INVALID = { ok: false, error: "a2a-remote-input-invalid" as const };
const OPERATION_REJECTED = { ok: false, error: "a2a-remote-operation-rejected" as const };

// Remote switches are boot-only; report pending restart when saved and running values differ.
function restartPendingField(deps: IpcDeps): { restartPending: boolean } | Record<string, never> {
  try {
    const saved = snapshotA2ARemoteGates(deps.settingsService);
    const booted = deps.remoteA2ABootGates;
    return {
      restartPending: saved.outboundRouting !== booted.outboundRouting
        || saved.receiverProfile !== booted.receiverProfile,
    };
  } catch {
    return {};
  }
}
const MAX_REMOTE_A2A_USER_INTENT_LENGTH = 8_192;

function isValidUserIntent(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_REMOTE_A2A_USER_INTENT_LENGTH
    && value.trim() === value;
}

type Controller = NonNullable<IpcDeps["remoteA2AActionController"]>;

const recordOf = (payload: unknown): Record<string, unknown> =>
  payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};

export function registerRemoteA2AHandlers(deps: IpcDeps): void {
  const commands = createCoreCommands();
  const { handleRead } = createCoreChannels(commands);
  const { targets, status, tasks, send, task, action } = CHANNELS.remoteA2a;
  /** Main refuses what it will not send. That nothing runs is the core's answer, and it comes first. */
  const off = commands.command(`${targets}:off`, () => deps.remoteA2AActionController ? null : unavailable(deps));
  const refused = async (refusal: object) => await off({}) ?? refusal;
  /** Runs in the core: no controller, or a failing one, answers with a fixed code. */
  const withController = async <R extends object>(run: (controller: Controller) => R | Promise<R>) => {
    const controller = deps.remoteA2AActionController;
    if (!controller) return unavailable(deps);
    try {
      return { ok: true, ...await run(controller) };
    } catch {
      return OPERATION_REJECTED;
    }
  };

  handleRead(targets, () => withController(controller => ({ targets: controller.listTargets() })));
  handleRead(tasks, () => withController(controller => ({ tasks: controller.tasks() })));
  // Tunnel the launch-specific receiver port; null means no receiver is running.
  handleRead(status, async () => ({
    ...await withController(controller => ({ status: controller.status() })),
    ...restartPendingField(deps), receiverPort: activeRemoteA2AReceiverPort(),
  }));

  const readTask = commands.command(task, ({ taskHandle }: { taskHandle: string }) =>
    withController(async controller => ({ status: await controller.get({ taskHandle }) })));
  ipcMain.handle(task, (event, payload: unknown) => {
    if (!admitHostRendererSender(event, task)) return UNAUTHORIZED_FRAME;
    const value = recordOf(payload);
    if (Object.keys(value).join(",") !== "taskHandle" || !isValidRemoteA2ATaskHandle(value.taskHandle)) return refused(INPUT_INVALID);
    return readTask({ taskHandle: value.taskHandle });
  });

  const sendTask = commands.gestureCommand(send, ({ targetAgentId, userIntent }: { targetAgentId: number; userIntent: string }) =>
    withController(async controller => ({ status: await controller.send({ targetAgentId, intent: userIntent }) })));
  ipcMain.handle(send, (event, payload: unknown) => {
    if (!admitHostRendererSender(event, send)) return UNAUTHORIZED_FRAME;
    const { intentToken, targetAgentId, userIntent } = recordOf(payload);
    if (!hasUserKeyboardIntent(intentToken)) return refused(USER_KEYBOARD_REQUIRED);
    if (!isValidRemoteA2ATargetAgentId(targetAgentId) || !isValidUserIntent(userIntent)) return refused(INPUT_INVALID);
    return sendTask(event.sender, intentToken, { targetAgentId: targetAgentId as number, userIntent });
  });

  type Action = { taskHandle: string; action: "resume"; userIntent: string } | { taskHandle: string; action: "cancel" | "replay" };
  const act = commands.gestureCommand(action, (request: Action) => withController(async controller => {
    const { taskHandle } = request;
    if (request.action === "resume") return { status: await controller.resume({ taskHandle, intent: request.userIntent }) };
    return { status: await (request.action === "cancel" ? controller.cancel({ taskHandle }) : controller.replay({ taskHandle })) };
  }));
  ipcMain.handle(action, (event, payload: unknown) => {
    if (!admitHostRendererSender(event, action)) return UNAUTHORIZED_FRAME;
    const { intentToken, taskHandle, action: kind, userIntent } = recordOf(payload);
    if (!hasUserKeyboardIntent(intentToken)) return refused(USER_KEYBOARD_REQUIRED);
    if (!isValidRemoteA2ATaskHandle(taskHandle)) return refused(INPUT_INVALID);
    if (kind === "resume" && isValidUserIntent(userIntent)) return act(event.sender, intentToken, { taskHandle, action: kind, userIntent });
    if ((kind === "cancel" || kind === "replay") && userIntent === undefined) return act(event.sender, intentToken, { taskHandle, action: kind });
    return refused(INPUT_INVALID);
  });
}
