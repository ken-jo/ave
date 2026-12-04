import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseArgs } from "../../scripts/build-installers.mjs";
import { workflowRunnerViolations } from "./support/workflow-runner-policy.js";

const expression = (name: string) => `${"$"}{{ ${name} }}`;

describe("Windows release evidence workflows", () => {
  it("retains the ordinary exact-SHA payload and only exposes a verified x64 record", () => {
    const source = readFileSync(".github/workflows/mxc-native-verify.yml", "utf8");
    const workflow = parse(source);
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(workflowRunnerViolations(source, "mxc-native-verify.yml")).toEqual([]);
    const job = workflow.jobs["verify-x64"];
    expect(job).toMatchObject({ "runs-on": "windows-2025", if: "github.ref_protected && github.ref_type == 'branch'" });
    expect(job.steps[0].with).toMatchObject({ ref: expression("github.sha"), "persist-credentials": false });
    expect(source).toContain("AVE_MXC_VERIFICATION_BUILD: \"0\"");
    const build = job.steps.find((entry: { name?: string }) => entry.name === "Build the ordinary x64 release payload");
    const command = build.run.split("\n").find((line: string) => line.startsWith("node scripts/build-installers.mjs "));
    expect(command).toBeDefined();
    expect(parseArgs(command.split(/\s+/u).slice(2))).toMatchObject({
      selected: ["win"], dirOnly: true, skipCodeSign: true, skipNativeRebuild: true, publish: "never",
    });
    expect(build.run.indexOf('test "$RUNNER_ARCH" = X64')).toBeLessThan(build.run.indexOf(command));
    expect(build.run).toContain('process.arch !== "x64"');
    expect(source.indexOf("Retain immutable x64 payload")).toBeLessThan(source.indexOf("id: qualification"));
    expect(job.steps.at(-1)).toMatchObject({
      if: "steps.qualification.outputs.status == 'verified'",
      with: { path: "resources/mxc-release-gate/x64.json" },
    });
  });
  it("makes successful Windows promotion a dependency of both tag publishers", () => {
    const { jobs } = parse(readFileSync(".github/workflows/build-installers.yml", "utf8"));
    const steps = jobs.installers.steps;
    const step = (name: string) => steps.find((entry: { name?: string }) => entry.name === name);
    expect(step("Build installer").if).toContain("github.event_name != 'push'");
    expect(step("Upload installers").if).toBe("matrix.target != 'win' || github.event_name != 'push'");
    const selection = step("Require a same-SHA accepted Windows candidate for the public tag");
    expect(selection.if).toBe("matrix.target == 'win' && github.event_name == 'push'");
    expect(selection.run).toContain("check-mxc-windows-promotion.mjs check-run");
    expect(step("Download the exact accepted Windows candidate").with["run-id"]).toBe(expression("steps.accepted-windows.outputs.run_id"));
    expect(step("Verify hashes of the accepted Windows assets").run).toContain("check-mxc-windows-promotion.mjs check-assets");
    expect(step("Promote the accepted Windows assets").with).toMatchObject({ name: "ave-win-installers", path: "accepted-windows/assets/*" });
    expect(jobs["publish-release"].needs).toContain("installers");
    expect(jobs["publish-r2"].needs).toContain("installers");
  });
});
