import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { transientFsLockDelayMs } from "../../lib/transient-fs-lock-retry.js";
import { futureIso, TEST_OWNER } from "../../main/__tests__/routines-fixture.js";
import { withRoutinesStore } from "../../main/__tests__/support/routines-store.js";
import { sessionStorePath } from "../../shared/session-store-path.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";

vi.mock("../../shared/windows-path-facts.js", async (original) =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async (original) =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async (original) =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});
vi.mock("../../shared/abortable-deadline.js", async (original) => {
  const actual = await original<typeof import("../../shared/abortable-deadline.js")>();
  return { ...actual, sleep: vi.fn(actual.sleep) };
});

import { sleep } from "../../shared/abortable-deadline.js";

withSourceHostResources();

it("retries a locked session directory before removing the transcript and lets other schedules proceed", withRoutinesStore(async ({ store, dir }) => {
  const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
  const sessionDir = join(sessionStorePath(dir), sessionId);
  const sessions = new WindowsSessionRepository({ aveDir: dir });
  const hostPlatform = process.platform;
  const retryStarted = deferred<number>();
  const releaseRetry = deferred<void>();
  const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const actualClock = await vi.importActual<typeof import("../../shared/abortable-deadline.js")>("../../shared/abortable-deadline.js");
  let removals = 0;
  let deletion: Promise<void> | undefined;
  try {
    await sessions.saveSession(sessionId, []);
    await mkdir(sessionDir);
    const base = { ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Check the build",
      schedule: { at: futureIso() },
    } as const;
    const linked = await store.add({ ...base, targetSessionId: sessionId });
    sessions.setSessionDeletingHandler((id, remove) => store.deleteChat(id, remove, () => sessions.hasSessionTranscript(id)));
    vi.mocked(rm).mockImplementation(async (path, options) => {
      if (path === sessionDir) {
        expect(sessions.hasSessionTranscript(sessionId)).toBe(true);
        removals += 1;
        if (removals === 1) throw Object.assign(new Error("Locked session directory"), { code: "EBUSY" });
      }
      await actualFs.rm(path, options);
    });
    vi.mocked(sleep).mockImplementation(async (delay) => {
      retryStarted.resolve(delay);
      await releaseRetry.promise;
    });
    setProcessPlatform("win32");
    deletion = sessions.deleteSession(sessionId);
    expect(await Promise.race([retryStarted.promise, deletion])).toBe(transientFsLockDelayMs(1));
    expect(sessions.hasSessionTranscript(sessionId)).toBe(true);
    await expect(store.markFired(linked.id)).resolves.toBeNull();
    await expect(store.add(base)).resolves.toMatchObject({ trigger: "schedule" });
    releaseRetry.resolve();
    await deletion;
    expect(removals).toBe(2);
    expect(sessions.hasSessionTranscript(sessionId)).toBe(false);
    expect(store.list().find(({ id }) => id === linked.id)?.targetSessionId).toBeUndefined();
  } finally {
    releaseRetry.resolve();
    await deletion?.catch(() => undefined);
    setProcessPlatform(hostPlatform);
    vi.mocked(rm).mockImplementation(actualFs.rm);
    vi.mocked(sleep).mockImplementation(actualClock.sleep);
    sessions.closeSearchIndex();
  }
}));
