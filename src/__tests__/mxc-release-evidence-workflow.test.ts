import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { workflowRunnerViolations } from "./support/workflow-runner-policy.js";

describe("Windows release evidence workflows", () => {
  it("retains the ordinary exact-SHA payload and only exposes a verified x64 record", () => {
    const source = readFileSync(".github/workflows/mxc-native-verify.yml", "utf8");
    const workflow = parse(source);
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(workflowRunnerViolations(source, "mxc-native-verify.yml")).toEqual([]);
    const job = workflow.jobs["verify-x64"];
    expect(job).toMatchObject({ "runs-on": "windows-2025", if: "github.ref_protected && github.ref_type == 'branch'" });
    expect(job.steps[0].with).toMatchObject({ ref: "${{ github.sha }}", "persist-credentials": false });
    expect(source).toContain("AVE_MXC_VERIFICATION_BUILD: \"0\"");
    expect(source).toContain("--win --arch x64 --dir --skip-code-sign --skip-native-rebuild --publish never");
    expect(source.indexOf("Retain immutable x64 payload")).toBeLessThan(source.indexOf("id: qualification"));
    expect(job.steps.at(-1)).toMatchObject({
      if: "steps.qualification.outputs.status == 'verified'",
      with: { path: "resources/mxc-release-gate/x64.json" },
    });
  });
});
