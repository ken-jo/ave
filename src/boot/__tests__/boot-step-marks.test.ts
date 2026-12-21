import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBootStepMarks } from "../boot-step-marks.js";

function recordingLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

describe("boot step marks", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("logs each finished step under the phase as a phase mark", () => {
    const log = recordingLog();
    const marks = createBootStepMarks(log, "approval-gate", 10_000);
    marks.mark("notify-repairs");
    marks.record("policy-admin-read", 12.4);
    marks.done();
    expect(log.info.mock.calls).toEqual([
      [{ phase: "approval-gate-notify-repairs", durationMs: expect.any(Number) }, "boot: phase completed"],
      [{ phase: "approval-gate-policy-admin-read", durationMs: 12 }, "boot: phase completed"],
    ]);
  });

  it("names the last finished step once when the phase stays pending", async () => {
    const log = recordingLog();
    const marks = createBootStepMarks(log, "approval-gate", 10_000);
    marks.mark("terminal-scrollback");
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      { phase: "approval-gate", lastStep: "terminal-scrollback", pendingMs: expect.any(Number) }, "boot: phase still pending");
    marks.done();
  });

  it("stays silent once the phase is done", async () => {
    const log = recordingLog();
    const marks = createBootStepMarks(log, "approval-gate", 10_000);
    marks.done();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
