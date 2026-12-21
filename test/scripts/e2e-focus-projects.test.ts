import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

const PACKAGE = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };

type PlaywrightConfig = (typeof import("../../config/playwright.config.js"))["default"];

async function loadConfig(osFocus: string | undefined): Promise<PlaywrightConfig> {
  vi.resetModules();
  vi.stubEnv("AVE_E2E_OS_FOCUS", osFocus);
  return (await import("../../config/playwright.config.js")).default;
}

afterEach(() => { vi.unstubAllEnvs(); });

function selected(config: PlaywrightConfig, projectName: string, title: string): boolean {
  const project = config.projects?.find((entry) => entry.name === projectName);
  if (!project) throw new Error(`Missing test project: ${projectName}`);
  const matches = (patterns: RegExp | RegExp[] | undefined) => patterns === undefined || (Array.isArray(patterns) ? patterns : [patterns]).some((pattern) => pattern.test(title));
  return matches(project.grep) && (project.grepInvert === undefined || !matches(project.grepInvert));
}

describe("native focus test selection", () => {
  it.each([
    ["background keyboard input", "background"],
    ["@cdp guest input", "background"],
    ["@os-focus native select", "os-focus"],
    ["popup @os-focus native focus", "os-focus"],
  ])("selects %s exactly once with the native focus opt-in", async (title, expected) => {
    const config = await loadConfig("1");
    expect(config.projects?.filter((project) => selected(config, project.name ?? "", title)).map((project) => project.name)).toEqual([expected]);
  });

  it.each([undefined, "", "0", "true"])("runs no native focus test without the exact opt-in (%s)", async (flag) => {
    const config = await loadConfig(flag);
    expect(config.projects?.map((project) => project.name)).toEqual(["background"]);
    expect(selected(config, "background", "@os-focus native select")).toBe(false);
    expect(selected(config, "background", "background keyboard input")).toBe(true);
  });

  it("keeps native activation out of the default command and explicitly reachable", () => {
    expect(PACKAGE.scripts["test:ui-e2e"]).toContain("--project=background");
    expect(PACKAGE.scripts["test:ui-e2e:os-focus"]).toContain("AVE_E2E_OS_FOCUS=1 playwright test");
    expect(PACKAGE.scripts["test:ui-e2e:os-focus"]).toContain("--project=os-focus");
    expect(PACKAGE.scripts["test:ui-e2e"]).not.toContain("AVE_E2E_OS_FOCUS");
  });

  it("preserves one worker and within-file lifetime in background shards", async () => {
    const config = await loadConfig("0");
    expect(config.workers).toBe(1);
    expect(config.fullyParallel).toBe(false);
  });

  it.each(["os-focus", "background-build"])("prepares the pinned compiler before %s builds", id => {
    const workflow = parse(readFileSync(new URL("../../.github/workflows/e2e-os-focus.yml", import.meta.url), "utf8"));
    const steps: { run?: string; "working-directory"?: string }[] = workflow.jobs[id].steps;
    const build = steps.findIndex(step => step.run === "bun run build");
    const setup = steps.findIndex(step => step.run?.includes("rustup toolchain install") && step.run.includes("rust-toolchain.toml"));
    expect(setup).toBeGreaterThanOrEqual(0);
    expect(setup).toBeLessThan(build);
    expect(steps[setup]["working-directory"] ?? workflow.jobs[id].defaults.run["working-directory"]).toBe("ave");
  });

  it("keeps native focus coverage runnable on a virtual desktop", () => {
    const workflow = readFileSync(new URL("../../.github/workflows/e2e-os-focus.yml", import.meta.url), "utf8");
    expect(workflow).toContain("xvfb-run -a -s '-screen 0 1600x1000x24'");
    expect(workflow).toContain("openbox > test-results/native-os-focus/window-manager.log");
    expect(workflow).toContain("PLAYWRIGHT_JSON_OUTPUT_NAME: $" + "{{ github.workspace }}/ave/test-results/native-os-focus/results.json");
    expect(workflow).toContain("bun run test:ui-e2e:os-focus");
    expect(workflow).toContain("--retries=0");
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("schedule:");
  });

  it("runs the full background sweep only on explicit manual selection", () => {
    const workflow = parse(readFileSync(new URL("../../.github/workflows/e2e-os-focus.yml", import.meta.url), "utf8"));
    expect(workflow.on.workflow_dispatch.inputs["background-sweep"].default).toBe(false);
    expect(workflow.jobs["os-focus"].if).toBe("github.event_name != 'workflow_dispatch' || !inputs.background-sweep");
    for (const id of ["background-build", "background-shard"]) {
      expect(workflow.jobs[id].if).toBe("github.event_name == 'workflow_dispatch' && inputs.background-sweep");
      expect(workflow.jobs[id].steps.some((step: { run?: string }) => step.run === "node scripts/fetch-uv.mjs")).toBe(true);
    }
    const build = workflow.jobs["background-build"];
    const upload = build.steps.find((step: { with?: { name?: string } }) => step.with?.name === "background-ui-build");
    expect(upload.with.path).toContain("ave/build");
    expect(upload.with.path).toContain("ave/dist");
    expect(upload.with.path).toContain("ave/test-results/background-sweep-plan");
    const collection = build.steps.find((step: { name?: string }) => step.name === "Collect the complete background inventory");
    expect(collection.env.AVE_E2E_OS_FOCUS).toBe("0");
    expect(collection.run).toBe("bun run test:ui-e2e --list --retries=0 --reporter=json");
    expect(build.steps.find((step: { id?: string }) => step.id === "partitions").run).toContain("scripts/plan-background-e2e-shards.mjs");
    expect(build.outputs.matrix).toBe("$" + "{{ steps.partitions.outputs.matrix }}");
    const shard = workflow.jobs["background-shard"];
    expect(shard.env.PLAYWRIGHT_BROWSERS_PATH).toContain("/.cache/ms-playwright");
    expect(shard.steps.some((step: { run?: string }) => step.run === "bun x playwright install --with-deps chromium")).toBe(true);
    expect(shard.strategy["fail-fast"]).toBe(false);
    expect(shard.strategy.matrix).toBe("$" + "{{ fromJSON(needs.background-build.outputs.matrix) }}");
    expect(shard["timeout-minutes"]).toBe(12);
    const run = shard.steps.find((step: { name?: string }) => step.name === "Run the background shard");
    expect(run["timeout-minutes"]).toBe(10);
    expect(run.env.AVE_E2E_OS_FOCUS).toBe("0");
    expect(run.env.SHARD).toBe("$" + "{{ matrix.regularShard }}");
    expect(run.env.SHARD_TOTAL).toBe("$" + "{{ needs.background-build.outputs.regular-shards }}");
    expect(run.env.TEST_LIST).toBe("$" + "{{ matrix.testList }}");
    expect(run.run).toContain('--test-list="$plan/$TEST_LIST"');
    expect(run.run).toContain('--test-list-invert="$plan/special-files.txt" --shard="$SHARD/$SHARD_TOTAL"');
    expect(run.run).toContain('"$' + '{selection[@]}" --retries=0');
    expect(run.run).toContain("--reporter=list,./test/e2e/reporters/spec-results.ts");
    expect(run.run).not.toMatch(/--(?:grep|max-failures|timeout|fully-parallel)/);
    expect(shard.steps.find((step: { name?: string }) => step.name === "Upload per-spec shard evidence").if).toBe("always()");
    expect(shard.steps.find((step: { name?: string }) => step.name === "Upload per-spec shard evidence").with.name).toBe("background-ui-shard-$" + "{{ matrix.id }}");
    const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
    expect(ci).not.toContain("background-shard");
  });

  it("requires background approvals and keyboard authority from Build's artifact", () => {
    const workflow = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"));
    const build = workflow.jobs.compile;
    const background = workflow.jobs["background-ui"];
    expect(background?.needs).toEqual(["build", "compile"]);
    expect(background.if).toBe("needs.build.outputs.background_ui == 'true'");
    expect(background["runs-on"]).toBe(build["runs-on"]);
    expect(background["runs-on"]).toBe("ubuntu-24.04-arm");
    expect(background["continue-on-error"]).toBeUndefined();
    expect(background.env).toEqual(build.env);
    expect(background.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ uses: "./ave/.github/actions/setup-bun", with: { "bun-version-file": "ave/.bun-version" } }),
      expect.objectContaining({ run: "bun install --frozen-lockfile" }),
      expect.objectContaining({ run: "node scripts/fetch-uv.mjs" }),
      expect.objectContaining({ uses: expect.stringMatching(/^actions\/setup-python@/), with: { "python-version": "3.12" } }),
    ]));

    const upload = build.steps.find((entry: { with?: { name?: string } }) => entry.with?.name === "ci-build");
    expect(upload.with.path).toBe("ave/dist");
    expect(background.steps[0].uses).toBe(build.steps[0].uses);
    expect(background.steps[0].with).toMatchObject({
      path: "ave",
      ref: "$" + "{{ github.sha }}",
      "persist-credentials": false,
    });
    const download = background.steps.find((entry: { uses?: string }) => entry.uses?.startsWith("actions/download-artifact@"));
    expect(download?.with).toEqual({ name: "ci-build", path: "ave/dist" });

    const runtime = background.steps.find((entry: { name?: string }) => entry.name === "Install background UI runtime dependencies");
    expect(runtime.with.packages).toBe("xvfb xauth libgtk-3-0t64 libnss3 libasound2t64 libgbm1");
    const step = background.steps.find((entry: { name?: string }) => entry.name === "Verify background approvals and keyboard authority");
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    expect(step["timeout-minutes"]).toBe(5);
    expect(step["working-directory"]).toBe("ave");
    expect(step.env.AVE_E2E_OS_FOCUS).toBe("0");
    expect(step.env.PLAYWRIGHT_JSON_OUTPUT_NAME).toBe("$" + "{{ github.workspace }}/ave/test-results/background/results.json");
    expect(step.run).toContain('mktemp -d "$RUNNER_TEMP/background-ui-home.XXXXXX"');
    expect(step.run).toContain('export HOME="$task_home" AVE_HOME="$task_home/.ave" TMPDIR="$task_home/tmp"');
    expect(step.run).toContain("xvfb-run -a -s '-screen 0 1600x1000x24' bun run test:ui-e2e ui/approval-dialog.spec.ts ui/background-focus.spec.ts --retries=0 --reporter=list,json --output=test-results/background/cases");
    expect(step.run).toContain("GITHUB_STEP_SUMMARY");
    expect(background.steps.indexOf(download)).toBeLessThan(background.steps.indexOf(step));

    const evidence = background.steps.at(-1);
    expect(evidence).toMatchObject({
      name: "Upload background UI evidence",
      if: "always()",
      uses: expect.stringMatching(/^actions\/upload-artifact@/),
      with: {
        name: "background-ui-results",
        path: "ave/test-results/background",
        "if-no-files-found": "error",
        "retention-days": 7,
      },
    });
  });

});
