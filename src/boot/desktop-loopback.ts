import type { DockAppearance, DockCommandParams, DockSlotUpdate } from "../core-protocol/messages.js";
import { FloatingDock, FloatingDockError, type FloatingDockErrorCode, type FloatingDockSurface, type ResolvedFloatingSurface } from "../main/floating-dock.js";
import type { DetachReason, FloatingPanelHandle } from "../plugins/public-contract.js";
import type { ApprovalRequest } from "../permissions/approval-gate.js";
import type { ApprovalCardPresenters } from "../permissions/approval-presentation.js";
import type { AskUserQuestionRequest } from "../main/ask-user-question-gate.js";
import type { SecretEncryption } from "../data/secret-document-store.js";
import type { FireOptions, NotificationService } from "../main/notification-service.js";
import type { JsonObject } from "../core-protocol/json.js";
import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";
import { isRecord } from "../shared/is-record.js";
import { createLoopbackCalls, loopbackNotice, loopbackRequest } from "../core-protocol/loopback-method.js";
import type { PowerMonitorLike } from "../main/idle-scheduler.js";

// Native desktop calls have no additional timeout beyond the calling operation.
const DESKTOP_DEADLINE_MS = Number.MAX_SAFE_INTEGER;

type Listener = (...args: unknown[]) => void;
type NativePower = Pick<PowerMonitorLike, "on" | "onBatteryPower"> & {
  getSystemIdleTime(): number;
  removeListener(event: string, listener: Listener): unknown;
};

export function createDesktopPower(native: NativePower) {
  const idle = loopbackRequest("core", "power/idleTime", () => ({ seconds: native.getSystemIdleTime() }));
  const subscriptions = new Map<string, { listeners: Set<Listener>; forward: Listener }>();
  const remove = (event: string, listener?: Listener) => {
    const active = subscriptions.get(event);
    if (!active) return;
    if (listener) active.listeners.delete(listener);
    if (!listener || active.listeners.size === 0) {
      subscriptions.delete(event);
      native.removeListener(event, active.forward);
    }
  };
  return {
    get onBatteryPower() { return native.onBatteryPower; },
    async getSystemIdleTime() {
      return (await idle({ deadlineMs: DESKTOP_DEADLINE_MS })).seconds;
    },
    on(event: string, listener: Listener) {
      let active = subscriptions.get(event);
      if (!active) {
        const listeners = new Set<Listener>();
        // Stop disables wake recording and cancels timers. Submit observed events before it can run.
        // The native thermal event carries its state as a field of the event object.
        const forward = (details: unknown) => {
          const state = isRecord(details) ? details.state : undefined;
          const thermalState = event === "thermal-state-change" && typeof state === "string" ? state : undefined;
          for (const handle of [...listeners]) handle(thermalState);
        };
        native.on(event, forward);
        active = { listeners, forward };
        subscriptions.set(event, active);
      }
      active.listeners.add(listener);
    },
    removeListener: remove,
    removeAllListeners(event?: string) {
      if (event !== undefined) remove(event);
      else for (const name of subscriptions.keys()) remove(name);
    },
  } satisfies PowerMonitorLike;
}

export function desktopProxy(resolve: (url: string) => Promise<string>) {
  const request = loopbackRequest("core", "net/resolveProxy", ({ url }) => resolve(url));
  return (url: string) => request({ deadlineMs: DESKTOP_DEADLINE_MS, url });
}

export function desktopEncryption(native: SecretEncryption): SecretEncryption {
  const available = loopbackRequest("core", "secret/available", () => native.isAsyncEncryptionAvailable());
  const encrypt = loopbackRequest("core", "secret/encrypt", async ({ plaintext }) => ({
    ciphertextB64: (await native.encryptStringAsync(plaintext)).toString("base64"),
  }));
  const decrypt = loopbackRequest("core", "secret/decrypt", async ({ ciphertextB64 }) => {
    const { result, shouldReEncrypt } = await native.decryptStringAsync(Buffer.from(ciphertextB64, "base64"));
    return { plaintext: result, shouldReEncrypt };
  });
  return {
    // The backend determines live storage policy, including quarantine and plaintext refusal.
    getSelectedStorageBackend: () => native.getSelectedStorageBackend(),
    isAsyncEncryptionAvailable: () => available({ deadlineMs: DESKTOP_DEADLINE_MS }),
    async encryptStringAsync(plaintext) {
      const result = await encrypt({ deadlineMs: DESKTOP_DEADLINE_MS, plaintext });
      return Buffer.from(result.ciphertextB64, "base64");
    },
    async decryptStringAsync(bytes) {
      const { plaintext, shouldReEncrypt } = await decrypt({ deadlineMs: DESKTOP_DEADLINE_MS, ciphertextB64: bytes.toString("base64") });
      return { result: plaintext, shouldReEncrypt };
    },
  };
}

