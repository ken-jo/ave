import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { watchPairingEnds } from "../pairing-end-watch.js";

let dir = "";
beforeEach(() => { vi.useFakeTimers(); dir = mkdtempSync(join(tmpdir(), "pairing-end-")); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

it.each(["is ended by the person", "runs out"] as const)("tells the windows once that a switch no longer holds when its pairing %s", (way) => {
  const connection = remoteConnectionFixture();
  const manager = new PermissionManager(join(dir, "permissions.json"));
  const windowsAsked = vi.fn();
  manager.setConversationShellRoute("chat", "host", connection.authority);
  manager.setBroadcastConfigChanged(windowsAsked);
  const listeners = new Set<() => void>();
  let shares = [{ expiresAt: way === "runs out" ? Date.now() + 60_000 : null }];
  const stop = watchPairingEnds({
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    ownerSnapshot: () => ({ shares }),
  }, () => manager.announceEndedConnections());
  const changed = () => { for (const listener of listeners) listener(); };
  changed();
  vi.advanceTimersByTime(59_000);
  expect(windowsAsked).not.toHaveBeenCalled();

  connection.pairing.current = false;
  shares = [];
  if (way === "runs out") vi.advanceTimersByTime(1_001);
  else changed();
  expect(windowsAsked).toHaveBeenCalledOnce();
  expect(manager.conversationShellRoute("chat")).toBe("contained");
  changed();
  expect(windowsAsked).toHaveBeenCalledOnce();
  stop();
  expect([listeners.size, vi.getTimerCount()]).toEqual([0, 0]);
});
