import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseArgs } from "../../scripts/build-installers.mjs";
import { workflowRunnerViolations } from "./support/workflow-runner-policy.js";

const WORKFLOW = "build-installers.yml";
const SOURCE = readFileSync(`.github/workflows/${WORKFLOW}`, "utf8");
const expression = (name: string) => `${"$"}{{ ${name} }}`;

interface WorkflowStep {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}

function namedStep(steps: WorkflowStep[], name: string): WorkflowStep {
  const step = steps.find((entry) => entry.name === name);
  if (!step) throw new Error(`Missing workflow step: ${name}`);
  return step;
}

describe("Windows tag build", () => {
  it("uses pinned runners and passes workflow context through step inputs", () => {
    expect(workflowRunnerViolations(SOURCE, WORKFLOW)).toEqual([]);
    const { jobs } = parse(SOURCE);
    for (const job of Object.values(jobs) as { steps: WorkflowStep[] }[]) {
      for (const step of job.steps) {
        expect(step.run ?? "", step.name).not.toMatch(/\$\{\{/u);
      }
    }
  });

  it("builds the unsigned Windows target from the tag and uploads its release assets", () => {
    const workflow = parse(SOURCE);
    expect(workflow.on.push.tags).toContain("v*.*.*");
    const installers = workflow.jobs.installers;
    expect(installers.needs).toEqual(["release-profile", "dev-plan"]);
    const windows = installers.strategy.matrix.include.find((entry: { target: string }) => entry.target === "win");
    expect(windows).toMatchObject({ os: "windows-2025", target: "win" });
    expect(installers.env.INSTALLER_TARGET).toBe(expression("matrix.target"));
    expect(namedStep(installers.steps, "Install the pinned path helper toolchain").if).toBe("matrix.target == 'win'");
    expect(namedStep(installers.steps, "Install dependencies").if).toBe("matrix.target != 'linux'");
    const build = namedStep(installers.steps, "Build installer");
    expect(build.if).toBe("matrix.target != 'linux'");
    expect(build.run).toContain('args=("--$INSTALLER_TARGET")');
    expect(build.run).toMatch(/elif \[ "\$GITHUB_EVENT_NAME" = "push" \]; then[\s\S]*?args\+=\("--skip-code-sign"\)/u);
    expect(parseArgs([`--${windows.target}`, "--skip-code-sign", "--skip-native-rebuild"])).toMatchObject({
      selected: ["win"], skipCodeSign: true, skipNativeRebuild: true, publish: "never",
    });
    for (const name of ["Smoke launch packaged app", "Packaged escape gate"]) {
      expect(namedStep(installers.steps, name).if).toBe("matrix.target == 'win' || (matrix.target == 'mac' && steps.build.outputs.skip_sign != 'true')");
    }
    const verify = namedStep(installers.steps, "Verify Windows release assets");
    expect(verify.if).toBe("matrix.target == 'win' && github.event_name == 'push'");
    expect(verify.run).toContain('test -s "release/$asset"');
    const upload = namedStep(installers.steps, "Upload installers");
    expect(upload.if).toBeUndefined();
    expect(upload.with?.name.replace(expression("matrix.target"), windows.target)).toBe("ave-win-installers");
    expect(upload.with?.path).toContain("release/*.exe.blockmap");
    expect(upload.with?.path).toContain("release/*.zip");
    expect(upload.with?.path).toContain("release/latest*.yml");
  });

  it.each([
    ["publish-release", "Attach assets to GitHub Release"],
    ["publish-r2", "Upload to R2"],
  ])("feeds %s from the tag-run artifacts and rechecks the tag before publication", (publisher, publicationName) => {
    const { jobs } = parse(SOURCE);
    const profile = jobs["release-profile"];
    const tag = namedStep(profile.steps, "Verify the annotated tag object");
    expect(tag).toMatchObject({ id: "release-tag", if: "github.event_name == 'push'" });
    expect(tag.run).toContain('"$tag_object_type" != "tag"');
    expect(tag.run).toContain('"$target_sha" != "$EXPECTED_SOURCE_SHA"');
    expect(profile.outputs.tag_object_id).toBe(expression("steps.release-tag.outputs.tag_object_id"));
    const job = jobs[publisher];
    expect(job.needs).toEqual(publisher === "publish-r2"
      ? ["release-profile", "dev-plan", "installers", "dev-installers"]
      : ["release-profile", "installers"]);
    expect(job.if).toContain("github.event_name == 'push'");
    const download = namedStep(job.steps, "Download Windows installers");
    expect(download.with).toEqual({ name: "ave-win-installers", path: "release-staging" });
    const recheck = namedStep(job.steps, "Recheck the annotated tag object");
    expect(recheck.env?.EXPECTED_TAG_OBJECT).toBe(expression("needs.release-profile.outputs.tag_object_id"));
    expect(recheck.run).toContain('"$tag_object_sha" != "$EXPECTED_TAG_OBJECT"');
    const publication = job.steps.indexOf(namedStep(job.steps, publicationName));
    expect(publication).toBeGreaterThan(job.steps.indexOf(download));
    expect(publication).toBeGreaterThan(job.steps.indexOf(recheck));
  });
});
