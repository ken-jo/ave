import { capTitle, notificationBodyPreview } from "../shared/notification-preview.js";
import type { SecretEncryption } from "../data/secret-document-store.js";
import type { FireOptions, NotificationService } from "../main/notification-service.js";
import type { JsonObject } from "../core-protocol/json.js";
import { createLogger } from "../lib/logger.js";
import { loopbackRequest } from "../core-protocol/loopback-method.js";
import type { PowerMonitorLike } from "../main/idle-scheduler.js";

// Native desktop calls have no additional timeout beyond the calling operation.
const DESKTOP_DEADLINE_MS = Number.MAX_SAFE_INTEGER;

type Listener = (...args: unknown[]) => void;
type NativePower = Pick<PowerMonitorLike, "on" | "onBatteryPower"> & {
  getSystemIdleTime(): number;
  removeListener(event: string, listener: Listener): unknown;
};

export function createDesktopPower(native: NativePower) {
  const idle = loopbackRequest("power/idleTime", () => ({ seconds: native.getSystemIdleTime() }));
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
  const request = loopbackRequest("net/resolveProxy", ({ url }) => resolve(url));
  return (url: string) => request({ deadlineMs: DESKTOP_DEADLINE_MS, url });
}

export function desktopEncryption(native: SecretEncryption): SecretEncryption {
  const available = loopbackRequest("secret/available", () => native.isAsyncEncryptionAvailable());
  const encrypt = loopbackRequest("secret/encrypt", async ({ plaintext }) => ({
    ciphertextB64: (await native.encryptStringAsync(plaintext)).toString("base64"),
  }));
  const decrypt = loopbackRequest("secret/decrypt", async ({ ciphertextB64 }) => {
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
  const request = loopbackRequest("notify/show", ({ notification }) => {
    const options = notification as unknown as FireOptions;
    const { accepted, toast } = options.kind === "turn-end" ? service.deliver(options, "preview") : service.deliver(options);
    return { accepted, ...(toast && { toastSurfaceId: toast.surfaceId, toastGeneration: toast.generation }) };
  });
  // Only the visible completion crosses the channel. Hooks keep the full answer.
  const notification = cue.kind === "turn-end"
    ? { ...cue, title: capTitle(cue.title), body: notificationBodyPreview(cue.body) }
    : cue;
  const result = await request({ deadlineMs: DESKTOP_DEADLINE_MS, notification: notification as unknown as JsonObject });
  if (result.accepted === undefined) throw new Error("Missing notification receipt");
  if (result.toastSurfaceId === undefined) return { accepted: result.accepted };
  if (result.toastGeneration === undefined) throw new Error("Missing notification generation");
  return { accepted: result.accepted, toast: { surfaceId: result.toastSurfaceId, generation: result.toastGeneration } };
}

export function desktopPresenter(initialize: () => boolean) {
  const request = loopbackRequest("notify/initialize", initialize);
  return () => request({ deadlineMs: DESKTOP_DEADLINE_MS });
}

export async function postNotice(service: Pick<NotificationService, "deliver">, cue: FireOptions): Promise<void> {
  await deliverNotice(service, cue).catch(error => createLogger("notifications").warn("Notification failed: %s", String(error)));
}