/** All focus, history, cooldown and native delivery decisions stay together in the presenter. */
export async function deliverNotice(service: Pick<NotificationService, "deliver">, cue: FireOptions) {
  const request = loopbackRequest("core", "notify/show", ({ notification }) => {
    const { accepted, toast } = service.deliver(notification as unknown as FireOptions);
    return { accepted, ...(toast && { toastSurfaceId: toast.surfaceId, toastGeneration: toast.generation }) };
  });
  const result = await request({ deadlineMs: DESKTOP_DEADLINE_MS, notification: cue as unknown as JsonObject });
  if (result.accepted === undefined) throw new Error("Missing notification receipt");
  if (result.toastSurfaceId === undefined) return { accepted: result.accepted };
  if (result.toastGeneration === undefined) throw new Error("Missing notification generation");
  return { accepted: result.accepted, toast: { surfaceId: result.toastSurfaceId, generation: result.toastGeneration } };
}

export function desktopPresenter(initialize: () => boolean) {
  const request = loopbackRequest("core", "notify/initialize", initialize);
  return () => request({ deadlineMs: DESKTOP_DEADLINE_MS });
}

export async function postNotice(service: Pick<NotificationService, "deliver">, cue: FireOptions): Promise<void> {
  await deliverNotice(service, cue).catch(error => createLogger("notifications").warn("Notification failed: %s", String(error)));
}

const protocolLog = createLogger("core-protocol");
export const desktopCalls = createLoopbackCalls(true, (method, bytes) => protocolLog.debug({ method, bytes }, "Loopback frame"));

/** A notice whose failed delivery is only logged. It arrives after its sender returned, so a throw would have no caller to reach. */
export const desktopNotice: typeof loopbackNotice = (sender, method, receive) => loopbackNotice(sender, method, (params) => {
  try { receive(params); } catch (error) { protocolLog.warn({ method, err: errorMessage(error) }, "Notice could not be delivered"); }
});

export function desktopCardPresenters(native: ApprovalCardPresenters, calls = desktopCalls): ApprovalCardPresenters {
  const visible = new Map<string, () => void>();
  const keyOf = (kind: string, target: { surfaceId: string; generation: number }, id: string) =>
    JSON.stringify([kind, target.surfaceId, target.generation, id]);
  calls.signal.addEventListener("abort", () => {
    for (const retire of visible.values()) {
      try { retire(); } catch { /* A disconnected renderer has no copy left. */ }
    }
    visible.clear();
  }, { once: true });
  const show = calls.request("core", "card/show", ({ kind, target, card }) => {
    const id = card.id;
    if (typeof id !== "string") throw new Error("Card has no request id");
    const key = keyOf(kind, target, id);
    if (kind === "approval") {
      native.presentApprovalCard(target, card as unknown as ApprovalRequest);
      visible.set(key, () => native.retireApproval(target, id));
    } else {
      native.presentQuestionCard(target, card as unknown as AskUserQuestionRequest);
      visible.set(key, () => native.retireQuestion(target, id));
    }
    return null;
  });
  const retire = calls.request("core", "card/retire", ({ kind, target, requestId, resolution }) => {
    visible.delete(keyOf(kind, target, requestId));
    if (kind === "approval") native.retireApproval(target, requestId, resolution);
    else native.retireQuestion(target, requestId);
    return null;
  });
  const recover = calls.request("core", "surface/waitResponsive", ({ target }, signal) => native.waitForRecovery(target, signal));
  return {
    presentApprovalCard: async (target, card, signal) => {
      await show({ deadlineMs: DESKTOP_DEADLINE_MS, target, card: wireObject(card), kind: "approval" }, signal);
    },
    presentQuestionCard: async (target, card, signal) => {
      await show({ deadlineMs: DESKTOP_DEADLINE_MS, target, card: wireObject(card), kind: "question" }, signal);
    },
    retireApproval: (target, requestId, resolution) => {
      void retire({ deadlineMs: DESKTOP_DEADLINE_MS, target, requestId, kind: "approval", ...(resolution && { resolution: resolution }) }).catch(logDeliveryFailure);
    },
    retireQuestion: (target, requestId) => {
      void retire({ deadlineMs: DESKTOP_DEADLINE_MS, target, requestId, kind: "question" }).catch(logDeliveryFailure);
    },
    waitForRecovery: (target, signal) => recover({ deadlineMs: DESKTOP_DEADLINE_MS, target }, signal),
  };
}

function logDeliveryFailure(): void {
  createLogger("core-protocol").debug("Card retirement could not be delivered");
}

