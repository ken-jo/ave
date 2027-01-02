import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { createTailnetSharing } from "../tailnet-sharing-host.js";
import type { TailnetPairedSharingRuntime } from "../tailnet-paired-sharing-runtime.js";

const home = mkdtempSync(join(tmpdir(), "ave-tailnet-sharing-host-"));
vi.stubEnv("AVE_HOME", home);
afterEach(async () => { await cleanupTmpDir(home); });

function madeUp() {
  const listeners = new Set<() => void>();
  const store = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    ownerSnapshot: () => ({ invitations: [], pairings: [], shares: [] }), createInvitation: vi.fn(), createShare: vi.fn(),
  };
  return { listeners, runtime: { store, authorizer: { authorize: vi.fn(), probeOwnerIdentity: vi.fn() } } as unknown as TailnetPairedSharingRuntime };
}

it("starts, ends and starts again in one run, and hands each service over and takes it back", async () => {
  const made = [madeUp(), madeUp()];
  const queue = [...made];
  const handOver = vi.fn(async () => undefined);
  const sharing = createTailnetSharing({
    createRuntime: async () => queue.shift()?.runtime ?? Promise.reject(new Error("no service")),
    getCurrentConversationId: () => "conversation", pairingsEnded: vi.fn(), handOver,
  });
  const heard = vi.fn();
  sharing.subscribe(heard);

  expect(await sharing.start()).toBe(true);
  expect(await sharing.start()).toBe(false);
  expect(sharing.runtime()).toBe(made[0]?.runtime);
  const first = sharing.owner();
  await sharing.end();
  expect(sharing.runtime()).toBeNull();
  expect(sharing.owner()).toBeNull();
  expect(await sharing.start()).toBe(true);
  expect(sharing.owner()).not.toBe(first);
  expect(handOver.mock.calls).toEqual([[made[0]?.runtime.authorizer], [undefined], [made[1]?.runtime.authorizer]]);

  heard.mockClear();
  for (const listener of made[0]?.listeners ?? []) listener();
  expect(heard).not.toHaveBeenCalled();
  for (const listener of made[1]?.listeners ?? []) listener();
  expect(heard).toHaveBeenCalled();
  await sharing.end();

  await expect(sharing.start()).rejects.toThrow("tailnet-paired-sharing-runtime-unavailable");
  expect(sharing.failed()).toBe(true);
  expect(sharing.runtime()).toBeNull();
});
