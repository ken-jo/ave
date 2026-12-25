import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PluginGenerationCoordinator,
  type ActivePluginGeneration,
} from "../plugin-generation-coordinator.js";
import { CommittedPluginGenerationPublicationError } from "../committed-generation-publication-error.js";
import { isExtensionSwitchedOffAbort } from "../../shared/extension-switched-off-abort.js";
import { classifyApplyError } from "../../marketplace/updates/apply.js";

interface GenerationState {
  label: string;
  instruction: string;
  hookOwner: string;
  mcpOwner: string;
  auditGeneration: string;
  disposed: boolean;
}

function generation(id: string): ActivePluginGeneration<GenerationState> {
  return {
    pluginId: "bundle-host-test",
    pluginVersion: id === "g1" ? "1.0.0" : "2.0.0",
    artifactGenerationId: (id === "g1" ? "c" : "d").repeat(64),
    generationId: id,
    manifestSha256: (id === "g1" ? "1" : "2").repeat(64),
    receiptSha256: (id === "g1" ? "a" : "b").repeat(64),
    contributions: [],
    state: {
      label: id,
      instruction: `instruction:${id}`,
      hookOwner: `hook:${id}`,
      mcpOwner: `mcp:${id}`,
      auditGeneration: `audit:${id}`,
      disposed: false,
    },
  };
}

function projectionSnapshot(generation: ActivePluginGeneration<GenerationState>): string {
  const state = generation.state;
  return [
    generation.generationId,
    state.instruction,
    state.hookOwner,
    state.mcpOwner,
    state.auditGeneration,
    String(state.disposed),
  ].join("|");
}

async function publishReady<TState>(
  coordinator: PluginGenerationCoordinator<TState>,
  candidate: ActivePluginGeneration<TState>,
) {
  const transition = await coordinator.commit(candidate, async () => undefined);
  await transition.markDispatchReady();
  return transition;
}