// Internal DTOs have optional members. Omit absent members before the strict JSON framing check.
export function wireObject<T extends object>(value: T): JsonObject {
  const omitAbsent = (member: unknown): unknown => {
    if (Array.isArray(member)) return member.map(omitAbsent);
    if (!member || typeof member !== "object" || Object.getPrototypeOf(member) !== Object.prototype) return member;
    const present: Record<string, unknown> = {};
    for (const [key, next] of Object.entries(member)) {
      if (next === undefined) continue;
      // Plain assignment would set the prototype.
      if (key === "__proto__") Object.defineProperty(present, key, { value: omitAbsent(next), enumerable: true, writable: true, configurable: true });
      else present[key] = omitAbsent(next);
    }
    return present;
  };
  return omitAbsent(value) as JsonObject;
}

export function desktopFloatingDock(
  createSurface: () => FloatingDockSurface & { setAppearance(appearance: DockAppearance): void },
  calls = desktopCalls,
) {
  const panels = new Map<string, { handle: FloatingPanelHandle; update(update: DockSlotUpdate): void }>();
  const publish = loopbackNotice("main", "ui/dock.changed", update => panels.get(update.panelId)?.update(update));
  let surface: ReturnType<typeof createSurface> | undefined;
  let dock: FloatingDock | undefined;
  const shutdown = () => dock?.shutdown();
  calls.signal.addEventListener("abort", shutdown, { once: true });
  const command = calls.request("core", "ui/dock", async (params, _signal, check) => {
    switch (params.kind) {
      case "attach":
        await check();
        surface ??= createSurface();
        surface.setAppearance(params.appearance);
        dock ??= new FloatingDock(surface, publish);
        try { return dock.attach(params.surface, params.height); }
        catch (error) {
          if (!(error instanceof FloatingDockError)) throw error;
          return { error: error.code, message: error.message.replace(/^\[floating-dock\] /, "") };
        }
      case "detach":
        dock?.detach(params.panelId, params.reason);
        return null;
      case "retitle":
        dock?.retitle(params.panelId, params.title);
        return null;
      case "appearance":
        surface?.setAppearance(params.appearance);
        return null;
    }
  });
  type Command<T = DockCommandParams> = T extends DockCommandParams ? Omit<T, "deadlineMs"> : never;
  const send = (params: Command, signal?: AbortSignal, admit?: () => void | Promise<void>) =>
    command({ ...params, deadlineMs: DESKTOP_DEADLINE_MS }, signal, admit);
  return {
    shutdown,
    resize: (pluginId: string, panelId: string, height: number) => dock?.resizeByPanelId(pluginId, panelId, height),
    port: {
      async attach(resolved: ResolvedFloatingSurface, height: number | undefined, appearance: DockAppearance,
        owner: AbortSignal, signal: AbortSignal, admit: () => void | Promise<void>): Promise<FloatingPanelHandle> {
        if (height !== undefined && (!Number.isFinite(height) || height <= 0)) {
          throw new FloatingDockError("invalid-height", "slot height must be finite and positive");
        }
        const receipt = await send({ kind: "attach", surface: resolved, appearance, ...(height !== undefined && { height }) }, signal, admit);
        if (!receipt) throw new Error("Missing dock slot");
        if ("error" in receipt) throw new FloatingDockError(receipt.error as FloatingDockErrorCode, receipt.message);
        const { panelId } = receipt;
        const existing = panels.get(panelId);
        if (existing) return existing.handle;
        let appliedHeight = receipt.height;
        let detached: DetachReason | undefined;
        const listeners = new Set<(reason: DetachReason) => void>();
        const retire = () => {
          void send({ kind: "detach", panelId, reason: "plugin-stopped" }).catch(logDockFailure);
        };
        const handle: FloatingPanelHandle = {
          panelId,
          get height() { return appliedHeight; },
          async detach() {
            if (detached || calls.signal.aborted) return;
            await send({ kind: "detach", panelId, reason: "requested" }).catch(error => {
              if (!calls.signal.aborted) throw error;
            });
          },
          onDetached(listener) {
            if (detached) listener(detached);
            else listeners.add(listener);
          },
        };
        panels.set(panelId, { handle, update(update) {
          if ("height" in update) {
            appliedHeight = update.height;
            return;
          }
          detached = update.reason;
          panels.delete(panelId);
          owner.removeEventListener("abort", retire);
          for (const listener of listeners) {
            try { listener(detached); } catch { /* Other listeners still receive retirement. */ }
          }
          listeners.clear();
        } });
        if (owner.aborted) retire();
        else owner.addEventListener("abort", retire, { once: true });
        return handle;
      },
      retitle: (panelId: string, title: string) => send({ kind: "retitle", panelId, title }),
      appearance: (appearance: DockAppearance) => send({ kind: "appearance", appearance }),
    },
  };
}

function logDockFailure(): void {
  createLogger("core-protocol").debug("Dock retirement could not be delivered");
}
