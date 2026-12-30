import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { desktopCalls, wireObject } from "../boot/desktop-loopback.js";
import type { JsonObject } from "../core-protocol/json.js";
import type { CoreKeyboardProof } from "../core-protocol/messages.js";
import { captureAnsweringSurface, captureKeyboardSurface } from "../main/approval-surfaces.js";
import type { SurfaceRef } from "../permissions/approval-surface-registry.js";
import { hasUserKeyboardIntent, InputAttestationError } from "../shared/chat-origin.js";
import { receiveUserKeyboardIntent, sendWithKeyboardProof } from "../shared/keyboard-intent.js";
import { admitHostRendererSender, UNAUTHORIZED_FRAME } from "./gated.js";

const COMMAND_DEADLINE_MS = Number.MAX_SAFE_INTEGER;

export const GESTURE_REFUSED = {
  ok: false,
  error: "user-keyboard-required",
  message: "permission change requires active user gesture (keyboard intent)",
} as const;

/** What a gesture vouches for: this command with exactly these arguments. */
const gestureText = (commandId: string, args: JsonObject) => JSON.stringify([commandId, args]);

function spendGesture(proof: CoreKeyboardProof | undefined, text: string): SurfaceRef | undefined {
  try {
    return receiveUserKeyboardIntent(proof, text) && proof?.surface;
  } catch (error) {
    if (error instanceof InputAttestationError) return undefined;
    throw error;
  }
}

/** The core's half of a window's IPC handlers. Main checks the sender and the gesture and sends; `run` does the rest in the core. */
export function createCoreCommands(request = desktopCalls.request) {
  type Handler = (args: JsonObject, keyboard?: CoreKeyboardProof) => unknown;
  const commands = new Map<string, Handler>();
  function register(commandId: string, run: Handler) {
    if (commands.has(commandId)) throw new Error(`Duplicate core command: ${commandId}`);
    commands.set(commandId, run);
  }
  const invoke = request("main", "app/invoke", async ({ commandId, args, keyboard }) => {
    const run = commands.get(commandId);
    if (!run) throw new Error("Unknown core command");
    return wireObject({ reply: await run(args, keyboard) });
  });
  const send = async (commandId: string, args: JsonObject, keyboard?: CoreKeyboardProof) =>
    (await invoke({ deadlineMs: COMMAND_DEADLINE_MS, commandId, args, ...(keyboard && { keyboard }) }) as { reply?: unknown }).reply;

  return {
    command<A extends object, R>(commandId: string, run: (args: A) => R) {
      register(commandId, (args, keyboard) => keyboard ? GESTURE_REFUSED : run(args as A));
      return (args: A) => send(commandId, wireObject(args)) as Promise<Awaited<R>>;
    },
    /** A command only the user may give. The core spends main's record for it before `run`, which learns the window it came from. */
    gestureCommand<A extends object, R>(commandId: string, run: (args: A, surface: SurfaceRef) => R, surfaceOf = captureKeyboardSurface) {
      register(commandId, (args, keyboard) => {
        const surface = spendGesture(keyboard, gestureText(commandId, args));
        return surface ? run(args as A, surface) : GESTURE_REFUSED;
      });
      return async (sender: WebContents, gesture: unknown, args: A): Promise<Awaited<R> | typeof GESTURE_REFUSED> => {
        const surface = hasUserKeyboardIntent(gesture) ? surfaceOf(sender) : null;
        if (!surface) return GESTURE_REFUSED;
        const sent = wireObject(args);
        return sendWithKeyboardProof({ gesture, surface }, gestureText(commandId, sent), keyboard => send(commandId, sent, keyboard)) as Promise<Awaited<R>>;
      };
    },
  };
}

type Admit = (event: IpcMainInvokeEvent, channel: string) => boolean;
const admitAny: Admit = () => true;
export type CommandBody = Record<string, unknown>;
const bodyOf = (payload: unknown): CommandBody =>
  payload && typeof payload === "object" && !Array.isArray(payload) ? payload as CommandBody : {};

/**
 * Channels whose whole body belongs to the core. Main admits the sender, checks the gesture of a change, and forwards the payload.
 * Every registrar here checks the sender itself; `narrow` can refuse more, never less.
 */
export function createCoreChannels({ command, gestureCommand } = createCoreCommands()) {
  return {
    handleRead<R>(channel: string, run: (body: CommandBody) => R, narrow = admitAny) {
      const read = command(channel, run);
      ipcMain.handle(channel, (event, payload: unknown) => admitHostRendererSender(event, channel) && narrow(event, channel) ? read(bodyOf(payload)) : UNAUTHORIZED_FRAME);
    },
    /** `refuse` answers a payload that is not worth sending; it sees the payload as the page built it. */
    handleChange<R>(channel: string, run: (body: CommandBody, surface: SurfaceRef) => R, narrow = admitAny, refuse?: (payload: unknown) => object | Promise<object> | undefined) {
      const change = gestureCommand(channel, run);
      ipcMain.handle(channel, (event, payload: unknown) => {
        if (!admitHostRendererSender(event, channel) || !narrow(event, channel)) return UNAUTHORIZED_FRAME;
        const refusal = refuse?.(payload);
        if (refusal) return refusal;
        const { intent, ...body } = bodyOf(payload);
        return change(event.sender, intent, body);
      });
    },
    /** A change that is part of answering a card, so it is also taken from the paired computer that shows the card. `run` checks that the window owns it. */
    handleAnswer<R>(channel: string, run: (body: CommandBody, surface: SurfaceRef) => R, narrow = admitAny) {
      const change = gestureCommand(channel, run, captureAnsweringSurface);
      ipcMain.handle(channel, (event, payload: unknown) => {
        if (!admitHostRendererSender(event, channel) || !narrow(event, channel)) return UNAUTHORIZED_FRAME;
        const { intent, ...body } = bodyOf(payload);
        return change(event.sender, intent, body);
      });
    },
    /** A channel that takes positional values. Each crosses under its name; one the window left out does not cross. */
    handleCall<A extends object, R>(channel: string, names: readonly (keyof A & string)[], run: (args: A) => R) {
      const call = command(channel, run);
      ipcMain.handle(channel, (event, ...values: unknown[]) => admitHostRendererSender(event, channel)
        ? call(Object.fromEntries(names.map((name, index) => [name, values[index]])) as A)
        : UNAUTHORIZED_FRAME);
    },
    /** One command line, of which some forms only read. The core refuses a change that arrives without the user's gesture. */
    handleCommandLine<R>(channel: string, run: (rawArgs: string, mayChange: boolean) => R) {
      const lineOf = ({ rawArgs }: CommandBody) => typeof rawArgs === "string" ? rawArgs : "";
      const read = command(`${channel}:read`, (body: CommandBody) => run(lineOf(body), false));
      const change = gestureCommand(channel, (body: CommandBody) => run(lineOf(body), true));
      ipcMain.handle(channel, (event, payload: unknown) => {
        if (!admitHostRendererSender(event, channel)) return UNAUTHORIZED_FRAME;
        const { intent, ...body } = bodyOf(payload);
        return hasUserKeyboardIntent(intent) ? change(event.sender, intent, body) : read(body);
      });
    },
  };
}
