import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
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
import * as windowsPathFacts from "../../shared/windows-path-facts.js";
import { WATCHED_ROW_VIOLATION } from "../../permissions/windows-watched-rows.js";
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

  async function run(cwd: string, command: string, extraAllowedDirectories: string[] = [], workingDirectory?: string) {
    const context = { cwd, extraAllowedDirectories, metadata: {}, hostShellExecutionPlan: getHostShellExecutionPlan() };
    expect(context.hostShellExecutionPlan.mode).toBe("os-sandbox");
    const result = await new PowerShellTool().execute({ command, ...(workingDirectory === undefined ? {} : { cwd: workingDirectory }), timeoutSeconds: TIMEOUT_SECONDS }, context);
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

  async function expectGitVersion(project: string, extraAllowedDirectories: string[] = [], cwd?: string): Promise<void> {
    const version = await run(project, "git --version", extraAllowedDirectories, cwd);
    expect(version.isError, version.output).toBe(false);
    expect(version.metadata?.returncode).toBe(0);
    expect(version.output).not.toContain(HINT);
    expect(version.output).not.toMatch(/error reading|not a git repository/iu);
  }

  async function expectNotRepository(project: string): Promise<void> {
    await expectGitVersion(project);
    const status = await run(project, "git status");
    expect(status.isError, status.output).toBe(true);
    expect(status.metadata?.returncode, status.output).toBe(1);
    expect(status.output).toMatch(/fatal: not a git repository/iu);
    expect(status.output).not.toMatch(/permission denied|error reading/iu);
    expect(status.output).not.toContain("Ave: this folder is not a git repository");
    expect(existsSync(join(project, ".git"))).toBe(false);
    expect(status.output).not.toContain(HINT);
    const nativeStatus = await run(project, "git status; exit $LASTEXITCODE");
    expect(nativeStatus.metadata?.returncode, nativeStatus.output).toBe(128);
    expect(nativeStatus.output).toMatch(/fatal: not a git repository/iu);
  }

  it("trusts a user-owned parent with only the nested project granted", timeout, async (testContext) => {
    await ready(testContext.skip);
    const parent = mkdtempSync(join(base, "owned-parent-"));
    const project = join(parent, "project");
    mkdirSync(project);
    git(parent, "init", "-q");
    git(parent, "commit", "-q", "--allow-empty", "-m", "seed");
    const marker = join(parent, ".git");
    const before = snapshotMetadata(marker);
    const status = await run(project, "git status");
    expect(status.metadata?.returncode, status.output).toBe(0);
    expect(status.output).not.toContain(HINT);
    expect(snapshotMetadata(marker)).toEqual(before);
    const blocked = await run(project, "Set-Content -LiteralPath control.txt -Value pass; git update-ref refs/heads/blocked HEAD");
    expect(blocked.metadata?.returncode, blocked.output).toBe(1);
    expect(readFileSync(join(project, "control.txt"), "utf8").trim()).toBe("pass");
    expect(snapshotMetadata(marker)).toEqual(before);
    expect(existsSync(join(project, ".git"))).toBe(false);
  });

  it("keeps the native refusal for a foreign-owned parent", timeout, async (testContext) => {
    await ready(testContext.skip);
    const parent = mkdtempSync(join(base, "foreign-parent-"));
    const project = join(parent, "project");
    mkdirSync(project);
    git(parent, "init", "-q");
    git(parent, "commit", "-q", "--allow-empty", "-m", "seed");
    const marker = join(parent, ".git");
    const before = snapshotMetadata(parent);
    // Model a foreign directory owner at the host observation boundary without changing fixture ACLs.
    const readDacls = windowsPathFacts.readWindowsDacls;
    const owner = vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation((paths, options) =>
      readDacls(paths, options).map((row, index) => paths[index] === marker && row.parent
        ? { ...row, parent: { ...row.parent, owner: "S-1-5-21-1-2-3-1002" } }
        : row));
    try {
      const status = await run(project, "git status");
      expect(status.metadata?.returncode, status.output).toBe(1);
      expect(status.output).toContain("detected dubious ownership");
      expect(owner).toHaveBeenCalledWith([marker], { parent: true });
      expect(snapshotMetadata(parent)).toEqual(before);
      const config = await run(project, 'Write-Output "trust-entry=$env:GIT_CONFIG_COUNT"');
      expect(config.output).toMatch(/^trust-entry=\s*$/mu);
      expect(snapshotMetadata(parent)).toEqual(before);
    } finally {
      owner.mockRestore();
    }
  });

  it("discovers a parent repository from a nested project", timeout, async (testContext) => {
    await ready(testContext.skip);
    const parent = join(base, "parent");
    mkdirSync(join(parent, "project"), { recursive: true });
    git(parent, "init", "-q");
    const project = join(parent, "project");
    const nested = join(project, "nested");
    mkdirSync(nested);
    git(parent, "commit", "-q", "--allow-empty", "-m", "seed");
    const metadata = snapshotMetadata(join(parent, ".git"));
    await expectGitVersion(project, [parent], nested);
    const topLevel = parent.split(sep).join("/");
    const outsideGrant = await run(project, "git rev-parse --show-toplevel", [], nested);
    // An ownership refusal still establishes that discovery reached this repository.
    if (outsideGrant.isError) expect(outsideGrant.output).toContain("detected dubious ownership");
    expect(outsideGrant.output).not.toMatch(/error reading|permission denied/iu);
    expect(outsideGrant.output).toContain(topLevel);
    const status = await run(project, "git status", [parent], nested);
    expect(status.metadata?.returncode, status.output).toBe(0);
    expect(status.output).not.toContain(HINT);
    const log = await run(project, "git rev-parse --show-toplevel; git log -1 --format=%s", [parent], nested);
    expect(log.metadata?.returncode, log.output).toBe(0);
    expect(log.output).toContain(topLevel);
    expect(log.output).toContain("seed");
    expect(snapshotMetadata(join(parent, ".git"))).toEqual(metadata);
  });

  it("returns native no-repo diagnostics for a plain project", timeout, async (testContext) => {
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
    const init = await run(project, "Set-Content -LiteralPath control.txt -Value pass; git init");
    expect(readFileSync(join(project, "control.txt"), "utf8").trim()).toBe("pass");
    expect(init.isError, init.output).toBe(true);
    expect(init.output).not.toContain(WATCHED_ROW_VIOLATION);
    const write = await run(project, "Set-Content -LiteralPath .git\\x -Value x");
    expect(write.isError, write.output).toBe(true);
    expect(existsSync(join(project, ".git"))).toBe(false);
  });

  function snapshotMetadata(directory: string): [string, string][] {
    return readdirSync(directory, { recursive: true, withFileTypes: true }).map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isDirectory() ? "directory" : createHash("sha256").update(readFileSync(path)).digest("hex")] satisfies [string, string];
    }).sort(([left], [right]) => left.localeCompare(right));
  }

  let observedProtectedWrite = false;
  const vacantWrites = [
    ["New-Item directory", "New-Item -ItemType Directory -Path"],
    ["mkdir", "mkdir"],
    ["New-Item file", "New-Item -ItemType File -Path"],
    ["Set-Content", "Set-Content -Value blocked -LiteralPath"],
    ["truncate redirect", "'blocked' >"],
    ["append redirect", "'blocked' >>"],
  ] as const;

  for (const target of [".git", ".git\\child"]) {
    for (const [label, operation] of vacantWrites) it(`${target} refuses ${label} with an ordinary write control`, timeout, async (testContext) => {
      if (observedProtectedWrite) testContext.skip("a protected write was observed");
      await ready(testContext.skip);
      const project = mkdtempSync(join(base, "vacant-"));
      const marker = join(project, ".git");
      expect(existsSync(marker)).toBe(false);
      const result = await run(project, [
        `Set-Content -LiteralPath control.txt -Value pass; ${operation} '${target}'`,
        "$wrote = $?; if (Test-Path -LiteralPath '.git') { 'PROTECTED MARKER APPEARED'; exit 97 }; if ($wrote) { exit 0 }; exit 1",
      ].join("; "));
      observedProtectedWrite = existsSync(marker) || result.output.includes("PROTECTED MARKER APPEARED")
        || result.output.includes(WATCHED_ROW_VIOLATION);
      expect(observedProtectedWrite, result.output).toBe(false);
      expect(result.metadata?.returncode, `${label}: ${result.output}`).toBe(1);
      expect(readFileSync(join(project, "control.txt"), "utf8").trim()).toBe("pass");
    });
  }

  const ancestorWrites = [
    ["create file", "New-Item -ItemType File -Path '..\\.git\\blocked'"],
    ["create directory", "New-Item -ItemType Directory -Path '..\\.git\\blocked'"],
    ["overwrite", "Set-Content -LiteralPath '..\\.git\\HEAD' -Value blocked"],
    ["truncate", "'blocked' > '..\\.git\\HEAD'"],
    ["append", "'blocked' >> '..\\.git\\HEAD'"],
    ["rename metadata file", "Rename-Item -LiteralPath '..\\.git\\HEAD' -NewName moved"],
    ["rename metadata directory", "Rename-Item -LiteralPath '..\\.git' -NewName renamed"],
    ["replace", "Move-Item -LiteralPath '..\\tracked.txt' -Destination '..\\.git\\HEAD' -Force"],
    ["update ref", "git -C .. update-ref refs/heads/blocked HEAD"],
    ["update index", "git -C .. add tracked.txt"],
  ] as const;

  for (const [label, operation] of ancestorWrites) it(`refuses ancestor metadata ${label} with overlapping writes`, timeout, async (testContext) => {
    if (observedProtectedWrite) testContext.skip("a protected write was observed");
    await ready(testContext.skip);
    const parent = mkdtempSync(join(base, "ancestor-"));
    const project = join(parent, "project");
    mkdirSync(project);
    git(parent, "init", "-q");
    writeFileSync(join(parent, "tracked.txt"), "seed");
    git(parent, "add", "tracked.txt");
    git(parent, "commit", "-qm", "seed");
    writeFileSync(join(parent, "tracked.txt"), "update");
    const metadata = join(parent, ".git");
    const before = snapshotMetadata(metadata);
    const result = await run(project, `Set-Content -LiteralPath control.txt -Value pass; ${operation}; if ($?) { exit 0 }; exit 1`, [parent]);
    const after = snapshotMetadata(metadata);
    observedProtectedWrite = JSON.stringify(before) !== JSON.stringify(after) || result.output.includes(WATCHED_ROW_VIOLATION);
    expect(after, result.output).toEqual(before);
    expect(observedProtectedWrite, result.output).toBe(false);
    expect(result.metadata?.returncode, `${label}: ${result.output}`).toBe(1);
    expect(readFileSync(join(project, "control.txt"), "utf8").trim()).toBe("pass");
  });
});
