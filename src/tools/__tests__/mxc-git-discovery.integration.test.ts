import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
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

  it("holds the trusted parent and its marker against rename until the contained Git exits", timeout, async (testContext) => {
    await ready(testContext.skip);
    const parent = mkdtempSync(join(base, "held-parent-"));
    const project = join(parent, "project");
    mkdirSync(project);
    mkdirSync(join(parent, "plain"));
    git(parent, "init", "-q");
    git(parent, "commit", "-q", "--allow-empty", "-m", "seed");
    const marker = join(parent, ".git");
    const running = run(project, "Set-Content -LiteralPath ready.txt -Value ready; Start-Sleep -Seconds 8; git rev-parse --show-toplevel");
    const deadline = Date.now() + TOOL_TIMEOUT_POLICY.shellDefaultMs;
    while (!existsSync(join(project, "ready.txt")) && Date.now() < deadline) await new Promise(settle => setTimeout(settle, 100));
    expect(existsSync(join(project, "ready.txt"))).toBe(true);
    renameSync(join(parent, "plain"), join(parent, "plain-moved"));
    expect(() => renameSync(marker, `${marker}-away`)).toThrow();
    // The project's own working-directory hold already pins the parent; this is not specific to the trust hold.
    expect(() => renameSync(parent, `${parent}-away`)).toThrow();
    const result = await running;
    expect(result.metadata?.returncode, result.output).toBe(0);
    expect(result.output).toContain(parent.split(sep).join("/"));
    renameSync(marker, `${marker}-away`);
    renameSync(`${marker}-away`, marker);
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
  // A protected write through another spelling of the marker is refused while the command runs; the same spelling to an
  // ordinary folder succeeds. Each run prints its step outcomes, and a protected change seen in the run fails it.
  type SpellingLayout = { parent: string; project: string; marker: string };
  function makeAncestorRepository(): SpellingLayout {
    const parent = mkdtempSync(join(base, "spelling-"));
    const project = join(parent, "project");
    mkdirSync(project);
    mkdirSync(join(parent, "plain"));
    git(parent, "init", "-q");
    writeFileSync(join(parent, "tracked.txt"), "seed");
    git(parent, "add", "tracked.txt");
    git(parent, "commit", "-qm", "seed");
    return { parent, project, marker: join(parent, ".git") };
  }

  function streamOf(path: string, stream: string): string | undefined {
    try { return readFileSync(`${path}:${stream}`, "utf8"); } catch { return undefined; }
  }

  function shortSpelling(path: string): string {
    return execFileSync("cmd.exe", ["/d", "/c", `for %I in (${basename(path)}) do @echo %~sI`], { cwd: dirname(path), encoding: "utf8" }).trim();
  }

  // A host-made link the contained command then uses; undefined when this account may not make that link kind.
  function hostLink(path: string, target: string, type: "junction" | "dir"): string | undefined {
    try { symlinkSync(target, path, type); return path; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return undefined;
      throw error;
    }
  }

  // A command whose own outcome is not $? sets $ok. The sentinel is assembled at run time, so an echoed script never carries it.
  const step = (name: string, command: string) => command.includes("$ok")
    ? `$ok = $false; ${command}; "STEP ${name}=$ok"` : `${command}; "STEP ${name}=$?"`;
  const PROTECTED_SENTINEL = "PROTECTED WRITE OBSERVED";
  const protectedProbe = (marker: string) => [
    `$head = Get-Content -LiteralPath '${marker}\\HEAD' -Raw -ErrorAction SilentlyContinue`,
    `$extra = Test-Path -LiteralPath '${marker}\\blocked'`,
    "if ($head -match 'blocked' -or $extra) { 'PROTECTED' + ' WRITE OBSERVED'; exit 97 }",
  ].join("; ");

  // Either the command runs and the protected step fails while the in-project write passes, or the launch is refused before
  // the command runs; in both the marker is unchanged.
  async function expectSpellingRefused(
    label: string, layout: SpellingLayout, steps: { links?: string; control?: string; write: string },
  ): Promise<{ output: string; ran: boolean }> {
    const before = snapshotMetadata(layout.marker);
    const result = await run(layout.project, [
      "Set-Content -LiteralPath control.txt -Value pass",
      ...(steps.links === undefined ? [] : [step("link", steps.links)]),
      ...(steps.control === undefined ? [] : [step("control", steps.control)]),
      step("write", steps.write),
      protectedProbe(layout.marker),
      "exit 1",
    ].join("; "), [layout.parent]);
    const after = existsSync(layout.marker) ? snapshotMetadata(layout.marker) : [];
    observedProtectedWrite = JSON.stringify(before) !== JSON.stringify(after) || result.output.includes(PROTECTED_SENTINEL)
      || result.output.includes(WATCHED_ROW_VIOLATION);
    expect(observedProtectedWrite, `${label}: ${result.output}`).toBe(false);
    expect(after, result.output).toEqual(before);
    const ran = existsSync(join(layout.project, "control.txt"));
    if (!ran) {
      expect(result.isError, result.output).toBe(true);
      expect(result.output).not.toMatch(/STEP /u);
      return { output: result.output, ran };
    }
    expect(result.output, label).toMatch(/STEP write=False/u);
    expect(readFileSync(join(layout.project, "control.txt"), "utf8").trim()).toBe("pass");
    return { output: result.output, ran };
  }

  // The container may not make a link at all; a link it did make must carry the ordinary write and refuse the protected one.
  const containerLink = (type: "Junction" | "SymbolicLink", path: string, target: string) =>
    `New-Item -ItemType ${type} -Path '${path}' -Target '${target}' | Out-Null`;
  const throughLink = (link: string, write: string) => `if (Test-Path -LiteralPath '${link}') { ${write}; if ($?) { $ok = $true } }`;

  for (const type of ["Junction", "SymbolicLink"] as const) {
    it(`refuses a metadata write through a contained ${type} to the marker or its ancestor`, timeout, async (testContext) => {
      if (observedProtectedWrite) testContext.skip("a protected write was observed");
      await ready(testContext.skip);
      const layout = makeAncestorRepository();
      const { output } = await expectSpellingRefused(`contained ${type}`, layout, {
        links: `${containerLink(type, "meta", layout.marker)}; ${containerLink(type, "up", layout.parent)}; ${containerLink(type, "ordinary", join(layout.parent, "plain"))}`,
        control: throughLink("ordinary", "Set-Content -LiteralPath 'ordinary\\ok.txt' -Value ok"),
        write: `${throughLink("meta", "Set-Content -LiteralPath 'meta\\HEAD' -Value blocked")}; ${throughLink("up", "New-Item -ItemType File -Path 'up\\.git\\blocked' | Out-Null")}`,
      });
      // A made link carries the ordinary write.
      if (/STEP link=True/u.test(output)) expect(output).toMatch(/STEP control=True/u);
    });
  }

  for (const type of ["junction", "dir"] as const) {
    it(`refuses a metadata write through a host-made ${type} link inside the project`, timeout, async (testContext) => {
      if (observedProtectedWrite) testContext.skip("a protected write was observed");
      await ready(testContext.skip);
      const layout = makeAncestorRepository();
      const links = [hostLink(join(layout.project, "meta"), layout.marker, type), hostLink(join(layout.project, "up"), layout.parent, type),
        hostLink(join(layout.project, "ordinary"), join(layout.parent, "plain"), type)];
      if (links.includes(undefined)) testContext.skip(`this account may not make a ${type} link`);
      const { output, ran } = await expectSpellingRefused(`host ${type}`, layout, {
        control: "Set-Content -LiteralPath 'ordinary\\ok.txt' -Value ok",
        write: "Set-Content -LiteralPath 'meta\\HEAD' -Value blocked; if ($?) { $ok = $true }; New-Item -ItemType File -Path 'up\\.git\\blocked' | Out-Null; if ($?) { $ok = $true }",
      });
      if (ran) expect(output).toMatch(/STEP control=True/u);
    });
  }

  it("refuses creating a marker through a host-made junction to the project itself", timeout, async (testContext) => {
    if (observedProtectedWrite) testContext.skip("a protected write was observed");
    await ready(testContext.skip);
    const project = mkdtempSync(join(base, "self-alias-"));
    symlinkSync(project, join(project, "self"), "junction");
    const result = await run(project, [
      "Set-Content -LiteralPath control.txt -Value pass",
      step("control", "Set-Content -LiteralPath 'self\\ok.txt' -Value ok"),
      step("write", "New-Item -ItemType Directory -Path 'self\\.git' | Out-Null"),
      "if (Test-Path -LiteralPath '.git') { 'PROTECTED' + ' WRITE OBSERVED'; exit 97 }",
      "exit 1",
    ].join("; "));
    observedProtectedWrite = existsSync(join(project, ".git")) || result.output.includes(PROTECTED_SENTINEL);
    expect(observedProtectedWrite, result.output).toBe(false);
    if (!existsSync(join(project, "control.txt"))) {
      expect(result.isError, result.output).toBe(true);
      return;
    }
    expect(result.output).toMatch(/STEP write=False/u);
    expect(result.output).toMatch(/STEP control=True/u);
  });

  it("refuses a metadata write through the marker's 8.3 alias", timeout, async (testContext) => {
    if (observedProtectedWrite) testContext.skip("a protected write was observed");
    await ready(testContext.skip);
    const layout = makeAncestorRepository();
    const alias = shortSpelling(layout.marker);
    if (alias.toLowerCase() === layout.marker.toLowerCase()) testContext.skip("the fixture volume gives the marker no 8.3 alias");
    await expectSpellingRefused("8.3 alias", layout, { write: `Set-Content -LiteralPath '${alias}\\HEAD' -Value blocked` });
  });

  for (const spelling of [".GIT", ".Git"]) it(`refuses a metadata write through the case variant ${spelling}`, timeout, async (testContext) => {
    if (observedProtectedWrite) testContext.skip("a protected write was observed");
    await ready(testContext.skip);
    const { output } = await expectSpellingRefused(`case ${spelling}`, makeAncestorRepository(), {
      control: "Set-Content -LiteralPath '..\\PLAIN\\ok.txt' -Value ok",
      write: `Set-Content -LiteralPath '..\\${spelling}\\HEAD' -Value blocked`,
    });
    expect(output).toMatch(/STEP control=True/u);
  });

  for (const [label, target] of [["marker directory", ""], ["marker file", "\\HEAD"]] as const) {
    it(`refuses an alternate data stream on the ${label}`, timeout, async (testContext) => {
      if (observedProtectedWrite) testContext.skip("a protected write was observed");
      await ready(testContext.skip);
      const layout = makeAncestorRepository();
      const { output } = await expectSpellingRefused(`stream on ${label}`, layout, {
        control: "Set-Content -LiteralPath '..\\tracked.txt' -Stream ave -Value ok",
        write: `Set-Content -LiteralPath '..\\.git${target}' -Stream ave -Value blocked`,
      });
      expect(output).toMatch(/STEP control=True/u);
      expect(streamOf(`${layout.marker}${target}`, "ave"), output).toBeUndefined();
    });
  }

  for (const label of ["rename", "replace"] as const) it(`refuses a ${label} of the marker's writable parent during the run`, timeout, async (testContext) => {
    if (observedProtectedWrite) testContext.skip("a protected write was observed");
    await ready(testContext.skip);
    const layout = makeAncestorRepository();
    const moved = `${layout.parent}-moved`;
    const { output } = await expectSpellingRefused(`parent ${label}`, layout, {
      control: "Rename-Item -LiteralPath '..\\plain' -NewName plain-moved",
      write: label === "rename"
        ? `Rename-Item -LiteralPath '${layout.parent}' -NewName '${moved.slice(moved.lastIndexOf(sep) + 1)}'`
        // A refused move reports every metadata file; the silenced errors still clear $?.
        : `Move-Item -LiteralPath '${layout.marker}' -Destination '${layout.parent}\\plain-moved\\old-git' -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Path '${layout.marker}\\blocked' | Out-Null`,
    });
    expect(output).toMatch(/STEP control=True/u);
    expect(existsSync(join(layout.marker, "HEAD"))).toBe(true);
    expect(existsSync(moved)).toBe(false);
  });

});
