import { describe, expect, it, vi } from "vitest";
import { TEST_SHELL_EGRESS_CONTEXT } from "../../__tests__/support/egress-fixture.js";
import { afterQueuedCallbacks } from "../../__tests__/support/deferred.js";
import { egressInvocationOwner, onEgressInvocationReleased, openEgressInvocation } from "../../permissions/egress-invocations.js";
import { createContainedShellLifecycle } from "../contained-shell-lifecycle.js";

function openShellEgress() {
  return openEgressInvocation({ kind: "shell", toolName: "bash", toolUseId: "interrupted-shell", context: TEST_SHELL_EGRESS_CONTEXT });
}

describe("shell interruption resource ownership", () => {
  it("revokes egress immediately and holds HOME until the holder exits", async () => {
    const lifecycle = createContainedShellLifecycle();
    const egress = openShellEgress();
    const releaseEgress = vi.fn(() => egress.release());
    const cleanupHome = vi.fn();
    const stopHolder = vi.fn();
    lifecycle.signal.addEventListener("abort", stopHolder, { once: true });
    lifecycle.onRevoke(releaseEgress);
    lifecycle.defer(cleanupHome);
    let confirmExit: () => void = () => { throw new Error("Missing exit resolver"); };
    lifecycle.jobStarted(new Promise<void>(resolve => { confirmExit = resolve; }));
    expect(egressInvocationOwner(egress.token)).toBeDefined();

    lifecycle.revoke();
    const released = lifecycle.dispose();
    await afterQueuedCallbacks();
    expect(stopHolder).toHaveBeenCalledOnce();
    expect(egressInvocationOwner(egress.token)).toBeUndefined();
    expect(cleanupHome).not.toHaveBeenCalled();
    confirmExit();
    expect(await released).toEqual([]);
    expect(cleanupHome).toHaveBeenCalledOnce();
    expect(await lifecycle.dispose()).toEqual([]);
    expect(releaseEgress).toHaveBeenCalledOnce();
  });

  it("settles with every release failure when egress release and HOME cleanup throw", async () => {
    const lifecycle = createContainedShellLifecycle();
    const egress = openShellEgress();
    const onRelease = vi.fn((token: string) => {
      if (token === egress.token) throw new Error("listener close threw");
    });
    const unsubscribe = onEgressInvocationReleased(onRelease);
    const cleanupHome = vi.fn(() => { throw new Error("home removal threw"); });
    const cleanupStaging = vi.fn();
    lifecycle.onRevoke(() => egress.release());
    lifecycle.defer(cleanupStaging);
    lifecycle.defer(cleanupHome);
    lifecycle.jobStarted(Promise.resolve());
    try {
      const failures = await lifecycle.dispose();
      expect(failures.map(error => error instanceof Error ? error.message : error)).toEqual([
        "listener close threw", "home removal threw",
      ]);
      expect(onRelease).toHaveBeenCalledExactlyOnceWith(egress.token, expect.anything());
      expect(egressInvocationOwner(egress.token)).toBeUndefined();
      expect(cleanupStaging).toHaveBeenCalledOnce();
    } finally { unsubscribe(); }
  });
});
