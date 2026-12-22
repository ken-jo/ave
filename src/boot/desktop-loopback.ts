import { loopbackNotice, loopbackRequest } from "../core-protocol/loopback-method.js";
import type { PowerMonitorLike } from "../main/idle-scheduler.js";

export function desktopDisconnect(retire: (serverId: string) => void) {
  const send = loopbackNotice("core", "mcp/serverDisconnected", ({ serverId }) => retire(serverId));
  return (serverId: string) => send({ serverId });
}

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
