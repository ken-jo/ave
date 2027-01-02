import { captureKeyboardSurface, surfaceForContents } from "../../main/approval-surfaces.js";
import { parseTypedAddresses } from "../../shared/typed-own-address.js";
import { shellTaskOutputTarget } from "../../shared/shell-tasks.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
// Side chat owns independent loops and streams; never mutate the main conversation.
import { ipcMain } from "electron";
import { controlShellTask, listShellTasks } from "../../tools/shell-tools.js";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import type { MainWindow } from "../../main/main-window-host.js";
import { CHANNELS } from "../../contract/app-contract.js";
import { UNAUTHORIZED_FRAME, auditUnauthorized, admitHostRendererSender } from "../gated.js";
import { sendToWebContents } from "../safe-send.js";
import { getMainWindows, mainWindowForContents, setSideChatOwnerContents } from "../../main/app-state.js";
import { updateApprovalSurface } from "../../permissions/approval-surface-registry.js";
import { browserTabRegistry } from "../../main/browser/browser-tab-registry.js";
import { parseActiveSurface } from "./browser.js";
import { terminalTabOwnerWindow } from "../../main/terminal/pty-manager.js";
import { activeTerminalCommand, onTerminalCommandChanged } from "../../main/terminal/terminal-command-lifetime.js";
import { TerminalPaneInput } from "../handlers/terminal-pane-input.js";
import { parseTabId } from "../../shared/tab-id.js";
import { createLogger } from "../../lib/logger.js";
import {
  createPlatformConversationEventSink, createPlatformConversationTimeline, createPlatformTurnId,
  type PlatformConversationTimeline,
} from "../../engine/conversation-platform-protocol.js";
import { desktopCalls, wireObject } from "../../boot/desktop-loopback.js";
import { sendWithAttachments, takeAttachments } from "../turn-attachments.js";
import { loopbackRequest } from "../../core-protocol/loopback-method.js";
import { desktopTurnQueue, desktopTurnStream } from "../../boot/desktop-turn-stream.js";
import type { GenericMessage } from "../../engine/llm/types.js";
import type { ConversationLoop, TurnResult } from "../../engine/conversation-loop.js";
import { serializeHistoryMessage } from "../../shared/chat-history.js";
import {
  deferTurnCompletion,
  runStreamedTurn,
  type ConversationStreamEventSink,
} from "../handlers/chat-stream.js";
import { isValidSessionId } from "../../shared/session-id.js";
import type { JsonObject } from "../../core-protocol/json.js";
import type { CoreTurnLoop, CoreTurnRequest } from "../../core-protocol/messages.js";
import type { SideChatOperationFailure } from "../../shared/side-chat-operation.js";
import {
  keyboardTextOf, keyboardTextOfCommand, receiveUserKeyboardIntent, sendWithKeyboardProof, type VerifiedUserKeyboardIntent,
} from "../../shared/keyboard-intent.js";
import { captureKeyboardGesture, hasUserKeyboardIntent, INPUT_ATTESTATION_REFUSED, InputAttestationError, isChatSendRequestId, refuseFailedAttestation, USER_GESTURE, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";

import { redactOutgoingDisplayText, sanitizeOutgoingInput, validateUserContentParts } from "../handlers/chat.js";
import type { IpcDeps } from "../types.js";
import type { SubAgentTranscriptResult } from "../../shared/subagent-transcript.js";
import type { PaneChatSurface } from "../../shared/browser-surface.js";
import { queueRowOnly } from "../../shared/conversation-input-command.js";
import { formatQueueInject } from "../../shared/conversation-input-grouping.js";
import { type ConversationInputAdmission, ConversationInputBinding, createConversationInputSteerer, observeQueueReadiness } from "../handlers/conversation-input.js";
import { SessionMetadataUnreadableError, knownMetadata, openForPerson, unreadableCode } from "../../memory/session-metadata-read.js";
import { SESSION_DAMAGED } from "../../shared/session-unreadable.js";

const MAX_PANE_TAB_ID_LENGTH = 256;
const DEADLINE_MS = Number.MAX_SAFE_INTEGER;
const log = createLogger("sidechat");

export function registerSideChatHandlers(deps: IpcDeps): void {
  const { sideChatConversationLoop, paneChatLoops, settingsService } = deps;
  let railShellOwnerId: number | undefined;
  const shellTaskSession = (sender: WebContents, expectedSessionId: unknown): string | null => {
    if (typeof expectedSessionId !== "string" || !isValidSessionId(expectedSessionId)) return null;
    if (sideChatConversationLoop?.getSessionId() === expectedSessionId) {
      return railShellOwnerId === sender.id && !sideChatConversationLoop.isSessionTransitioning() ? expectedSessionId : null;
    }
    const held = paneChatLoops?.holding(expectedSessionId);
    const owner = mainWindowForContents(sender);
    return held && owner?.id === held.windowId && held.loop.getSessionId() === expectedSessionId && !held.loop.isSessionTransitioning()
      ? expectedSessionId : null;
  };
  const childTranscript = (p: JsonObject): SubAgentTranscriptResult => {
    // Resolve the origin's current session holder on every read.
    const railLoop = deps.sideChatConversationLoop;
    if (!railLoop) return { ok: false, error: "side-chat-unavailable" };
    const originSessionId = p.originSessionId;
    if (typeof originSessionId !== "string" || !isValidSessionId(originSessionId)) {
      return { ok: false, error: "invalid-origin-session-id" };
    }
    const holder = originSessionId === railLoop.getSessionId()
      ? railLoop
      : deps.paneChatLoops?.holding(originSessionId)?.loop;
    if (!holder || holder.isSessionTransitioning() || holder.getSessionId() !== originSessionId) {
      return { ok: false, error: "origin-session-not-active" };
    }
    const childSessionId = p.childSessionId;
    if (typeof childSessionId !== "string" || !isValidSessionId(childSessionId)) {
      return { ok: false, error: "invalid-child-session-id" };
    }
    const runner = deps.getSubAgentRunner?.();
    if (!runner) return { ok: false, error: "sub-agent-runner-unavailable" };
    // Only the host-written child metadata establishes ownership here; a
    // parent tool result cannot substitute for the child's persisted origin.
    if (runner.isPersistedSpawnOfOrigin(originSessionId, childSessionId) !== true) {
      return { ok: false, error: "sub-agent-reference-not-found" };
    }
    return runner.getPersistedTranscript({ originSessionId, childSessionId });
  };
  // The core's part of these reads. The window's part has settled who may ask for the session.
  const invokeRead = loopbackRequest("main", "app/invoke", ({ commandId, args }) => {
    const { sessionId, output, action, shellId } = args as { sessionId: string; output: string | null; action: "background" | "stop"; shellId?: string };
    const run = () => {
      switch (commandId) {
        case "sidechat.listShellTasks": return listShellTasks(sessionId, output);
        case "sidechat.getSubAgentTranscript": return childTranscript(args);
        case "sidechat.controlShellTask": {
          const result = controlShellTask(sessionId, action, shellId);
          logPermissionEvent("shell_task_control", { sessionId: permissionLogId(sessionId, "session"), action: permissionLogId(action), ok: result.ok });
          return result;
        }
        default: throw new Error("Unknown side chat read");
      }
    };
    return wireObject({ reply: run() });
  });
  const readSide = async <R>(commandId: string, args: JsonObject) =>
    ((await invokeRead({ deadlineMs: DEADLINE_MS, commandId, args })) as { reply: R }).reply;
  ipcMain.handle(CHANNELS.sidechat.listShellTasks, (e, expectedSessionId: unknown, outputFor: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.sidechat.listShellTasks)) return [];
    const sessionId = shellTaskSession(e.sender, expectedSessionId);
    return sessionId === null ? [] : readSide("sidechat.listShellTasks", { sessionId, output: shellTaskOutputTarget(outputFor) });
  });
  ipcMain.handle(CHANNELS.sidechat.controlShellTask, (e, expectedSessionId: unknown, action: unknown, shellId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.sidechat.controlShellTask)) return UNAUTHORIZED_FRAME;
    if ((action !== "background" && action !== "stop") ||
        (shellId !== undefined && (typeof shellId !== "string" || shellId.length === 0 || shellId.length > 128))) return { ok: false, error: "invalid-shell-action" };
    const sessionId = shellTaskSession(e.sender, expectedSessionId);
    if (sessionId === null) return { ok: false, error: "session-changed" };
    return readSide("sidechat.controlShellTask", wireObject({ sessionId, action, shellId }));
  });

  ipcMain.handle(CHANNELS.sidechat.getSubAgentTranscript, async (e, payload: unknown): Promise<SubAgentTranscriptResult> => {
    if (!admitHostRendererSender(e, CHANNELS.sidechat.getSubAgentTranscript)) return { ok: false, error: "unauthorized-frame" };
    const p = (payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload
      : {}) as Record<string, unknown>;
    return readSide("sidechat.getSubAgentTranscript", wireObject({ originSessionId: p.originSessionId, childSessionId: p.childSessionId }));
  });

  // Absent side-chat wiring returns stable disabled errors instead of throwing.
  if (!sideChatConversationLoop || !paneChatLoops) {
    const unavailable = () => ({ ok: false as const, error: "side-chat-unavailable" });
    ipcMain.handle(CHANNELS.sidechat.send, (e) => {
      if (!admitHostRendererSender(e, CHANNELS.sidechat.send)) return UNAUTHORIZED_FRAME;
      return unavailable();
    });
    ipcMain.handle(CHANNELS.sidechat.queueInput, (e) => {
      if (!admitHostRendererSender(e, CHANNELS.sidechat.queueInput)) return UNAUTHORIZED_FRAME;
      return unavailable();
    });
    ipcMain.handle(CHANNELS.sidechat.new, (e) => {
      if (!admitHostRendererSender(e, CHANNELS.sidechat.new)) return UNAUTHORIZED_FRAME;
      return unavailable();
    });
    ipcMain.handle(CHANNELS.sidechat.load, (e) => {
      if (!admitHostRendererSender(e, CHANNELS.sidechat.load)) return UNAUTHORIZED_FRAME;
      return { ok: false as const, error: "side-chat-unavailable", messages: [] };
    });
    ipcMain.handle(CHANNELS.sidechat.abort, (e) => {
      if (!admitHostRendererSender(e, CHANNELS.sidechat.abort)) return UNAUTHORIZED_FRAME;
      return unavailable();
    });
    ipcMain.handle(CHANNELS.sidechat.paneHistory, (e) => {
      if (!admitHostRendererSender(e, CHANNELS.sidechat.paneHistory)) return UNAUTHORIZED_FRAME;
      return unavailable();
    });
    ipcMain.handle(CHANNELS.sidechat.endPaneChat, (e) => {
      if (!admitHostRendererSender(e, CHANNELS.sidechat.endPaneChat)) return UNAUTHORIZED_FRAME;
      return unavailable();
    });
    return;
  }

  const railLoop = sideChatConversationLoop;
  const panes = paneChatLoops;
  const store = deps.sideChatMemoryManager;
  const paneOwnershipRefusal = (sessionId: string, windowId: number): SideChatOperationFailure | undefined => {
    const holder = panes.holding(sessionId);
    if (!holder) return undefined;
    const paneTabId = holder.windowId === windowId && parseTabId(holder.tabId) !== null ? holder.tabId : undefined;
    return { ok: false, error: "session-open-in-pane", ...(paneTabId === undefined ? {} : { paneTabId }) };
  };
  // An unarchived pane conversation stays its tab's even with no pane holding it (the tab was lost or is not restored yet);
  // the rail would otherwise take it in beside whatever conversation is open. A closed tab's archived chat may open there.
  // The refusal offers the tab as a navigation target only when it is open in the asking window, as for a held pane.
  const recordedPaneRefusal = (sessionId: string, windowId: number): SideChatOperationFailure | undefined => {
    const read = store?.sessions.readSessionMetadataStrict(sessionId);
    if (!read) return undefined;
    // A failed read is not "no pane": the rail must not take the conversation.
    const unreadable = unreadableCode(read);
    if (unreadable) return { ok: false, error: unreadable };
    const { paneTabId, archivedAt } = knownMetadata(read) ?? {};
    if (paneTabId === undefined || archivedAt !== undefined) return undefined;
    const inWindow = parseTabId(paneTabId) !== null && browserTabRegistry.windowsHoldingTab(paneTabId).includes(windowId);
    return { ok: false, error: "session-open-in-pane", ...(inWindow ? { paneTabId } : {}) };
  };
  const approvalOwnerWindow = (event: IpcMainInvokeEvent) => {
    const owner = mainWindowForContents(event.sender);
    return owner && !owner.isDestroyed() && !event.sender.isDestroyed()
      && owner.webContents === event.sender && event.senderFrame === event.sender.mainFrame
      ? owner : null;
  };
  const registerApprovalOwner = (loop: ConversationLoop, contents: WebContents): void => {
    updateApprovalSurface({ kind: "attach", sessionId: loop.getSessionId(), surface: surfaceForContents(contents) });
  };

  // Keep turn bookkeeping per loop so pane and rail turns cannot block or cancel one another.
  interface SideTurnOwner {
    promise: Promise<TurnResult>;
    requestId: string | null;
    windowId: number;
    sessionEpoch: number;
    sink: ConversationStreamEventSink;
  }
  interface LoopTurns {
    readonly address: CoreTurnLoop;
    active: SideTurnOwner | null;
    settling: Set<SideTurnOwner>;
    // Reserve from send admission through session loading until turn tracking is published.
    reserved: boolean;
    restored: boolean;
    // If the agent closes its own pane, defer ending the chat until its turn finishes.
    endAfterTurn: { windowId: number; tabId: string } | null;
    queueTarget?: { window: MainWindow; surface?: PaneChatSurface };
    /** The window that sent the current turn. */
    streamTarget?: WebContents;
    timeline: PlatformConversationTimeline;
  }
  const turnsByLoop = new WeakMap<ConversationLoop, LoopTurns>();
  const inputQueueByLoop = new WeakMap<ConversationLoop, ConversationInputBinding>();
  // Requests name their window by id. A window that closed on the way has nobody left to answer.
  const windowAt = (windowId: number): MainWindow => {
    const window = getMainWindows().find(({ id }) => id === windowId);
    if (!window || window.isDestroyed()) throw new Error("window-closed");
    return window;
  };
  const commandInput = desktopCalls.request("main", "turn/input", ({ side, command, keyboard }) => {
    if (side?.threadId === undefined) throw new Error("Missing side chat session");
    const intent = receiveUserKeyboardIntent(keyboard, keyboardTextOfCommand(command));
    return { reply: wireObject(commandSideQueue(windowAt(side.windowId), side.threadId, command, intent)) };
  });
  ipcMain.handle(CHANNELS.sidechat.queueInput, async (event, command: unknown, expectedSessionId: unknown, keyboard?: unknown) => {
    if (!admitHostRendererSender(event, CHANNELS.sidechat.queueInput)) return UNAUTHORIZED_FRAME;
    const keyboardSurface = keyboard === true ? captureKeyboardSurface(event.sender) : undefined;
    if (keyboardSurface === null && !queueRowOnly(command)) return INPUT_ATTESTATION_REFUSED;
    const window = approvalOwnerWindow(event);
    if (!window) return UNAUTHORIZED_FRAME;
    if (typeof expectedSessionId !== "string" || !isValidSessionId(expectedSessionId)) {
      return { ok: false, error: "invalid-session-id" };
    }
    const keyboardUse = keyboardSurface ? { gesture: USER_GESTURE, surface: keyboardSurface } : undefined;
    return (await sendWithKeyboardProof(keyboardUse, keyboardTextOfCommand(command), proof => commandInput({
      deadlineMs: DEADLINE_MS, loop: "side", side: { windowId: window.id, threadId: expectedSessionId }, command: wireObject(command as object),
      ...(proof && { keyboard: proof }),
    }))).reply;
  });
  const commandSideQueue = (window: MainWindow, expectedSessionId: string, command: unknown, keyboardIntent: VerifiedUserKeyboardIntent | undefined) => {
    const pane = panes.holding(expectedSessionId);
    const loop = pane && pane.windowId === window.id ? pane.loop
      : turnsOf(railLoop).queueTarget?.window.webContents === window.webContents ? railLoop : null;
    if (!loop || loop.getSessionId() !== expectedSessionId) return { ok: false, error: "session-changed" };
    const target = turnsOf(loop).queueTarget;
    if (!target || target.window.webContents !== window.webContents || target.window.id !== window.id) return { ok: false, error: "session-changed" };
    let inputQueue = inputQueueByLoop.get(loop);
    if (!inputQueue) {
      inputQueue = bindQueue(loop, target);
      inputQueueByLoop.set(loop, inputQueue);
    }
    // A proof on a plain row only says who typed it: a correction of a running command names that command.
    return inputQueue.command(command, false, queueRowOnly(command) ? undefined : keyboardIntent, keyboardIntent !== undefined);
  };
  const turnsOf = (loop: ConversationLoop): LoopTurns => {
    let turns = turnsByLoop.get(loop);
    if (!turns) {
      const pane = loop === railLoop ? undefined : panes.holding(loop.getSessionId());
      const created: LoopTurns = {
        address: pane ? `pane:${pane.windowId}:${pane.tabId}` : "side",
        active: null, settling: new Set(), reserved: false, restored: false, endAfterTurn: null, timeline: createPlatformConversationTimeline(),
      };
      turns = created;
      turnsByLoop.set(loop, turns);
      desktopTurnStream(created.address, created.timeline, {
        includeAnswerSucceeded: true,
        includeSessionId: true,
        streamChannel: CHANNELS.sidechat.stream,
        fallbackChannel: CHANNELS.sidechat.fallback,
      }, (channel, payload) => { sendToWebContents(created.streamTarget, channel, payload, log); });
    }
    return turns;
  };
  const retireInput = (loop: ConversationLoop): void => {
    inputQueueByLoop.get(loop)?.retire();
    inputQueueByLoop.delete(loop);
  };

  const rememberQueueTarget = (loop: ConversationLoop, window: MainWindow, surface?: PaneChatSurface): void => {
    const turns = turnsOf(loop);
    const previous = turns.queueTarget;
    if (previous?.window.webContents === window.webContents && previous.surface?.tabId === surface?.tabId) {
      previous.surface = surface;
      return;
    }
    retireInput(loop);
    turns.queueTarget = { window, surface };
  };

  const watchQueueTarget = (loop: ConversationLoop, target: NonNullable<LoopTurns["queueTarget"]>) => {
    const turns = turnsOf(loop);
    const { window } = target;
    const contents = window.webContents;
    const release = (): void => {
      contents.removeListener("did-navigate", release);
      contents.removeListener("destroyed", release);
      contents.removeListener("render-process-gone", release);
      if (turns.queueTarget !== target) return;
      retireInput(loop);
      turns.queueTarget = undefined;
    };
    contents.on("did-navigate", release);
    contents.on("destroyed", release);
    contents.on("render-process-gone", release);
    return () => {
      contents.removeListener("did-navigate", release);
      contents.removeListener("destroyed", release);
      contents.removeListener("render-process-gone", release);
    };
  };

  const bindQueue = (loop: ConversationLoop, target: NonNullable<LoopTurns["queueTarget"]>): ConversationInputBinding => {
    const { window } = target;
    const contents = window.webContents;
    const turns = turnsOf(loop);
    const readiness = observeQueueReadiness(loop, deps, () => binding.reconcile());
    const activeTurn = () => !turns.reserved && turns.endAfterTurn === null ? turns.active?.promise ?? null : null;
    const terminal: TerminalPaneInput | undefined = target.surface?.kind === "terminal" ? new TerminalPaneInput(
      () => {
        if (!activeTurn() || target.surface?.kind !== "terminal" || turns.queueTarget !== target) return;
        const live = activeTerminalCommand(window.id, loop.getSessionId());
        if (live?.tabId === target.surface.tabId) return live;
      },
      activeTurn,
      () => settingsService.get("appearance").terminal.commandInput,
      () => binding.reconcile(),
    ) : undefined;
    const binding = new ConversationInputBinding(() => loop.getSessionEpoch(), {
      terminal,
      allowDraftAfterStop: true,
      getSessionId: () => loop.getSessionId(),
      isCurrent: () => !window.isDestroyed() && !contents.isDestroyed() && mainWindowForContents(contents)?.id === window.id
        && turns.queueTarget === target && (!target.surface || panes.get(window.id, target.surface.tabId) === loop),
      isHeld: () => deps.approvalGate?.hasConversationInputHold(surfaceForContents(contents), sessionId => sessionId === loop.getSessionId()) ?? false,
      isReady: readiness.isReady,
      isBusy: () => turns.active !== null || turns.reserved || turns.settling.size > 0 || loop.isSessionTransitioning(),
      isTurnRunning: () => turns.active !== null
        || [...turns.settling].some(turn => turn.sessionEpoch === loop.getSessionEpoch()),
      stop: () => {
        const ending = turns.endAfterTurn !== null || (target.surface !== undefined
          && browserTabRegistry.isClosedByAgent(window.id, target.surface.tabId));
        if (!ending) void abortTurnOf(loop);
      },
      send: (claim, admission, finish, keyboardIntent) => {
        if (turns.active || turns.reserved || loop.isSessionTransitioning()) return false;
        void sendSideTurn(window, {
          input: formatQueueInject(claim.rows),
          inputOrigin: keyboardIntent ? "user-keyboard" : "queue-auto",
          ...(keyboardIntent ? { userActivation: true } : {}),
          sendRequestId: claim.requestId,
          sessionId: loop.getSessionId(),
          ...(target.surface ? { surface: target.surface } : {}),
        }, admission, keyboardIntent).then(finish, finish);
        return true;
      },
      steer: createConversationInputSteerer(loop, activeTurn,
        (input, target) => target === "display" ? redactOutgoingDisplayText(settingsService, input)
          : turns.active ? sanitizeOutgoingInput(settingsService, turns.active.sink, input) : undefined,
        () => binding.reconcile(), terminal),
      publish: desktopTurnQueue(turns.address, state => { sendToWebContents(contents, CHANNELS.sidechat.queueUpdated, state, log); }),
    });
    binding.observe(readiness.dispose, watchQueueTarget(loop, target));
    if (terminal) {
      loop.terminalInputBarrier = terminal.wait;
      binding.observe(onTerminalCommandChanged(binding.publish), () => {
        if (loop.terminalInputBarrier === terminal.wait) loop.terminalInputBarrier = undefined;
      });
    }
    const offHold = deps.approvalGate?.onConversationInputHoldChanged?.(binding.reconcile);
    const offTransition = loop.onSessionTransitionSettled?.(binding.reconcile);
    if (offHold) binding.observe(offHold);
    if (offTransition) binding.observe(offTransition);
    const offActivation = loop.onTurnActivated?.(binding.reconcile);
    if (offActivation) binding.observe(offActivation);
    readiness.probe();
    return binding;
  };

  const originWritesBySession = new Map<string, Promise<void>>();
  let nextSideStreamId = 0;

  // Abort and await prior work before session mutation so remaining frames cannot enter the new transcript.
  const abortTurnOf = async (loop: ConversationLoop): Promise<void> => {
    // Always signal abort; await only a tracked turn to guarantee settlement.
    loop.abortCurrentTurn();
    const active = turnsOf(loop).active;
    if (!active) return;
    try {
      await active.promise;
    } catch {
    }
  };

  const storedPaneSession = (windowId: number, tabId: string): string | undefined => {
    const sessionId = browserTabRegistry.paneConversation(windowId, tabId);
    if (sessionId !== undefined || browserTabRegistry.isConversationSurfaceKnown(windowId, tabId)) return sessionId;
    return store?.sessions.findPaneSession(tabId);
  };

  const watchedWindows = new Set<number>();
  const watchPaneWindow = (sender: WebContents, windowId: number): void => {
    if (watchedWindows.has(sender.id)) return;
    watchedWindows.add(sender.id);
    const releaseAll = (): void => {
      watchedWindows.delete(sender.id);
      sender.removeListener("did-navigate", releaseAll);
      sender.removeListener("destroyed", releaseAll);
      for (const { tabId, loop } of panes.inWindow(windowId)) {
        retireInput(loop);
        updateApprovalSurface({ kind: "release", sessionId: loop.getSessionId() });
        panes.release(windowId, tabId);
      }
      browserTabRegistry.releaseWindow(windowId);
    };
    sender.on("did-navigate", releaseAll);
    sender.on("destroyed", releaseAll);
  };

  const closePaneChat = async (windowId: number, tabId: string): Promise<string | undefined> => {
    const loop = panes.get(windowId, tabId);
    const sessionId = loop && turnsOf(loop).restored ? loop.getSessionId() : storedPaneSession(windowId, tabId);
    if (loop) {
      retireInput(loop);
      updateApprovalSurface({ kind: "release", sessionId: loop.getSessionId() });
      panes.release(windowId, tabId);
      await abortTurnOf(loop);
    }
    browserTabRegistry.releasePaneConversation(windowId, tabId, true);
    if (sessionId !== undefined && store?.sessions.hasSessionTranscript(sessionId)) {
      try {
        await store.sessions.updateSessionRowFields(sessionId, { archivedAt: new Date().toISOString() });
      } catch (err) {
        log.warn("pane chat not archived: %s", err);
      }
    }
    return sessionId;
  };

  const sendSideTurn = async (
    senderWindow: MainWindow,
    payload: unknown,
    queueAdmission?: ConversationInputAdmission,
    keyboardIntent?: VerifiedUserKeyboardIntent,
  ) => {
    const sender = senderWindow.webContents;
    const p = (payload ?? {}) as { input?: unknown; attachments?: unknown; originSessionId?: unknown; sendRequestId?: unknown; surface?: unknown; sessionId?: unknown; inputOrigin?: unknown; userActivation?: unknown; typedAddresses?: unknown };
    if (typeof p.input !== "string") {
      return { ok: false as const, error: "invalid-input" };
    }
    // The turn's origin is never assumed: a send without one is a queue drain, and a keyboard send needs preload's consumed gesture.
    if (p.inputOrigin !== undefined && p.inputOrigin !== "queue-auto" && p.inputOrigin !== "user-keyboard") {
      return { ok: false as const, error: "invalid-input" };
    }
    const inputOrigin = p.inputOrigin === "user-keyboard" ? "user-keyboard" as const : "queue-auto" as const;
    if (inputOrigin === "user-keyboard" && !captureKeyboardGesture(p)) return USER_KEYBOARD_REQUIRED;
    if (p.sessionId !== undefined && !isValidSessionId(p.sessionId)) {
      return { ok: false as const, error: "invalid-session-id" };
    }
    const surface = p.surface === undefined ? null : parseActiveSurface(p.surface);
    if (surface === undefined) return { ok: false as const, error: "invalid-surface" };
    if (surface !== null && !senderWindow) return { ok: false as const, error: "invalid-surface" };
    const browserSlotEmpty = (p.surface as { browserSlotEmpty?: unknown } | undefined)?.browserSlotEmpty;
    if (browserSlotEmpty !== undefined && (surface?.kind !== "browser" || typeof browserSlotEmpty !== "boolean")) {
      return { ok: false as const, error: "invalid-surface" };
    }
    if (p.sendRequestId !== undefined && !isChatSendRequestId(p.sendRequestId)) {
      return { ok: false as const, error: "invalid-input" };
    }
    const attachments = validateUserContentParts(p.attachments);
    // Attachment-only input is a valid turn, matching the shared composer.
    if (p.input.trim().length === 0 && (attachments?.length ?? 0) === 0) {
      return { ok: false as const, error: "empty-text" };
    }
    const pane = surface === null ? null : { windowId: senderWindow!.id, tabId: surface.tabId };
    if (pane === null && typeof p.sessionId === "string") {
      const refusal = paneOwnershipRefusal(p.sessionId, senderWindow.id) ?? recordedPaneRefusal(p.sessionId, senderWindow.id);
      if (refusal) return refusal;
    }
    const loop = pane === null ? railLoop : panes.resolve(pane.windowId, pane.tabId);
    const turns = turnsOf(loop);
    // Refuse concurrent turns on the same loop; interleaving would corrupt one history.
    if (turns.active || turns.reserved || loop.isSessionTransitioning()) {
      return { ok: false as const, error: "streaming-active" };
    }
    // Reserve before awaiting session resolution so another send cannot race the load.
    const target = pane !== null
      ? (turns.restored ? undefined : { load: storedPaneSession(pane.windowId, pane.tabId) })
      : (p.sessionId !== undefined && p.sessionId !== loop.getSessionId() ? { load: p.sessionId as string } : undefined);
    if (target !== undefined) {
      turns.reserved = true;
      try {
        await loop.runSessionTransition("sidechat-turn-session", async (lease) => {
          if (target.load !== undefined && await loop.loadSession(target.load, lease)) return;
          if (target.load !== undefined || pane === null) await loop.newConversation("main", undefined, lease);
        });
      } catch (err) {
        return { ok: false as const, error: err instanceof SessionMetadataUnreadableError ? err.code : (err as Error).message };
      } finally {
        turns.reserved = false;
        const inputQueue = inputQueueByLoop.get(loop);
        if (inputQueue) queueMicrotask(inputQueue.reconcile);
      }
      // Pane closure during session loading must prevent both binding and execution.
      if (pane !== null && panes.get(pane.windowId, pane.tabId) !== loop) {
        return { ok: false as const, error: "pane-chat-ended" };
      }
      if (pane !== null) turns.restored = true;
    }
    if (queueAdmission && !queueAdmission.canEnter()) return { ok: false as const, error: "queue-blocked" };
    const streamId = ++nextSideStreamId;
    // Bind the first turn's renderer ownership before tools can publish events.
    const turnSideChatSessionId = loop.getSessionId();
    const sessionEpoch = loop.getSessionEpoch();
    // Bind pane identity before tools run; rail turns leave pane bindings unchanged.
    if (surface !== null) {
      const binding = browserTabRegistry.bindConversationSurface(turnSideChatSessionId, {
        windowId: senderWindow!.id,
        surface: { ...surface, ...(typeof browserSlotEmpty === "boolean" ? { browserSlotEmpty } : {}) },
      });
      if (!binding.ok) {
        panes.release(senderWindow!.id, surface.tabId);
        return binding;
      }
      watchPaneWindow(sender, senderWindow!.id);
    }
    registerApprovalOwner(loop, senderWindow.webContents);
    if (pane === null) { setSideChatOwnerContents(sender); railShellOwnerId = sender.id; }
    rememberQueueTarget(loop, senderWindow, surface === null ? undefined
      : { ...surface, ...(typeof browserSlotEmpty === "boolean" ? { browserSlotEmpty } : {}) });
    turns.streamTarget = sender;
    const sink: ConversationStreamEventSink = createPlatformConversationEventSink(turns.timeline, {
      conversationId: turnSideChatSessionId,
      turnId: createPlatformTurnId(streamId),
      ...(typeof p.sendRequestId === "string" ? { sendRequestId: p.sendRequestId } : {}),
    });
    const displayText = queueAdmission?.displayText;
    const input = p.input;
    const completion = deferTurnCompletion(sink);
    // Turn activation can synchronously reconcile the queue before runStreamedTurn returns.
    turns.reserved = true;
    const turnPromise = (async () => {
      try {
        const result = await runStreamedTurn(
        loop,
        input,
        queueAdmission ? event => {
          if (event.kind === "turn.started") queueAdmission.enter();
          completion.sink(event);
        } : completion.sink,
        {
          settingsService,
          ...(queueAdmission ? { hostSubmitted: true as const, queueDelivery: queueAdmission.delivery, typedText: queueAdmission.typedText.map(text => redactOutgoingDisplayText(settingsService, text)) } : {}),
          inputOrigin,
          typedAddresses: queueAdmission?.typedAddresses ?? parseTypedAddresses(p.typedAddresses),
          ...(displayText === undefined ? {} : { displayText }),
          ...(inputOrigin === "user-keyboard" ? { keyboard: { intent: keyboardIntent, sessionId: turnSideChatSessionId } } : {}),
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
        },
      );
        inputQueueByLoop.get(loop)?.observeOutcome(result);
        return result;
      } catch (error) {
        if (queueAdmission) completion.failHostSubmittedTurn();
        inputQueueByLoop.get(loop)?.observeOutcome(error);
        throw error;
      }
    })().finally(async () => {
      turns.settling.add(turnOwner);
      if (turns.active === turnOwner) turns.active = null;
      try {
        // Persist row facts after the turn creates a session file; no await may split admission from active-turn tracking.
        const previousWrite = originWritesBySession.get(turnSideChatSessionId) ?? Promise.resolve();
        const rowWrite = previousWrite.then(() => recordSideChatRow(
          store,
          turnSideChatSessionId,
          p.originSessionId,
          pane?.tabId,
        ));
        originWritesBySession.set(turnSideChatSessionId, rowWrite);
        try {
          await rowWrite;
        } finally {
          if (originWritesBySession.get(turnSideChatSessionId) === rowWrite) originWritesBySession.delete(turnSideChatSessionId);
        }
        const ending = turns.endAfterTurn;
        if (ending !== null) {
          turns.endAfterTurn = null;
          await closePaneChat(ending.windowId, ending.tabId);
        }
      } finally {
        try {
          completion.publish();
        } finally {
          turns.settling.delete(turnOwner);
          const inputQueue = inputQueueByLoop.get(loop);
          // A Stop received during metadata persistence can latch after the runner reports its outcome.
          if (turns.active === null && turns.settling.size === 0) inputQueue?.settleDeferredStop();
          inputQueue?.reconcile();
        }
      }
    });
    const turnOwner: SideTurnOwner = {
      promise: turnPromise,
      requestId: typeof p.sendRequestId === "string" ? p.sendRequestId : null,
      windowId: senderWindow.id,
      sessionEpoch,
      sink,
    };
    turns.active = turnOwner;
    turns.reserved = false;
    // A new terminal pane can subscribe before it has a session to query. Bind its queue on
    // the first send so the authenticated block can publish even without a snapshot request.
    if (turns.queueTarget?.surface?.kind === "terminal" && !inputQueueByLoop.has(loop)) {
      inputQueueByLoop.set(loop, bindQueue(loop, turns.queueTarget));
    }
    inputQueueByLoop.get(loop)?.reconcile();
    // Cancel on owning-document replacement or death; a reloaded view loses the request id needed to abort.
    const owner = sender;
    const cancelOrphanedTurn = (): void => {
      if (turns.active === turnOwner) void abortTurnOf(loop);
    };
    const onOwnerLoadFailure = (_event: unknown, errorCode: number, _description: string, _url: string, isMainFrame: boolean): void => {
      if (isMainFrame && errorCode !== -3 /* ERR_ABORTED */) cancelOrphanedTurn();
    };
    owner.on("did-navigate", cancelOrphanedTurn);
    owner.on("did-fail-provisional-load", onOwnerLoadFailure);
    owner.on("render-process-gone", cancelOrphanedTurn);
    owner.on("destroyed", cancelOrphanedTurn);
    try {
      const result = await turnPromise;
      return { ok: true as const, result };
    } catch (err) {
      if (err instanceof InputAttestationError) return INPUT_ATTESTATION_REFUSED;
      return { ok: false as const, error: (err as Error).message };
    } finally {
      owner.removeListener("did-navigate", cancelOrphanedTurn);
      owner.removeListener("did-fail-provisional-load", onOwnerLoadFailure);
      owner.removeListener("render-process-gone", cancelOrphanedTurn);
      owner.removeListener("destroyed", cancelOrphanedTurn);
    }
  };

  ipcMain.handle(CHANNELS.sidechat.send, async (e, payload: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.sidechat.send)) return UNAUTHORIZED_FRAME;
    const window = approvalOwnerWindow(e);
    if (!window) { auditUnauthorized(CHANNELS.sidechat.send); return UNAUTHORIZED_FRAME; }
    const keyboard = hasUserKeyboardIntent(payload) ? captureKeyboardSurface(e.sender) : undefined;
    if (keyboard === null) return INPUT_ATTESTATION_REFUSED;
    return sendWithAttachments(e.sender.id, "side", (payload ?? {}) as object, async (sent, attachments) => {
      const request: CoreTurnRequest = { kind: "side", windowId: window.id, payload: sent };
      return (await sendWithKeyboardProof(keyboard && { gesture: payload, surface: keyboard }, keyboardTextOf(request), proof => startTurn({
        deadlineMs: DEADLINE_MS, loop: "side", request, ...(proof && { keyboard: proof }), ...(attachments && { attachments }),
      }))).outcome;
    });
  });
  const startTurn = loopbackRequest("main", "turn/start", async ({ loop, request, keyboard, attachments }) => {
    if (request.kind !== "side") throw new Error("Not a side chat turn");
    const start = async () => {
      const intent = receiveUserKeyboardIntent(keyboard, keyboardTextOf(request));
      return sendSideTurn(windowAt(request.windowId), takeAttachments(loop, request.payload, attachments), undefined, intent);
    };
    return { outcome: wireObject(await start().catch(refuseFailedAttestation)) };
  });

  const paneTabId = (payload: unknown): string | undefined => {
    const tabId = payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).tabId
      : undefined;
    return typeof tabId === "string" && tabId.length <= MAX_PANE_TAB_ID_LENGTH && parseTabId(tabId) !== null ? tabId : undefined;
  };

  // Reject tabs held by another window; an unheld restored pane may still be read by its owner.
  const heldByAnotherWindow = (windowId: number, tabId: string): boolean => {
    const terminalOwner = terminalTabOwnerWindow(tabId);
    if (terminalOwner !== undefined && terminalOwner !== windowId) return true;
    return browserTabRegistry.windowsHoldingTab(tabId).some((holder) => holder !== windowId);
  };

  ipcMain.handle(CHANNELS.sidechat.paneHistory, (e, payload: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.sidechat.paneHistory)) return UNAUTHORIZED_FRAME;
    const tabId = paneTabId(payload);
    const senderWindow = mainWindowForContents(e.sender);
    if (tabId === undefined || !senderWindow) return { ok: false as const, error: "invalid-surface" };
    if (heldByAnotherWindow(senderWindow.id, tabId)) return { ok: false as const, error: "invalid-surface" };
    return sideSession("sidechat.paneHistory", senderWindow, { tabId });
  });
  const readPaneHistory = (windowId: number, tabId: string) => {
    const loop = panes.get(windowId, tabId);
    if (loop && turnsOf(loop).restored) {
      const messages = loop.getHistory().getMessages() as GenericMessage[];
      return { ok: true as const, sessionId: loop.getSessionId(), messages: messages.map(serializeHistoryMessage) };
    }
    const sessionId = storedPaneSession(windowId, tabId);
    if (sessionId === undefined) return { ok: true as const, sessionId: null, messages: [] };
    const messages = (store?.sessions.loadSession(sessionId) ?? []) as GenericMessage[];
    return { ok: true as const, sessionId, messages: messages.map(serializeHistoryMessage) };
  };

  ipcMain.handle(CHANNELS.sidechat.endPaneChat, async (e, payload: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.sidechat.endPaneChat)) return UNAUTHORIZED_FRAME;
    const tabId = paneTabId(payload);
    const reason = payload && typeof payload === "object" ? (payload as Record<string, unknown>).reason : undefined;
    const senderWindow = approvalOwnerWindow(e);
    if (!senderWindow) { auditUnauthorized(CHANNELS.sidechat.endPaneChat); return UNAUTHORIZED_FRAME; }
    if (tabId === undefined || !senderWindow) return { ok: false as const, error: "invalid-surface" };
    if (heldByAnotherWindow(senderWindow.id, tabId)) return { ok: false as const, error: "invalid-surface" };
    if (reason !== "new" && reason !== "closed") return { ok: false as const, error: "invalid-input" };
    return sideSession("sidechat.endPaneChat", senderWindow, { tabId, reason });
  });
  const endPaneChat = async (senderWindow: MainWindow, tabId: string, reason: string) => {
    const windowId = senderWindow.id;
    const loop = panes.get(windowId, tabId);
    if (reason === "closed") {
      if (loop && turnsOf(loop).active && browserTabRegistry.isClosedByAgent(windowId, tabId)) {
        turnsOf(loop).endAfterTurn = { windowId, tabId };
        return { ok: true as const, sessionId: loop.getSessionId() };
      }
      return { ok: true as const, sessionId: await closePaneChat(windowId, tabId) ?? null };
    }
    const previous = loop && turnsOf(loop).restored ? loop.getSessionId() : storedPaneSession(windowId, tabId);
    if (loop) {
      const turns = turnsOf(loop);
      if (turns.reserved || loop.isSessionTransitioning()) return { ok: false as const, error: "streaming-active" };
      // Keep reset reserved across abort and new-session creation so sends cannot enter between them.
      turns.reserved = true;
      try {
        await abortTurnOf(loop);
        await loop.runSessionTransition("sidechat-pane-new", (lease) => loop.newConversation("main", undefined, lease));
        retireInput(loop);
        registerApprovalOwner(loop, senderWindow.webContents);
      } finally {
        turns.reserved = false;
      }
      turns.restored = true;
    }
    browserTabRegistry.releasePaneConversation(windowId, tabId);
    if (previous !== undefined) await recordSideChatRow(store, previous, undefined, null);
    return { ok: true as const, sessionId: previous ?? null };
  };

  ipcMain.handle(CHANNELS.sidechat.new, async (e) => {
    if (!admitHostRendererSender(e, CHANNELS.sidechat.new)) return UNAUTHORIZED_FRAME;
    const senderWindow = approvalOwnerWindow(e);
    if (!senderWindow) { auditUnauthorized(CHANNELS.sidechat.new); return UNAUTHORIZED_FRAME; }
    return sideSession("sidechat.new", senderWindow);
  });
  const startSideChat = async (senderWindow: MainWindow) => {
    if (railLoop.isSessionTransitioning()) return { ok: false as const, error: "streaming-active" };
    return railLoop.runSessionTransition("sidechat-new", async (lease) => {
      await abortTurnOf(railLoop);
      await railLoop.newConversation("main", undefined, lease);
      retireInput(railLoop);
      registerApprovalOwner(railLoop, senderWindow.webContents);
      rememberQueueTarget(railLoop, senderWindow);
      return { ok: true as const, sessionId: railLoop.getSessionId() };
    });
  };

  ipcMain.handle(CHANNELS.sidechat.load, async (e, sessionId: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.sidechat.load)) return { ok: false as const, error: "unauthorized-frame", messages: [] };
    const senderWindow = approvalOwnerWindow(e);
    if (!senderWindow) { auditUnauthorized(CHANNELS.sidechat.load); return { ...UNAUTHORIZED_FRAME, messages: [] }; }
    if (!isValidSessionId(sessionId)) {
      return { ok: false as const, error: "invalid-session-id", messages: [] };
    }
    return sideSession("sidechat.load", senderWindow, { sessionId });
  });
  const loadSideChat = async (senderWindow: MainWindow, sessionId: string) => {
    if (railLoop.isSessionTransitioning()) return { ok: false as const, error: "streaming-active", messages: [] };
    const refusal = paneOwnershipRefusal(sessionId, senderWindow.id) ?? recordedPaneRefusal(sessionId, senderWindow.id);
    // The opening below replaces a damaged record.
    if (refusal && refusal.error !== SESSION_DAMAGED) return { ...refusal, messages: [] };
    return railLoop.runSessionTransition("sidechat-load", async (lease) => {
      await abortTurnOf(railLoop);
      const previous = railLoop.getSessionId();
      let loaded: boolean;
      let savedDetailsCopy: string | undefined;
      try {
        ({ opened: loaded, savedDetailsCopy } = await openForPerson(
          store?.sessions, sessionId, () => railLoop.loadSession(sessionId, lease)));
      } catch (error) {
        if (!(error instanceof SessionMetadataUnreadableError)) throw error;
        return { ok: false as const, error: error.code, messages: [] };
      }
      if (!loaded) {
        return { ok: false as const, error: "session-not-found", messages: [] };
      }
      if (previous !== railLoop.getSessionId()) retireInput(railLoop);
      registerApprovalOwner(railLoop, senderWindow.webContents);
      rememberQueueTarget(railLoop, senderWindow);
      const messages = railLoop.getHistory().getMessages() as GenericMessage[];
      return {
        ok: true as const,
        sessionId: railLoop.getSessionId(),
        messages: messages.map(serializeHistoryMessage),
        ...(savedDetailsCopy === undefined ? {} : { savedDetailsCopy }),
      };
    });
  };

  const invokeSide = loopbackRequest("main", "app/invoke", async ({ commandId, args }) => {
    const { windowId, tabId, sessionId, reason } = args as { windowId: number; tabId: string; sessionId: string; reason: string };
    const window = windowAt(windowId);
    const run = () => {
      switch (commandId) {
        case "sidechat.new": return startSideChat(window);
        case "sidechat.load": return loadSideChat(window, sessionId);
        case "sidechat.paneHistory": return readPaneHistory(windowId, tabId);
        case "sidechat.endPaneChat": return endPaneChat(window, tabId, reason);
        default: throw new Error("Unknown side chat command");
      }
    };
    return wireObject(await run());
  });
  const sideSession = (commandId: string, window: MainWindow, args: JsonObject = {}) =>
    invokeSide({ deadlineMs: DEADLINE_MS, commandId, args: { ...args, windowId: window.id } });

  ipcMain.handle(CHANNELS.sidechat.abort, async (e, payload: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.sidechat.abort)) return UNAUTHORIZED_FRAME;
    const sendRequestId = payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).sendRequestId
      : undefined;
    if (!isChatSendRequestId(sendRequestId)) {
      return { ok: false as const, error: "invalid-send-request-id" };
    }
    const window = mainWindowForContents(e.sender);
    if (window) await cancelTurn({ deadlineMs: DEADLINE_MS, loop: "side", side: { windowId: window.id, sendRequestId } });
    return { ok: true as const };
  });
  const cancelTurn = desktopCalls.request("main", "turn/cancel", async ({ side }) => {
    if (!side) throw new Error("Missing side chat owner");
    // Neither another renderer nor an unaccepted or finished request owns a turn.
    for (const loop of [railLoop, ...panes.all()]) {
      const turns = turnsOf(loop);
      const matches = (owner: SideTurnOwner) => owner.requestId === side.sendRequestId
        && owner.windowId === side.windowId && owner.sessionEpoch === loop.getSessionEpoch();
      const active = turns.active !== null && matches(turns.active);
      if (!active && ![...turns.settling].some(matches)) continue;
      const paneOfLoop = loop === railLoop ? undefined : panes.holding(loop.getSessionId());
      if (turns.endAfterTurn !== null
        || (paneOfLoop !== undefined && browserTabRegistry.isClosedByAgent(paneOfLoop.windowId, paneOfLoop.tabId))) break;
      inputQueueByLoop.get(loop)?.pauseForStop(active ? "active" : "settling");
      // A settling request owns its queue pause but can no longer cancel a runner.
      if (active) await abortTurnOf(loop);
      break;
    }
    return null;
  });
}

// Persist originSessionId at first turn and pane row facts host-side without exposing renderer write authority.
async function recordSideChatRow(
  sideChatMemoryManager: IpcDeps["sideChatMemoryManager"],
  sideChatSessionId: string,
  originSessionId: unknown,
  paneTabId: string | null | undefined,
): Promise<void> {
  if (!sideChatMemoryManager) return;
  const recordOrigin = isValidSessionId(originSessionId);
  if (!recordOrigin && paneTabId === undefined) return;
  try {
    await sideChatMemoryManager.sessions.updateSessionMetadata(sideChatSessionId, (current) => {
      const addOrigin = recordOrigin && current?.originSessionId === undefined;
      const changePane = paneTabId !== undefined && paneTabId !== (current?.paneTabId ?? null);
      if (!addOrigin && !changePane) return undefined;
      const next = { ...current };
      if (addOrigin) next.originSessionId = originSessionId;
      if (paneTabId === null) delete next.paneTabId;
      else if (paneTabId !== undefined) next.paneTabId = paneTabId;
      return next;
    });
  } catch (err) {
    // Row metadata failure must not fail an otherwise working turn; restored panes may start fresh.
    log.warn("side-chat row not recorded: %s", err);
  }
}
