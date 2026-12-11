import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, type TestContext, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { PowerShellTool } from "../shell-tools.js";

const TIMEOUT_SECONDS = TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000;
const HINT = "`.git` metadata is protected";

describe.runIf(process.platform === "win32")("contained git discovery", () => {
  let base: string;
  let previousLocale: ReturnType<typeof getLocale>;

  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", ...args], { cwd, stdio: "ignore", env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "empty.gitconfig") } });

  async function run(cwd: string, command: string) {
    const context = { cwd, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: getHostShellExecutionPlan() };
    expect(context.hostShellExecutionPlan.mode).toBe("os-sandbox");
    const result = await new PowerShellTool().execute({ command, timeoutSeconds: TIMEOUT_SECONDS }, context);
    expect(result.metadata?.sandboxed, result.output).toBe(true);
    return result;
  }

  let started: Promise<void> | undefined;
  async function ready(skip: TestContext["skip"]): Promise<void> {
    started ??= (async () => {
      const capability = await requireMxcCapability(skip);
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
      establishMxcRuntimeRoot();
      establishMxcSandboxHomesParent();
      await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
      const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false,
        mxc: { state: "available" }, windowsBuild: capability.windowsBuild });
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setShellSandboxRequestedAtBoot(true);
    })();
    await started;
  }

  beforeAll(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    base = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-git-discovery-")));
    writeFileSync(join(base, "empty.gitconfig"), "");
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await resetOsSandbox();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    __resetWindowsSandboxSubstrateForTest();
    await cleanupTmpDir(base);
  });

  beforeEach(() => {
    previousLocale = getLocale();
    setLocale("en");
    return () => { setLocale(previousLocale); };
  });

  const timeout = { timeout: 4 * TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs };

  it("reads an existing repository without an alternates warning and still commits", timeout, async (testContext) => {
    await ready(testContext.skip);
    const repo = join(base, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "seed");
    const status = await run(repo, "git status");
    expect(status.isError, status.output).toBe(false);
    expect(status.output).not.toMatch(/alternates/iu);
    expect(status.output).not.toContain(HINT);
    writeFileSync(join(repo, "notes.txt"), "notes\n");
    const commit = await run(repo,
      "git add notes.txt; git -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -q -m contained; git log -1 --format=%s");
    expect(commit.isError, commit.output).toBe(false);
    expect(commit.output).toContain("contained");
  });

  it("refuses planting an alternates file and keeps objects\\info writable", timeout, async (testContext) => {
    await ready(testContext.skip);
    const repo = join(base, "planted");
    mkdirSync(repo);
    git(repo, "init", "-q");
    const planted = await run(repo, "Set-Content -LiteralPath .git\\objects\\info\\alternates -Value C:\\elsewhere");
    expect(planted.isError, planted.output).toBe(true);
    expect(existsSync(join(repo, ".git", "objects", "info", "alternates"))).toBe(false);
    const renamed = await run(repo, "Set-Content -LiteralPath .git\\objects\\info\\stage -Value x; Rename-Item -LiteralPath .git\\objects\\info\\stage -NewName http-alternates");
    expect(renamed.isError, renamed.output).toBe(true);
    expect(existsSync(join(repo, ".git", "objects", "info", "http-alternates"))).toBe(false);
    const packs = await run(repo, "Set-Content -LiteralPath .git\\objects\\info\\packs -Value P");
    expect(packs.isError, packs.output).toBe(false);
    expect(existsSync(join(repo, ".git", "objects", "info", "packs"))).toBe(true);
  });

  async function expectNotRepository(project: string): Promise<void> {
    const version = await run(project, "git --version");
    expect(version.isError, version.output).toBe(false);
    const status = await run(project, "git status");
    expect(status.isError, status.output).toBe(true);
    expect(status.output).toMatch(/^fatal: error reading '[^']+[\\/]\.git'$/mu);
    expect(status.output).toContain("Ave: this folder is not a git repository");
    expect(status.output).not.toContain(HINT);
  }

  it("notes a project with no repository nested under a parent repository", timeout, async (testContext) => {
    await ready(testContext.skip);
    const parent = join(base, "parent");
    mkdirSync(join(parent, "project"), { recursive: true });
    git(parent, "init", "-q");
    await expectNotRepository(join(parent, "project"));
  });

  it("notes a plain project with no repository", timeout, async (testContext) => {
    await ready(testContext.skip);
    let nested = true;
    try { git(base, "rev-parse", "--git-dir"); } catch { nested = false; }
    if (nested) testContext.skip("the temp root is inside a repository");
    const project = join(base, "plain");
    mkdirSync(project);
    await expectNotRepository(project);
  });

  it("refuses creating a repository or writing .git in a project with none", timeout, async (testContext) => {
    await ready(testContext.skip);
    const project = join(base, "fresh");
    mkdirSync(project);
    const init = await run(project, "git init");
    expect(init.isError, init.output).toBe(true);
    const write = await run(project, "Set-Content -LiteralPath .git\\x -Value x");
    expect(write.isError, write.output).toBe(true);
    expect(existsSync(join(project, ".git"))).toBe(false);
  });
});
