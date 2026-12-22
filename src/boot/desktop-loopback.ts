import type { SecretEncryption } from "../data/secret-document-store.js";
import type { FireOptions, NotificationService } from "../main/notification-service.js";
import type { JsonObject } from "../core-protocol/json.js";
import { createLogger } from "../lib/logger.js";
import { loopbackNotice, loopbackRequest } from "../core-protocol/loopback-method.js";
import type { PowerMonitorLike } from "../main/idle-scheduler.js";

export function desktopDisconnect(retire: (serverId: string) => void) {
  const send = loopbackNotice("core", "mcp/serverDisconnected", ({ serverId }) => retire(serverId));
  return (serverId: string) => send({ serverId });
}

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
  let battery: boolean | undefined;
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
    get onBatteryPower() { return battery; },
    async getSystemIdleTime() {
      return (await idle({ deadlineMs: DESKTOP_DEADLINE_MS })).seconds;
    },
    on(event: string, listener: Listener) {
      let active = subscriptions.get(event);
      if (!active) {
        const listeners = new Set<Listener>();
        const push = loopbackNotice("main", "power/changed", ({ event: name, thermalState, onBatteryPower }) => {
          if (subscriptions.get(name)?.listeners !== listeners) return;
          battery = onBatteryPower;
          for (const handle of [...listeners]) handle(thermalState);
        });
        const forward = (state: unknown) => push({
          event, onBatteryPower: native.onBatteryPower === true,
          ...(event === "thermal-state-change" && typeof state === "string" ? { thermalState: state } : {}),
        });
        native.on(event, forward);
        battery = native.onBatteryPower;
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

export function desktopCleanup(clear: (partition: string) => Promise<void>) {
  const request = loopbackRequest("ui/partition.clear", async ({ partition }) => {
    await clear(partition);
    return null;
  });
  return async (partition: string) => {
    await request({ deadlineMs: DESKTOP_DEADLINE_MS, partition });
  };
}

/** All focus, history, cooldown and native delivery decisions stay together in the presenter. */
export async function deliverNotice(service: Pick<NotificationService, "deliver">, cue: FireOptions) {
  const request = loopbackRequest("notify/show", ({ notification }) => {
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
  const request = loopbackRequest("notify/initialize", initialize);
  return () => request({ deadlineMs: DESKTOP_DEADLINE_MS });
}

export function postNotice(service: Pick<NotificationService, "deliver">, cue: FireOptions): void {
  void deliverNotice(service, cue).catch(error => createLogger("notifications").warn("Notification failed: %s", String(error)));
}
