import type { ApprovalRequest } from "../permissions/approval-gate.js";
import type { ApprovalCardPresenters } from "../permissions/approval-presentation.js";
import type { AskUserQuestionRequest } from "../main/ask-user-question-gate.js";
import type { SecretEncryption } from "../data/secret-document-store.js";
import type { FireOptions, NotificationService } from "../main/notification-service.js";
import type { JsonObject } from "../core-protocol/json.js";
import { createLogger } from "../lib/logger.js";
import { createLoopbackCalls, loopbackRequest } from "../core-protocol/loopback-method.js";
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
        const forward = (state: unknown) => {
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
    return Object.fromEntries(Object.entries(member).flatMap(([key, next]) => next === undefined ? [] : [[key, omitAbsent(next)]]));
  };
  return omitAbsent(value) as JsonObject;
}