describe("PluginGenerationCoordinator", () => {
  describe("a person's switch-off with a call still open", () => {
    afterEach(() => { vi.useRealTimers(); });

    async function withOpenCall(id = "g1") {
      const coordinator = new PluginGenerationCoordinator<GenerationState>();
      await publishReady(coordinator, generation(id));
      return { coordinator, lease: await coordinator.acquire("bundle-host-test") };
    }

    it("retires after 1 s from the switch-off and tells every open call at that moment", async () => {
      vi.useFakeTimers();
      const { coordinator, lease } = await withOpenCall();
      const second = await coordinator.acquireExact("bundle-host-test", "g1");
      const retire = vi.fn(async () => undefined);
      const off = await coordinator.commit(undefined, async () => undefined, retire, "bundle-host-test", undefined, 1_000);
      await vi.advanceTimersByTimeAsync(999);
      expect([lease.switchedOff?.aborted, second.switchedOff?.aborted]).toEqual([false, false]);
      expect(retire).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect([lease.switchedOff?.aborted, second.switchedOff?.aborted]).toEqual([true, true]);
      expect(isExtensionSwitchedOffAbort(lease.switchedOff?.reason)).toBe(true);
      await off.retired;
      expect(retire).toHaveBeenCalledOnce();
    });

    it("does not wait out the second when the last call ends sooner", async () => {
      vi.useFakeTimers();
      const { coordinator, lease } = await withOpenCall();
      const retire = vi.fn(async () => undefined);
      await coordinator.commit(undefined, async () => undefined, retire, "bundle-host-test", undefined, 1_000);
      lease.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(retire).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("waits for the call as long as it takes in every other transition", async () => {
      vi.useFakeTimers();
      const { coordinator, lease } = await withOpenCall();
      const retire = vi.fn(async () => undefined);
      await coordinator.commit(generation("g2"), async () => undefined, retire);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lease.switchedOff?.aborted).toBe(false);
      expect(retire).not.toHaveBeenCalled();
      lease.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(retire).toHaveBeenCalledOnce();
    });

    it("keeps a new start under the same id apart from the calls of the old one", async () => {
      vi.useFakeTimers();
      const { coordinator, lease: old } = await withOpenCall();
      const off = await coordinator.commit(undefined, async () => undefined, async () => undefined, "bundle-host-test", undefined, 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await off.retired;
      await publishReady(coordinator, generation("g1"));
      const fresh = await coordinator.acquireExact("bundle-host-test", "g1");
      expect(old.switchedOff?.aborted).toBe(true);
      expect(fresh.switchedOff?.aborted).toBe(false);

      const retire = vi.fn(async () => undefined);
      await coordinator.commit(generation("g2"), async () => undefined, retire);
      old.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(retire).not.toHaveBeenCalled();
      fresh.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(retire).toHaveBeenCalledOnce();
    });
  });

  it("publishes only after durable commit and preserves predecessor on failure", async () => {
    const coordinator = new PluginGenerationCoordinator<{ label: string }>();
    await publishReady(coordinator, generation("g1"));
    await expect(coordinator.commit(generation("g2"), async () => { throw new Error("disk full"); })).rejects.toThrow("disk full");
    expect(coordinator.getActive("bundle-host-test")?.generationId).toBe("g1");
  });

  it("blocks new leases during commit and retires only after predecessor leases drain", async () => {
    const coordinator = new PluginGenerationCoordinator<{ label: string }>();
    await publishReady(coordinator, generation("g1"));
    const oldLease = await coordinator.acquire("bundle-host-test");
    let finishCommit!: () => void;
    const durable = new Promise<void>((resolve) => { finishCommit = resolve; });
    const retire = vi.fn(async () => undefined);
    const transition = coordinator.commit(generation("g2"), () => durable, retire);
    const waitingLease = coordinator.acquire("bundle-host-test");
    await Promise.resolve();
    expect(coordinator.getActive("bundle-host-test")?.generationId).toBe("g1");
    finishCommit();
    const published = await transition;
    let candidateAdmitted = false;
    void waitingLease.then(() => { candidateAdmitted = true; });
    await Promise.resolve();
    expect(candidateAdmitted).toBe(false);
    expect(retire).not.toHaveBeenCalled();
    oldLease.release();
    await published.retired;
    await published.markDispatchReady();
    const newLease = await waitingLease;
    expect(newLease.generation.generationId).toBe("g2");
    expect(retire).toHaveBeenCalledWith(expect.objectContaining({ generationId: "g1" }));
    newLease.release();
  });

  it("publishes without waiting for predecessor retirement and rejects stale exact leases", async () => {
    const coordinator = new PluginGenerationCoordinator<{ label: string }>();
    await publishReady(coordinator, generation("g1"));
    const oldLease = await coordinator.acquireExact("bundle-host-test", "g1");
    const retire = vi.fn(async () => undefined);
    const published = await coordinator.commit(generation("g2"), async () => undefined, retire);
    expect(coordinator.getActive("bundle-host-test")?.generationId).toBe("g2");
    expect(retire).not.toHaveBeenCalled();
    await expect(coordinator.acquireExact("bundle-host-test", "g1")).rejects.toThrow(/not active/);
    const candidateLease = coordinator.acquireExact("bundle-host-test", "g2");
    let candidateAdmitted = false;
    void candidateLease.then(() => { candidateAdmitted = true; });
    await Promise.resolve();
    expect(candidateAdmitted).toBe(false);
    oldLease.release();
    await published.retired;
    await published.markDispatchReady();
    (await candidateLease).release();
    expect(retire).toHaveBeenCalledTimes(1);
  });

  it("supports an inactive pointer transition without admitting new invocations", async () => {
    const coordinator = new PluginGenerationCoordinator();
    await publishReady(coordinator, generation("g1"));
    await coordinator.commit(undefined, async () => undefined, undefined, "bundle-host-test");
    expect(coordinator.getActive("bundle-host-test")).toBeUndefined();
    await expect(coordinator.acquire("bundle-host-test")).rejects.toThrow(/no active generation/);
  });

  it("closing admission rejects queued and later acquisitions and refuses an unpublished candidate", async () => {
    const coordinator = new PluginGenerationCoordinator<{ label: string }>();
    await publishReady(coordinator, generation("g1"));
    const shutdown = (pluginId: string) => Object.assign(new Error(`${pluginId} is shutting down`), { code: "host-shutdown" });
    let finishCommit!: () => void;
    const durable = new Promise<void>((resolve) => { finishCommit = resolve; });
    let durableEntered!: () => void;
    const atDurable = new Promise<void>((resolve) => { durableEntered = resolve; });
    // A candidate whose durable commit is still running when admission closes.
    const held = coordinator.commit(generation("g2"), async () => { durableEntered(); await durable; });
    await atDurable;
    const queued = coordinator.acquire("bundle-host-test");
    const queuedExact = coordinator.acquireExact("bundle-host-test", "g1");
    const queuedOutcomes = Promise.allSettled([queued, queuedExact]);
    await Promise.resolve();
    coordinator.closeAdmission(shutdown);
    const [first, second] = await queuedOutcomes;
    expect(first).toMatchObject({ status: "rejected", reason: { code: "host-shutdown" } });
    expect(second).toMatchObject({ status: "rejected", reason: { code: "host-shutdown" } });
    await expect(coordinator.acquire("bundle-host-test")).rejects.toMatchObject({ code: "host-shutdown" });
    await expect(coordinator.acquireExact("bundle-host-test", "g1")).rejects.toMatchObject({ code: "host-shutdown" });

    // A durable commit after admission closes must fail publication without changing the active pointer.
    finishCommit();
    const refused = await held.then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(CommittedPluginGenerationPublicationError);
    expect((refused as CommittedPluginGenerationPublicationError).publicationCause).toMatchObject({ code: "host-shutdown" });
    expect(coordinator.getActive("bundle-host-test")?.generationId).toBe("g1");

    // A candidate reaching its commit after the closure never runs its durable commit.
    const durableCommit = vi.fn(async () => undefined);
    await expect(coordinator.commit(generation("g3"), durableCommit)).rejects.toMatchObject({ code: "host-shutdown" });
    expect(durableCommit).not.toHaveBeenCalled();
    expect(coordinator.getActive("bundle-host-test")?.generationId).toBe("g1");
  });

  it.each(["acquire", "acquireExact"] as const)("%s grants no lease once admission has closed, whichever turn the closure lands in", async (method) => {
    const shutdown = (pluginId: string) => Object.assign(new Error(`${pluginId} is shutting down`), { code: "host-shutdown" });
    const late: number[] = [];
    // Check every turn offset: no lease may be issued after admission closes.
    for (let turns = 0; turns < 24; turns += 1) {
      const coordinator = new PluginGenerationCoordinator<{ label: string }>();
      const transition = await coordinator.commit(generation("g1"), async () => undefined);
      let closed = false;
      const internals = coordinator as unknown as { createLease: (...args: unknown[]) => unknown };
      const createLease = internals.createLease.bind(coordinator);
      internals.createLease = (...args) => {
        if (closed) late.push(turns);
        return createLease(...args);
      };
      const waiting = method === "acquire"
        ? coordinator.acquire("bundle-host-test")
        : coordinator.acquireExact("bundle-host-test", "g1");
      const outcome = waiting.then((lease) => lease.release(), () => undefined);
      void transition.markDispatchReady();
      for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
      coordinator.closeAdmission(shutdown);
      closed = true;
      await outcome;
    }
    expect(late).toEqual([]);
  });

  it("classifies a candidate withheld at shutdown after its durable commit as committed but not running", async () => {
    const coordinator = new PluginGenerationCoordinator<{ label: string }>();
    await publishReady(coordinator, generation("g1"));
    let finishCommit!: () => void;
    const durable = new Promise<void>((resolve) => { finishCommit = resolve; });
    let durableEntered!: () => void;
    const atDurable = new Promise<void>((resolve) => { durableEntered = resolve; });
    const held = coordinator.commit(generation("g2"), async () => { durableEntered(); await durable; });
    await atDurable;
    coordinator.closeAdmission((pluginId) => new Error(`${pluginId} is shutting down`));
    finishCommit();
    const refused = await held.then(() => undefined, (error: unknown) => error) as CommittedPluginGenerationPublicationError;
    expect(refused).toBeInstanceOf(CommittedPluginGenerationPublicationError);
    expect(refused.outcome).toEqual({ state: "inactive" });
    expect(refused.message).toMatch(/not published/);
    expect(classifyApplyError(refused)).toEqual({ state: "applied-not-running" });
  });

  it("starts no post-commit work and publishes no projection once admission has closed", async () => {
    const coordinator = new PluginGenerationCoordinator<{ label: string }>();
    await publishReady(coordinator, generation("g1"));
    coordinator.closeAdmission((pluginId) => Object.assign(new Error(`${pluginId} is shutting down`), { code: "host-shutdown" }));
    const startup = vi.fn(async () => undefined);
    await expect(coordinator.runPostCommitWithGeneration("bundle-host-test", "g1", startup)).rejects.toMatchObject({ code: "host-shutdown" });
    expect(startup).not.toHaveBeenCalled();
    const publish = vi.fn();
    await expect(coordinator.quiesce("bundle-host-test", "g1", async () => undefined, publish)).rejects.toMatchObject({ code: "host-shutdown" });
    expect(publish).not.toHaveBeenCalled();
  });

  it("lists a predecessor as retiring until its leases drain and its retirement finishes", async () => {
    const coordinator = new PluginGenerationCoordinator<{ label: string }>();
    await publishReady(coordinator, generation("g1"));
    const lease = await coordinator.acquire("bundle-host-test");
    const published = await coordinator.commit(undefined, async () => undefined, async () => undefined, "bundle-host-test");
    expect(coordinator.listRetiring().map((entry) => entry.generation.generationId)).toEqual(["g1"]);
    expect(coordinator.listRetiring()[0]!.retired).toBe(published.retired);
    lease.release();
    await published.retired;
    await Promise.resolve();
    expect(coordinator.listRetiring()).toEqual([]);
  });

  it("makes lease release idempotent", async () => {
    const coordinator = new PluginGenerationCoordinator();
    await publishReady(coordinator, generation("g1"));
    const lease = await coordinator.acquire("bundle-host-test");
    lease.release();
    lease.release();
    await coordinator.commit(generation("g2"), async () => undefined);
    expect(coordinator.getActive("bundle-host-test")?.generationId).toBe("g2");
  });

  it("expires detached async admission when the owning lease is released", async () => {
    const coordinator = new PluginGenerationCoordinator();
    await publishReady(coordinator, generation("g1"));
    const lease = await coordinator.acquire("bundle-host-test");
    let continueDetached!: () => void;
    const detachedBarrier = new Promise<void>((resolve) => {
      continueDetached = resolve;
    });
    let detached!: Promise<string>;

    await coordinator.runWithLease(lease, async () => {
      detached = (async () => {
        await detachedBarrier;
        const nested = await coordinator.acquireExact("bundle-host-test", "g1");
        try {
          return nested.generation.generationId;
        } finally {
          nested.release();
        }
      })();
    });

    lease.release();
    await coordinator.commit(generation("g2"), async () => undefined);
    continueDetached();
    await expect(detached).rejects.toThrow(/admission has expired/);
    expect(coordinator.isExactAdmitted("bundle-host-test", "g1")).toBe(false);
  });

  it("does not open replacement dispatch when readiness is marked before retirement", async () => {
    const coordinator = new PluginGenerationCoordinator<GenerationState>();
    await publishReady(coordinator, generation("g1"));
    const predecessorLease = await coordinator.acquire("bundle-host-test");
    let releaseRetirement!: () => void;
    const retirementGate = new Promise<void>((resolve) => {
      releaseRetirement = resolve;
    });
    const published = await coordinator.commit(
      generation("g2"),
      async () => undefined,
      async () => retirementGate,
    );
    let ready = false;
    const readiness = published.markDispatchReady().then(() => {
      ready = true;
    });
    await Promise.resolve();
    expect(ready).toBe(false);
    predecessorLease.release();
    await Promise.resolve();
    expect(ready).toBe(false);
    releaseRetirement();
    await readiness;
    const candidateLease = await coordinator.acquire("bundle-host-test");
    expect(candidateLease.generation.generationId).toBe("g2");
    candidateLease.release();
  });

  it("runs detached post-commit startup under the candidate admission instead of stale predecessor ALS", async () => {
    const coordinator = new PluginGenerationCoordinator<GenerationState>();
    await publishReady(coordinator, generation("g1"));
    const predecessorLease = await coordinator.acquire("bundle-host-test");
    let published!: Awaited<ReturnType<typeof coordinator.commit>>;
    let detached!: Promise<string>;
    await coordinator.runWithLease(predecessorLease, async () => {
      published = await coordinator.commit(generation("g2"), async () => undefined);
      detached = (async () => {
        await published.retired;
        return coordinator.runPostCommitWithGeneration(
          "bundle-host-test",
          "g2",
          async () => {
            const nested = await coordinator.acquireExact("bundle-host-test", "g2");
            nested.release();
            return "g2";
          },
        );
      })();
    });
    predecessorLease.release();
    await expect(detached).resolves.toBe("g2");
    await published.markDispatchReady();
  });

  it.each(["initial", "replacement"] as const)(
    "keeps %s publication failures permanently unavailable",
    async (kind) => {
      const coordinator = new PluginGenerationCoordinator<GenerationState>();
      if (kind === "replacement") await publishReady(coordinator, generation("g1"));
      const publicationCause = new Error(`${kind} publish failed`);
      const failure = await coordinator.commit(
        generation(kind === "initial" ? "g1" : "g2"),
        async () => undefined,
        async () => undefined,
        "bundle-host-test",
        () => {
          throw publicationCause;
        },
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CommittedPluginGenerationPublicationError);
      expect(failure).toMatchObject({
        pluginId: "bundle-host-test",
        generationId: kind === "initial" ? "g1" : "g2",
        publicationCause,
        committed: undefined,
      });
      expect((failure as Error).cause).toBe(publicationCause);
      await expect(coordinator.acquire("bundle-host-test")).rejects.toThrow(
        /dispatch blocked by publication failure/,
      );
      await expect(coordinator.waitForRetirements()).resolves.toBeUndefined();
    },
  );

  it("quiesces existing leases before an in-place projection transition", async () => {
    const coordinator = new PluginGenerationCoordinator<{ label: string }>();
    await publishReady(coordinator, generation("g1"));
    const oldLease = await coordinator.acquire("bundle-host-test");
    const publish = vi.fn();
    const transition = coordinator.quiesce(
      "bundle-host-test",
      "g1",
      async () => undefined,
      publish,
    );
    const waitingLease = coordinator.acquire("bundle-host-test");
    await Promise.resolve();
    expect(publish).not.toHaveBeenCalled();
    oldLease.release();
    await transition;
    expect(publish).toHaveBeenCalledTimes(1);
    const nextLease = await waitingLease;
    expect(nextLease.generation.generationId).toBe("g1");
    nextLease.release();
  });

  it("keeps every high-contention invocation pinned to one generation across replace and disable", async () => {
    const coordinator = new PluginGenerationCoordinator<GenerationState>();
    const g1 = generation("g1");
    await publishReady(coordinator, g1);
    const predecessorLeases = await Promise.all(
      Array.from({ length: 32 }, () => coordinator.acquire("bundle-host-test")),
    );

    let publishReplacement!: () => void;
    const replacementDurable = new Promise<void>((resolve) => {
      publishReplacement = resolve;
    });
    let observeReplacement!: () => void;
    const replacementPublished = new Promise<void>((resolve) => {
      observeReplacement = resolve;
    });
    const retireG1 = vi.fn(async (retired: ActivePluginGeneration<GenerationState>) => {
      retired.state.disposed = true;
    });
    const g2 = generation("g2");
    const replacement = coordinator.commit(g2, () => replacementDurable, retireG1);
    const waiting = Array.from({ length: 32 }, () =>
      coordinator.acquire("bundle-host-test"),
    );
    const predecessorRuns = predecessorLeases.map((lease) =>
      coordinator.runWithLease(lease, async () => {
        const before = projectionSnapshot(lease.generation);
        await replacementPublished;
        const nested = await coordinator.acquireExact("bundle-host-test", "g1");
        const after = projectionSnapshot(nested.generation);
        nested.release();
        return { before, after };
      }),
    );

    publishReplacement();
    const publishedReplacement = await replacement;
    observeReplacement();
    const predecessorResults = await Promise.all(predecessorRuns);
    expect(new Set(predecessorResults.flatMap(({ before, after }) => [before, after])))
      .toEqual(new Set(["g1|instruction:g1|hook:g1|mcp:g1|audit:g1|false"]));
    expect(retireG1).not.toHaveBeenCalled();
    for (const lease of predecessorLeases) lease.release();
    await publishedReplacement.retired;
    await publishedReplacement.markDispatchReady();
    const replacementLeases = await Promise.all(waiting);
    expect(new Set(replacementLeases.map((lease) => projectionSnapshot(lease.generation))))
      .toEqual(new Set(["g2|instruction:g2|hook:g2|mcp:g2|audit:g2|false"]));
    expect(retireG1).toHaveBeenCalledTimes(1);
    expect(g1.state.disposed).toBe(true);
    for (const lease of replacementLeases) lease.release();

    let commitDisable!: () => void;
    const disableDurable = new Promise<void>((resolve) => {
      commitDisable = resolve;
    });
    let observeDisable!: () => void;
    const disablePublished = new Promise<void>((resolve) => {
      observeDisable = resolve;
    });
    const retireG2 = vi.fn(async (retired: ActivePluginGeneration<GenerationState>) => {
      retired.state.disposed = true;
    });
    const activeDuringDisable = await Promise.all(
      Array.from({ length: 32 }, () => coordinator.acquire("bundle-host-test")),
    );
    const activeRuns = activeDuringDisable.map((lease) =>
      coordinator.runWithLease(lease, async () => {
        await disablePublished;
        return projectionSnapshot(lease.generation);
      }),
    );
    const disable = coordinator.commit(
      undefined,
      () => disableDurable,
      retireG2,
      "bundle-host-test",
    );
    const blockedAdmissions = Array.from({ length: 32 }, () =>
      coordinator.acquire("bundle-host-test"),
    );
    commitDisable();
    const publishedDisable = await disable;
    observeDisable();
    expect(new Set(await Promise.all(activeRuns)))
      .toEqual(new Set(["g2|instruction:g2|hook:g2|mcp:g2|audit:g2|false"]));
    const results = await Promise.allSettled(blockedAdmissions);
    expect(results.every(
      (result) =>
        result.status === "rejected" &&
        String(result.reason).includes("no active generation"),
    )).toBe(true);
    expect(coordinator.getActive("bundle-host-test")).toBeUndefined();
    expect(retireG2).not.toHaveBeenCalled();
    for (const lease of activeDuringDisable) lease.release();
    await publishedDisable.retired;
    expect(retireG2).toHaveBeenCalledTimes(1);
    expect(g2.state.disposed).toBe(true);
  });
});
