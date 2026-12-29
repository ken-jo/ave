import { describe, expect, it, vi } from "vitest";
import { finishPreBootTiming, markPreBoot } from "../pre-boot-timing.js";
import { loadMainStartupDependencies } from "../startup-dependencies.js";

describe("loadMainStartupDependencies", () => {
  it.runIf(process.platform === "win32")("records the completion of each overlapping dependency once", async () => {
    markPreBoot("desktop-entry");
    try {
      await loadMainStartupDependencies(
        async () => "loaded",
        () => new Promise<void>((resolve) => setImmediate(resolve)),
        vi.fn(),
      );
      markPreBoot("boot-starting");
      const timings = finishPreBootTiming();
      expect(timings.slice(-4).map(({ phase }) => phase)).toEqual([
        "desktop-entry", "native-modules-ready", "certificates-ready", "boot-starting",
      ]);
      const times = timings.map(({ elapsedMs }) => elapsedMs);
      expect(times).toEqual([...times].sort((a, b) => a - b));
      expect(finishPreBootTiming()).toEqual([]);
    } finally {
      finishPreBootTiming();
    }
  });

  it("starts certificate acquisition before synchronous module work and keeps both gates", async () => {
    const events: string[] = [];
    let release!: () => void;
    const startup = loadMainStartupDependencies(
      async () => { events.push("module"); return "loaded"; },
      () => new Promise<void>((resolve) => { events.push("query"); release = resolve; }),
      () => events.push("certificates-ready"),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events).toEqual(["query", "module"]);
    release();
    await expect(startup).resolves.toBe("loaded");
    expect(events).toEqual(["query", "module", "certificates-ready"]);
  });

  it("preserves the certificate error when a synchronous module loader also fails", async () => {
    const error = new Error("trust unavailable");
    await expect(loadMainStartupDependencies(
      () => { throw new Error("module unavailable"); },
      () => Promise.reject(error),
      vi.fn(),
    )).rejects.toBe(error);
  });

  it("observes an immediate boot rejection while corporate CA setup is pending", async () => {
    const failure = new Error("boot chunk failed");
    let releaseCorporateCa!: () => void;
    const prepareCorporateCa = vi.fn(() => new Promise<void>((resolve) => {
      releaseCorporateCa = resolve;
    }));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      const startup = loadMainStartupDependencies(
        () => Promise.reject(failure),
        prepareCorporateCa,
        vi.fn(),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(prepareCorporateCa).toHaveBeenCalledOnce();
      releaseCorporateCa();
      await expect(startup).rejects.toBe(failure);
    } finally {
      releaseCorporateCa?.();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("reports corporate CA readiness without waiting for a delayed boot module", async () => {
    let releaseBoot!: (value: { bootstrap: string }) => void;
    const loadBootModule = vi.fn(() => new Promise<{ bootstrap: string }>((resolve) => {
      releaseBoot = resolve;
    }));
    const onCorporateCaReady = vi.fn();
    const startup = loadMainStartupDependencies(
      loadBootModule,
      () => Promise.resolve(),
      onCorporateCaReady,
    );

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onCorporateCaReady).toHaveBeenCalledOnce();
    releaseBoot({ bootstrap: "ready" });
    await expect(startup).resolves.toEqual({ bootstrap: "ready" });
  });
});
