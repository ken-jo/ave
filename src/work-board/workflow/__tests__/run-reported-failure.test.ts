import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { STAGE_REPORT_FAILURE_TOOL } from "../../../shared/workflow-template-types.js";
import { STAGE_REPORT_FAILURE_INSTRUCTION } from "../stage-prompt.js";
import { autoStageOf, emptyStageEnvelope, stageOf } from "./stage-fixtures.js";
import { stageRunHarness } from "./stage-run-harness.js";

const secretPath = join(homedir(), "private", "notes.txt");

it("ends a scheduled stage as a reported failure, shows the reason on the row and raises the retry notice", async () => {
  // The fake child stays live when interrupted, so the test can end its turn normally after the report.
  const h = await stageRunHarness({ observeRunWork: true, interruptChild: () => undefined });
  await h.runThenEnd(async () => {
    const version = await h.confirm([autoStageOf("a", { envelope: emptyStageEnvelope() })]);
    expect(version.stages[0].envelope?.tools).toContain(STAGE_REPORT_FAILURE_TOOL);
    const { source } = await h.attach(version);
    if (source.kind !== "schedule-attachment") throw new Error("Expected a schedule source");
    const started = await h.engine.startScheduledTemplate(source, "Scheduled work");
    if (!started.ok) throw new Error(started.code);
    const id = started.itemId;
    const [child] = await h.untilLive(1, id);
    const tool = child.input.stageFailureTool;
    expect(tool?.name).toBe(STAGE_REPORT_FAILURE_TOOL);
    expect(tool?.modelVisible).toBe(true);
    expect(child.input.instructions).toContain(STAGE_REPORT_FAILURE_INSTRUCTION);
    const recorded = await tool?.execute({ what: `The input ${secretPath} is missing`, evidence: "read_file said not found" }, {} as never);
    expect(recorded).toMatchObject({ isError: false });
    // A second report in the same attempt is refused: the stage is already ending.
    expect(await tool?.execute({ what: "again" }, {} as never)).toMatchObject({ isError: true });
    // The model ending its turn normally does not turn the report into a pass.
    child.finish({ ok: true, summary: "done", stopReason: "end_turn" });
    await h.drainRunWork();

    const stage = await h.stageRun(id, "a");
    expect(stage).toMatchObject({ status: "failed", failure: "reported", reportedFailure: { evidence: "read_file said not found" } });
    expect(stage?.reportedFailure?.what).toContain("is missing");
    expect(stage?.reportedFailure?.what).not.toContain(homedir());

    const item = await h.item(id);
    if (!item.record) throw new Error("Expected the saved run record");
    expect(item.record.settled).toBeUndefined();
    expect(await h.engine.readScheduledOutcome(item.record)).toBe("failed");
    await expect(started.result).resolves.toMatchObject({ status: "awaiting_approval", reasonCode: "stage-failed" });
    expect(h.events.filter(event => event.reasonCode === "stage-retry-needed")).toHaveLength(1);
    const [shown] = await h.engine.projectTemplateRuns([item]);
    expect(shown).toMatchObject({
      templateRunState: "awaiting_retry",
      reportedFailure: { stageId: "a", what: stage?.reportedFailure?.what },
    });

    // A retry clears the report from the new attempt and from the row.
    expect(await h.engine.retryStage(id, { runId: item.record.runId, stageId: "a", attempt: 1 })).toEqual({ ok: true });
    const [retry] = await h.untilLive(1, id);
    const rerun = await h.stageRun(id, "a");
    expect(rerun).toMatchObject({ status: "running", attempt: 2 });
    expect(rerun?.reportedFailure).toBeUndefined();
    const [running] = await h.engine.projectTemplateRuns([await h.item(id)]);
    expect(running.reportedFailure).toBeUndefined();
    h.engine.cancelRun(id);
    retry.finish();
    await h.drainRunWork();
  });
});

it("does not hand the report tool to an attended stage", async () => {
  const h = await stageRunHarness({ observeRunWork: true });
  try {
    const version = await h.confirm([stageOf("a", { envelope: emptyStageEnvelope() })]);
    const id = await h.addItem(version);
    const started = h.start(id, h.local(version));
    const [child] = await h.untilLive(1, id);
    expect(child.input.stageFailureTool).toBeUndefined();
    expect(child.input.instructions).not.toContain("stage_report_failure");
    h.engine.cancelRun(id);
    child.finish();
    await started;
    await h.drainRunWork();
  } finally {
    for (const child of h.live()) child.finish();
    await h.drainRunWork();
    await h.cleanup();
  }
});

it("keeps the reported failure when the report interrupts the child, and across a restart", async () => {
  const h = await stageRunHarness({ observeRunWork: true });
  await h.runThenEnd(async () => {
    const version = await h.confirm([autoStageOf("a", { envelope: emptyStageEnvelope() })]);
    const { source } = await h.attach(version);
    if (source.kind !== "schedule-attachment") throw new Error("Expected a schedule source");
    const started = await h.engine.startScheduledTemplate(source, "Scheduled work");
    if (!started.ok) throw new Error(started.code);
    const id = started.itemId;
    const [child] = await h.untilLive(1, id);
    // The harness's default interrupt ends the child as interrupted, as the real runner does.
    expect(await child.input.stageFailureTool?.execute({ what: "The service is down" }, {} as never)).toMatchObject({ isError: false });
    expect(child.ended).toBe(true);
    expect(h.interrupts).toContain(child.sessionId);
    await h.drainRunWork();
    const expectReported = async () => {
      const item = await h.item(id);
      if (!item.record) throw new Error("Expected the saved run record");
      expect(item.stageRuns[0]).toMatchObject({ status: "failed", failure: "reported", reportedFailure: { what: "The service is down" } });
      expect(await h.engine.readScheduledOutcome(item.record)).toBe("failed");
      expect(await h.engine.projectTemplateRuns([item])).toMatchObject([{
        templateRunState: "awaiting_retry", reportedFailure: { stageId: "a", what: "The service is down" },
      }]);
      expect(h.events.filter(event => event.reasonCode === "stage-retry-needed")).toHaveLength(1);
    };
    await expectReported();
    await expect(started.result).resolves.toMatchObject({ status: "awaiting_approval", reasonCode: "stage-failed" });
    await h.makeEngine().adoptParkedTemplateRuns();
    await expectReported();
  });
});

it("keeps a recorded report when the stage deadline passes before the child ends", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
  const h = await stageRunHarness({ observeRunWork: true, interruptChild: () => undefined });
  try {
    await h.runThenEnd(async () => {
      const version = await h.confirm([autoStageOf("a", { envelope: { ...emptyStageEnvelope(), budget: { rounds: 5, minutes: 5, costUsd: 0 } } })]);
      const { source } = await h.attach(version);
      if (source.kind !== "schedule-attachment") throw new Error("Expected a schedule source");
      const started = await h.engine.startScheduledTemplate(source, "Scheduled work");
      if (!started.ok) throw new Error(started.code);
      const id = started.itemId;
      const [child] = await h.untilLive(1, id);
      expect(await child.input.stageFailureTool?.execute({ what: "The service is down" }, {} as never)).toMatchObject({ isError: false });
      // The child has not stopped yet when the five-minute deadline passes.
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      child.finish({ ok: false, summary: "interrupted", error: "interrupted", stopReason: "interrupted" });
      await h.drainRunWork();
      expect(await h.stageRun(id, "a")).toMatchObject({ status: "failed", failure: "reported", reportedFailure: { what: "The service is down" } });
    });
  } finally {
    vi.useRealTimers();
  }
});
