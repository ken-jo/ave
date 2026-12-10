import { expect, it } from "vitest";
import { assertWorkflowRunRecord } from "../template-run-fields.js";

const pin = { templateId: "template", version: 1, graphHash: "a".repeat(64) };
const run = (stage: Record<string, unknown>) => ({
  runId: "run", itemId: 1, pin, runStartedBy: { kind: "schedule-attachment", attachmentId: "attachment", pin, firedAt: "2026-12-10T00:00:00.000Z" },
  startedAt: "2026-12-10T00:00:00.000Z", stageRuns: [{ stageId: "a", attempt: 1, ...stage }],
});

it("accepts a stage that ended as a reported failure with its reason", () => {
  expect(() => assertWorkflowRunRecord(run({ status: "failed", failure: "reported", reportedFailure: { what: "input missing" } }))).not.toThrow();
  expect(() => assertWorkflowRunRecord(run({ status: "failed", failure: "reported", reportedFailure: { what: "input missing", evidence: "not found" } })))
    .not.toThrow();
});

it.each([
  ["a reported failure without its reason", { status: "failed", failure: "reported" }],
  ["a reason on another failure kind", { status: "failed", failure: "error", reportedFailure: { what: "input missing" } }],
  ["a reason on a stage that did not fail", { status: "passed", reportedFailure: { what: "input missing" } }],
  ["an empty reason", { status: "failed", failure: "reported", reportedFailure: { what: "" } }],
  ["a whitespace-only reason", { status: "failed", failure: "reported", reportedFailure: { what: " \n\t " } }],
  ["whitespace-only evidence", { status: "failed", failure: "reported", reportedFailure: { what: "x", evidence: "   " } }],
  ["an over-long reason", { status: "failed", failure: "reported", reportedFailure: { what: "x".repeat(501) } }],
  ["an over-long evidence", { status: "failed", failure: "reported", reportedFailure: { what: "x", evidence: "y".repeat(2001) } }],
  ["an unknown reason key", { status: "failed", failure: "reported", reportedFailure: { what: "x", extra: "y" } }],
])("refuses %s", (_name, stage) => {
  expect(() => assertWorkflowRunRecord(run(stage))).toThrow(expect.objectContaining({ code: "invalid-template-run" }));
});
