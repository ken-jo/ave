import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseArgs } from "../../scripts/build-installers.mjs";
import { workflowRunnerViolations } from "./support/workflow-runner-policy.js";

const expression = (name: string) => `${"$"}{{ ${name} }}`;

describe("Windows release evidence workflows", () => {
  it.each(["build-installers.yml", "mxc-native-verify.yml"])("keeps context interpolation out of run scripts in %s", (file) => {
    const { jobs } = parse(readFileSync(`.github/workflows/${file}`, "utf8"));
    for (const job of Object.values(jobs) as { steps: { name?: string; run?: string }[] }[]) {
      for (const step of job.steps) {
        expect(step.run ?? "", step.name).not.toMatch(/\$\{\{/u);
      }
    }
  });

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
    expect(selection.run).toContain('echo "tag_object_id=$tag_object"');
    expect(jobs.installers.outputs.windows_tag_object_id).toBe(expression("steps.accepted-windows.outputs.tag_object_id"));
    for (const publisher of ["publish-release", "publish-r2"]) {
      const job = jobs[publisher];
      expect(job.needs).toContain("installers");
      const download = job.steps.find((entry: { name?: string }) => entry.name === "Download the exact accepted Windows candidate");
      expect(download.with).toMatchObject({
        "artifact-ids": expression("needs.installers.outputs.windows_artifact_id"),
        "run-id": expression("needs.installers.outputs.windows_run_id"),
        path: "accepted-windows",
      });
      const tagCheck = job.steps.find((entry: { name?: string }) => entry.name === "Verify the accepted annotated tag object");
      expect(tagCheck.env.EXPECTED_TAG_OBJECT).toBe(expression("needs.installers.outputs.windows_tag_object_id"));
      expect(tagCheck.run).toContain('"$tag_object_sha" != "$EXPECTED_TAG_OBJECT"');
      expect(job.steps.indexOf(tagCheck)).toBeGreaterThan(job.steps.indexOf(download));
      const verification = job.steps.find((entry: { name?: string }) => entry.name === "Verify and stage the exact accepted Windows assets");
      expect(verification.run).toContain("check-mxc-windows-promotion.mjs check-artifact");
      expect(verification.run).toContain("check-mxc-windows-promotion.mjs check-assets");
      expect(job.steps.indexOf(verification)).toBeGreaterThan(job.steps.indexOf(download));
      const publication = job.steps.find((entry: { name?: string }) => ["Attach assets to GitHub Release", "Upload to R2"].includes(entry.name ?? ""));
      expect(job.steps.indexOf(publication)).toBeGreaterThan(job.steps.indexOf(verification));
    }
  });
});
