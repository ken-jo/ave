import { describe, expect, it } from "vitest";
import { checkMxcReleaseGateProducer, MXC_RELEASE_GATE_PRODUCER_WORKFLOW, parseArguments } from "../../scripts/check-mxc-release-gate-producer.mjs";

const SHA = "a".repeat(40);
const REPO = "example/project";
const run = (edit: Record<string, unknown> = {}) => ({
  id: 42, event: "workflow_dispatch", status: "completed", conclusion: "success", path: MXC_RELEASE_GATE_PRODUCER_WORKFLOW, head_sha: SHA,
  repository: { full_name: REPO }, head_repository: { full_name: REPO }, ...edit,
});
const check = (value: unknown, headSha = SHA) => () => checkMxcReleaseGateProducer(value, { runId: "42", repository: REPO, headSha });

describe("release-gate producer run", () => {
  it("accepts a successful native-verify run in this repository at this build's commit", () => {
    expect(check(run())()).toEqual({ runId: 42, headSha: SHA });
  });

  it.each([
    ["another workflow's run with an identically named artifact", { path: ".github/workflows/ci.yml" }, "another workflow"],
    ["a non-dispatch run", { event: "push" }, "not a dispatch run"],
    ["another run", { id: 43 }, "another run"],
    ["a run from a fork", { head_repository: { full_name: "someone/project" } }, "another repository"],
    ["a run in another repository", { repository: { full_name: "someone/project" } }, "another repository"],
    ["a failed run", { conclusion: "failure" }, "not a successful completed run"],
    ["a run still in progress", { status: "in_progress", conclusion: null }, "not a successful completed run"],
    ["a run at another commit", { head_sha: "b".repeat(40) }, "another commit"],
  ])("refuses %s", (_label, edit, reason) => {
    expect(check(run(edit))).toThrow(reason);
  });

  it("refuses a malformed run and a malformed expected commit", () => {
    expect(check(null)).toThrow("not a workflow run");
    expect(check([run()])).toThrow("not a workflow run");
    expect(check(run(), "")).toThrow("another commit");
  });

  it("takes the run file, its ID, the repository and the build commit", () => {
    expect(parseArguments(["--run", "run.json", "--run-id", "42", "--repository", REPO, "--head-sha", SHA]))
      .toEqual({ file: "run.json", runId: "42", repository: REPO, headSha: SHA });
    expect(() => parseArguments(["--run", "run.json", "--run-id", "x", "--repository", REPO, "--head-sha", SHA])).toThrow("Usage");
    expect(() => parseArguments(["--run", "run.json"])).toThrow("Usage");
  });
});
