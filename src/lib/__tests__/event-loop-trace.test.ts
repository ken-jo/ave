import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ELDHistogram } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EVENT_LOOP_TRACE_RESOLUTION_MS,
  createEventLoopTrace,
  installTurnEventLoopTrace,
  summarizeEventLoopDelay,
  type EventLoopMonitorFactory,
  type TurnLifecycleSource,
} from "../event-loop-trace.js";

/** A histogram double whose readings are set per test, in nanoseconds as Node reports them. */
function recordedHistogram(readings: { count: number; p50: number; p99: number; max: number }) {
  const calls: string[] = [];
  const histogram = {
    get count() { return readings.count; },
    get max() { return readings.max; },
    percentile: (q: number) => (q === 50 ? readings.p50 : q === 99 ? readings.p99 : Number.NaN),
    enable: () => { calls.push("enable"); return true; },
    disable: () => { calls.push("disable"); return true; },
    reset: () => { calls.push("reset"); },
  };
  return { histogram: histogram as unknown as ELDHistogram, calls };
}

function lifecycle() {
  const acquired = new Set<() => void>();
  const settled = new Set<() => void>();
  const source: TurnLifecycleSource = {
    onTurnAcquired: (listener) => { acquired.add(listener); return () => acquired.delete(listener); },
    onTurnSettled: (listener) => { settled.add(listener); return () => settled.delete(listener); },
  };
  return {
    source,
    acquire: () => { for (const listener of acquired) listener(); },
    settle: () => { for (const listener of settled) listener(); },
    listeners: () => acquired.size + settled.size,
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("summarizeEventLoopDelay", () => {
  it("converts nanosecond readings to milliseconds and stamps runtime and resolution", () => {
    const { histogram } = recordedHistogram({ count: 40, p50: 10_500_000, p99: 48_250_000, max: 212_000_123 });
    const summary = summarizeEventLoopDelay(histogram, { process: "main", label: "turn-1", durationMs: 1234.5678 });
    expect(summary).toMatchObject({
      process: "main",
      label: "turn-1",
      resolutionMs: EVENT_LOOP_TRACE_RESOLUTION_MS,
      durationMs: 1234.568,
      samples: 40,
      p50Ms: 10.5,
      p99Ms: 48.25,
      maxMs: 212,
    });
    expect(summary.runtime).toMatch(/^(bun|electron|node) /);
  });

  it("reports zeros for an empty histogram instead of the histogram's sentinel values", () => {
    // An empty Node histogram reports min as a huge sentinel and percentiles as 0; the summary must not leak either.
    const { histogram } = recordedHistogram({ count: 0, p50: 9_223_372_036_854, p99: 9_223_372_036_854, max: 0 });
    expect(summarizeEventLoopDelay(histogram, { process: "core", label: "empty", durationMs: 0 }))
      .toMatchObject({ samples: 0, p50Ms: 0, p99Ms: 0, maxMs: 0 });
  });
});

describe("createEventLoopTrace", () => {
  it("resets before each start and stops sampling at finish", () => {
    const { histogram, calls } = recordedHistogram({ count: 3, p50: 1e6, p99: 2e6, max: 3e6 });
    let clock = 100;
    const trace = createEventLoopTrace("main", () => histogram, () => clock);
    trace.start();
    clock = 350;
    expect(trace.finish("a")).toMatchObject({ durationMs: 250, samples: 3, p50Ms: 1, p99Ms: 2, maxMs: 3 });
    expect(calls).toEqual(["disable", "reset", "enable", "disable"]);
  });

  it("refuses to finish a trace that never started", () => {
    const { histogram } = recordedHistogram({ count: 0, p50: 0, p99: 0, max: 0 });
    expect(() => createEventLoopTrace("main", () => histogram).finish("x")).toThrow("finish called before start");
  });

  it("measures a real blocked loop with the platform histogram", async () => {
    const trace = createEventLoopTrace("main");
    trace.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const blockUntil = performance.now() + 120;
    while (performance.now() < blockUntil) { /* hold the loop */ }
    await new Promise((resolve) => setTimeout(resolve, 30));
    const summary = trace.finish("blocked");
    expect(summary.samples).toBeGreaterThan(0);
    expect(summary.maxMs).toBeGreaterThanOrEqual(100);
  });
});

describe("installTurnEventLoopTrace", () => {
  it("creates no histogram and subscribes to nothing when the flag is off", () => {
    const monitor = vi.fn<EventLoopMonitorFactory>();
    const turns = lifecycle();
    expect(installTurnEventLoopTrace({ enabled: false, process: "main", outputFile: "unused", activity: turns.source, monitor })).toBeNull();
    expect(monitor).not.toHaveBeenCalled();
    expect(turns.listeners()).toBe(0);
  });

  it("dumps one JSON line per settled turn with p50, p99 and max", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-event-loop-trace-"));
    dirs.push(dir);
    const file = join(dir, "nested", "event-loop-main.jsonl");
    const readings = { count: 12, p50: 10_000_000, p99: 30_000_000, max: 61_000_000 };
    const { histogram } = recordedHistogram(readings);
    const turns = lifecycle();
    const uninstall = installTurnEventLoopTrace({
      enabled: true, process: "main", outputFile: file, activity: turns.source, monitor: () => histogram,
    });
    expect(uninstall).not.toBeNull();
    turns.settle(); // a settle without an acquired turn writes nothing
    turns.acquire();
    turns.settle();
    readings.max = 5_000_000;
    turns.acquire();
    turns.settle();
    const read = () => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    await vi.waitFor(() => expect(read()).toHaveLength(2));
    const lines = read();
    expect(lines[0]).toMatchObject({ process: "main", label: "turn-1", samples: 12, p50Ms: 10, p99Ms: 30, maxMs: 61 });
    expect(lines[1]).toMatchObject({ label: "turn-2", maxMs: 5 });
    expect(typeof lines[0].at).toBe("string");
    uninstall?.();
    expect(turns.listeners()).toBe(0);
  });

  it("reports a failed write without throwing into the turn lifecycle", async () => {
    const { histogram } = recordedHistogram({ count: 1, p50: 1e6, p99: 1e6, max: 1e6 });
    const turns = lifecycle();
    const errors: unknown[] = [];
    let failed!: () => void;
    const reported = new Promise<void>((resolve) => { failed = resolve; });
    installTurnEventLoopTrace({
      enabled: true, process: "main", outputFile: "x", activity: turns.source, monitor: () => histogram,
      write: () => Promise.reject(new Error("disk full")),
      onWriteError: (error) => { errors.push(error); failed(); },
    });
    turns.acquire();
    expect(() => turns.settle()).not.toThrow();
    await reported;
    expect(String(errors[0])).toContain("disk full");
  });
});
