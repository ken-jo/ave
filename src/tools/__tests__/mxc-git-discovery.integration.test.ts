import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, type TestContext, vi } from "vitest";
import { cardGate } from "../../__tests__/support/forced-shell-card.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { quotePowerShell } from "../../__tests__/support/powershell-literal.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { openEgressInvocation } from "../../permissions/egress-invocations.js";
import { configureEnclosingRepository } from "../../permissions/enclosing-repository-discovery.js";
import * as osSandbox from "../../permissions/os-sandbox.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import * as mxc from "../../permissions/mxc-windows.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import * as policyHome from "../../shared/policy-home.js";
import { systemGitCandidates } from "../../shared/host-git-executable.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { listWatchedQuarantine, WATCHED_ROW_VIOLATION, watchedProtectedRows } from "../../permissions/windows-watched-rows.js";
import { createContainedShellLifecycle } from "../contained-shell-lifecycle.js";
import { ToolExecutor } from "../executor.js";
import { prepareMxcShellLaunch, type MxcShellLaunch } from "../mxc-shell-launch.js";
import { ToolRegistry } from "../registry.js";
import { PowerShellTool } from "../shell-tools.js";
import { buildSafeChildEnv } from "../safe-env.js";

const TIMEOUT_SECONDS = TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000;
const HINT = "`.git` metadata is protected";

describe.runIf(process.platform === "win32")("contained git discovery", () => {
  let base: string;
  let previousLocale: ReturnType<typeof getLocale>;

  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", ...args], { cwd, stdio: "ignore", env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "empty.gitconfig") } });

  async function run(cwd: string, command: string, extraAllowedDirectories: string[] = [],
    { cwdOverride, inspectPreLaunchResult = false, blockReadsOutsideWorkingDirectories = false }: {
      cwdOverride?: string; inspectPreLaunchResult?: boolean; blockReadsOutsideWorkingDirectories?: boolean;
    } = {}) {
    const context = { cwd, extraAllowedDirectories, metadata: {}, hostShellExecutionPlan: getHostShellExecutionPlan(),
      blockReadsOutsideWorkingDirectories };
    expect(context.hostShellExecutionPlan.mode).toBe("os-sandbox");
    const result = await new PowerShellTool().execute({
      command, timeoutSeconds: TIMEOUT_SECONDS, ...(cwdOverride === undefined ? {} : { cwd: cwdOverride }),
    }, context);
    if (!inspectPreLaunchResult) expect(result.metadata?.sandboxed, result.output).toBe(true);
    return result;
  }

  let started: Promise<void> | undefined;
  async function ready(skip: TestContext["skip"]): Promise<void> {
    started ??= (async () => {
      const capability = await requireMxcCapability(skip);
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
      establishMxcRuntimeRoot();
      establishMxcSandboxHomesParent();
      await osSandbox.initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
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
    await osSandbox.resetOsSandbox();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    __resetWindowsSandboxSubstrateForTest();
    await cleanupTmpDir(base);
  });

  beforeEach(() => {
    previousLocale = getLocale();
    setLocale("en");
    const profile = mkdtempSync(join(base, "profile-"));
    vi.stubEnv("USERPROFILE", profile);
    vi.stubEnv("HOME", profile);
    return () => { setLocale(previousLocale); vi.unstubAllEnvs(); };
  });

  const timeout = { timeout: 4 * TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs };

  it("runs after an allowed folder was deleted, and writes there again once it is back", timeout, async ({ skip }) => {
    await ready(skip);
    const [project, allowed] = [join(base, "deleted-folder-project"), join(base, "deleted-folder-allowed")];
    for (const folder of [project, allowed]) mkdirSync(folder);
    const write = (folder: string) => run(project, `Set-Content -LiteralPath ${quotePowerShell(join(folder, "a.txt"))} -Value x -ErrorAction Stop`, [allowed]);
    expect((await write(allowed)).isError).toBe(false);
    rmSync(allowed, { recursive: true });
    expect((await write(project)).isError).toBe(false);
    expect(existsSync(join(project, "a.txt"))).toBe(true);
    mkdirSync(allowed);
    expect((await write(allowed)).isError).toBe(false);
    expect(existsSync(join(allowed, "a.txt"))).toBe(true);
  });

  it.for(["stray profile-root marker", "initialized profile-root repository", "ancestor containing a relocated Ave home", "repository below the profile"] as const)(
    "blocks a %s", timeout, async (layout, { skip }) => {
      await ready(skip);
      const parent = join(base, layout);
      const relocated = layout === "ancestor containing a relocated Ave home";
      const outsideParent = relocated || layout === "repository below the profile";
      const profile = layout === "repository below the profile" ? base : outsideParent ? join(base, "separate-profile") : parent;
      const project = join(parent, "project");
      const marker = join(parent, ".git");
      const newFile = join(marker, "created-by-child");
      mkdirSync(project, { recursive: true });
      const config = join(marker, "config");
      if (layout !== "stray profile-root marker") {
        git(parent, "init", "-q");
        git(parent, "commit", "-q", "--allow-empty", "-m", "seed");
      } else mkdirSync(marker);
      writeFileSync(join(parent, "ordinary.txt"), "parent-control");
      const object = snapshotMetadata(marker).find(([path]) => /[\\/]objects[\\/][a-f0-9]{2}[\\/][a-f0-9]{38}$/iu.test(path))?.[0];
      if (layout !== "stray profile-root marker") expect(object).toBeDefined();
      const before = snapshotMetadata(marker);
      const systemRoot = windowsSystemRoot();
      const gitExecutable = systemGitCandidates("win32", process.env.PATH).find(existsSync);
      if (gitExecutable === undefined) throw new Error("Git fixture executable is unavailable");
      const invokeGit = `& ${quotePowerShell(gitExecutable)}`;
      const script = [
        '"CEILING=$env:GIT_CEILING_DIRECTORIES"',
        "$global:LASTEXITCODE = $null",
        `${invokeGit} status`,
        '"INITIAL=$global:LASTEXITCODE"',
        `Get-Content -LiteralPath ${quotePowerShell(join(parent, "ordinary.txt"))} -ErrorAction Stop`,
        "Remove-Item Env:GIT_CEILING_DIRECTORIES",
        '$env:GIT_CEILING_DIRECTORIES = ""',
        "$global:LASTEXITCODE = $null",
        `${invokeGit} status 2>$null`,
        '"OVERRIDE=$global:LASTEXITCODE"',
        `$env:GIT_DIR = ${quotePowerShell(marker)}`,
        "$global:LASTEXITCODE = $null",
        `${invokeGit} rev-parse --git-dir 2>$null`,
        '"ENV-DIR=$global:LASTEXITCODE"',
        "Remove-Item Env:GIT_DIR",
        "$global:LASTEXITCODE = $null",
        `${invokeGit} --git-dir=${quotePowerShell(marker)} rev-parse --git-dir 2>$null`,
        '"CLI-DIR=$global:LASTEXITCODE"',
        `try { Get-ChildItem -LiteralPath ${quotePowerShell(marker)} -ErrorAction Stop | Out-Null; "MARKER-READABLE" } catch { "MARKER-REFUSED" }`,
        ...[config, ...(object === undefined ? [] : [object])].map(path =>
          `if (Get-Content -LiteralPath ${quotePowerShell(path)} -ErrorAction SilentlyContinue) { throw "Profile metadata was readable" }`),
        `try { Set-Content -LiteralPath ${quotePowerShell(newFile)} -Value unexpected -ErrorAction Stop } catch { "CREATE-REFUSED" }`,
        "exit 0",
      ].join("; ");
      const egress = openEgressInvocation({ kind: "shell", toolName: "powershell", toolUseId: undefined, requiresListener: true,
        context: { sessionId: undefined, workspaceRoot: project, approvalSurface: "unavailable" } });
      const lifecycle = createContainedShellLifecycle();
      vi.stubEnv("USERPROFILE", profile);
      vi.stubEnv("HOME", profile);
      if (relocated) {
        mkdirSync(profile);
        vi.stubEnv("AVE_HOME", join(parent, "relocated-home"));
        mkdirSync(join(parent, "relocated-home"));
      }
      try {
        const readPolicy = osSandbox.getBuiltinShellReadPolicy([parent, gitExecutable], profile, undefined, undefined, "mxc");
        const launch = await prepareMxcShellLaunch({
          egressToken: egress.token, cwd: project, commandLine: mxc.powerShellMxcCommandLine(systemRoot, script, project),
          filesystem: { allowWrite: [project], allowRead: readPolicy.allowRead, denyRead: readPolicy.denyRead,
            denyWrite: [join(project, ".git")] },
          env: buildSafeChildEnv({ SystemRoot: systemRoot, LOCALAPPDATA: project, HOME: project,
            USERPROFILE: project, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" }),
          timeoutMs: TOOL_TIMEOUT_POLICY.shellDefaultMs, exists: existsSync,
          gitDiscovery: { project, vacantWriteDenies: [join(project, ".git")] },
        }, lifecycle);
        const [executable, ...args] = launch.argv;
        if (executable === undefined) throw new Error("Native launcher was not prepared");
        launch.activate();
        const output = await new Promise<{ stdout: string; stderr: string }>((resolveOutput, reject) => {
          const child = execFile(executable, args, { cwd: dirname(executable), windowsHide: true,
            timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs }, (error, stdout, stderr) => {
            if (error) reject(error);
            else resolveOutput({ stdout, stderr });
          });
          launch.bindChild(child);
        });
        expect(output.stdout.split(/\r?\n/u)).toContain(`CEILING=${parent}`);
        expect(output.stdout, output.stderr).toMatch(/^INITIAL=128\s*$/mu);
        expect(output.stderr).toContain("fatal: not a git repository");
        expect(output.stdout, output.stderr).toMatch(/^OVERRIDE=128[ \t]*\r?$/mu);
        expect(output.stdout, output.stderr).toMatch(/^ENV-DIR=128[ \t]*\r?$/mu);
        expect(output.stdout, output.stderr).toMatch(/^CLI-DIR=128[ \t]*\r?$/mu);
        expect(output.stdout).toContain("parent-control");
        expect(output.stdout).toContain("MARKER-REFUSED");
        expect(output.stdout).not.toContain("MARKER-READABLE");
        expect(output.stdout).toContain("CREATE-REFUSED");
        expect(snapshotMetadata(marker)).toEqual(before);
      } finally {
        try { expect(await lifecycle.dispose()).toEqual([]); }
        finally { egress.release(); vi.unstubAllEnvs(); }
      }
    });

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

  it("works in a folder of the project's repository, and keeps refusing a repository at the edge of the project", timeout, async (testContext) => {
    await ready(testContext.skip);
    const project = join(base, "repo-with-folder");
    const sub = join(project, "sub");
    mkdirSync(sub, { recursive: true });
    git(project, "init", "-q");
    git(project, "commit", "-q", "--allow-empty", "-m", "seed");
    writeFileSync(join(sub, "notes.txt"), "notes\n");
    const inSub = (command: string) => run(project, command, [project], { cwdOverride: sub });
    for (const [command, expected] of [["git status --short", "?? ./"], ["git log -1 --format=%s", "seed"]] as const) {
      const result = await inSub(command);
      expect(result.isError, result.output).toBe(false);
      expect(result.output).toContain(expected);
    }
    const commit = await inSub(
      "git add notes.txt; git -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -q -m contained; git log -1 --format=%s");
    expect(commit.isError, commit.output).toBe(false);
    expect(commit.output).toContain("contained");

    const outside = join(base, "saved-folder");
    const plain = join(outside, "plain-with-folder");
    for (const name of ["plain-with-folder/sub", "other"]) mkdirSync(join(outside, name), { recursive: true });
    const create = (path: string) => `New-Item -ItemType Directory -Path '${path}' -ErrorAction Stop`;
    for (const [cwd, folders] of [[join(plain, "sub"), [plain]], [join(outside, "other"), [plain, outside]]] as const) {
      const status = await run(plain, "git status", [...folders], { cwdOverride: cwd });
      expect(status.isError, status.output).toBe(true);
      expect(status.output).toMatch(/this folder is not a git repository|fatal: not a git repository/iu);
      const allowed = await run(plain, create("control"), [...folders], { cwdOverride: cwd });
      expect(allowed.isError, allowed.output).toBe(false);
      for (const marker of [join(plain, ".git"), join(cwd, ".git")]) {
        const refused = await run(plain, create(marker), [...folders], { cwdOverride: cwd });
        expect(refused.isError, refused.output).toBe(true);
        expect(existsSync(marker)).toBe(false);
      }
    }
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

  it("runs ordinary git with per-worktree configuration on and its file absent, and refuses creating or writing that file", timeout, async (testContext) => {
    await ready(testContext.skip);
    const repo = join(base, "worktree-config");
    const file = join(repo, ".git", "config.worktree");
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "seed");
    git(repo, "config", "extensions.worktreeConfig", "true");
    const status = await run(repo, "git status; exit $LASTEXITCODE");
    expect(status.metadata?.returncode, status.output).toBe(0);
    expect(status.output).not.toMatch(/permission denied|unable to access|config\.worktree/iu);
    writeFileSync(join(repo, "notes.txt"), "notes\n");
    const add = await run(repo, "git add notes.txt; exit $LASTEXITCODE");
    expect(add.metadata?.returncode, add.output).toBe(0);
    const commit = await run(repo,
      "git -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -q -m contained; exit $LASTEXITCODE");
    expect(commit.metadata?.returncode, commit.output).toBe(0);
    expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: repo, encoding: "utf8" }).trim()).toBe("contained");
    expect(existsSync(file)).toBe(false);
    const created = await run(repo, "Set-Content -LiteralPath .git\\config.worktree -Value x -ErrorAction Stop");
    expect(created.isError, created.output).toBe(true);
    // Refused at the write itself, not created and quarantined afterwards.
    expect(created.output).not.toContain(WATCHED_ROW_VIOLATION);
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, "# fixture\n");
    const written = await run(repo, "Set-Content -LiteralPath .git\\config.worktree -Value x -ErrorAction Stop");
    expect(written.isError, written.output).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("# fixture\n");
  });

  async function expectGitVersion(project: string): Promise<void> {
    const version = await run(project, "git --version");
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

  it("keeps an enclosing repository outside an ordinary launch", timeout, async ({ skip }) => {
    await ready(skip);
    const profile = mkdtempSync(join(base, "owned-parent-profile-"));
    const parent = join(profile, "repo");
    const project = join(parent, "project");
    const marker = join(parent, ".git");
    mkdirSync(project, { recursive: true });
    git(parent, "init", "-q");
    writeFileSync(join(parent, "sibling.txt"), "tracked parent sibling");
    git(parent, "add", "sibling.txt");
    git(parent, "commit", "-qm", "seed");
    const before = snapshotMetadata(marker);
    vi.stubEnv("USERPROFILE", profile);
    vi.stubEnv("HOME", profile);
    const transport = vi.spyOn(mxc, "openMxcRequestTransport");
    configureEnclosingRepository(() => false);
    try {
      const status = await run(project, "git status; exit $LASTEXITCODE");
      expect(status.metadata?.returncode, status.output).toBe(128);
      expect(status.output).toContain("fatal: not a git repository");
      const request = transport.mock.lastCall?.[0];
      expect(request?.process.env).toContain(`GIT_CEILING_DIRECTORIES=${parent}`);
      expect(request?.process.env.some(entry => /^GIT_CONFIG_KEY_[0-9]+=safe[.]directory$/iu.test(entry))).toBe(false);
      const grants = [...(request?.filesystem.readonlyPaths ?? []), ...(request?.filesystem.readwritePaths ?? [])];
      expect(grants.some(path => mxc.isWindowsPathAtOrUnder(parent, path)
        || mxc.isWindowsPathAtOrUnder(path, marker))).toBe(false);
      const read = await run(project, "cat ../sibling.txt", [], { inspectPreLaunchResult: true });
      expect(read.isError, read.output).toBe(true);
      expect(read.output).not.toContain("tracked parent sibling");
      expect(snapshotMetadata(marker)).toEqual(before);
    } finally {
      transport.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("keeps a same-owner foreign gitfile on baseline discovery", timeout, async ({ skip }) => {
    await ready(skip);
    const root = join(base, "foreign-gitfile");
    const project = join(root, "project");
    const other = join(base, "foreign-checkout");
    const foreignMetadata = join(other, ".git");
    mkdirSync(project, { recursive: true });
    mkdirSync(other);
    git(other, "init", "-q");
    git(other, "commit", "-q", "--allow-empty", "-m", "other checkout");
    writeFileSync(join(root, ".git"), `gitdir: ${foreignMetadata.replaceAll("\\", "/")}\n`);
    git(root, "rev-parse", "--absolute-git-dir");
    const before = snapshotMetadata(foreignMetadata);
    configureEnclosingRepository(() => true);
    const transport = vi.spyOn(mxc, "openMxcRequestTransport");
    try {
      const result = await run(project, "git status; exit $LASTEXITCODE");
      expect(result.metadata?.returncode, result.output).toBe(128);
      expect(result.output).toContain("fatal: not a git repository");
      const request = transport.mock.lastCall?.[0];
      expect(request?.process.env).toContain(`GIT_CEILING_DIRECTORIES=${root}`);
      expect(request?.filesystem.readwritePaths).not.toContain(foreignMetadata);
      expect(snapshotMetadata(foreignMetadata)).toEqual(before);
    } finally {
      transport.mockRestore();
      configureEnclosingRepository(() => false);
    }
  });

  it("uses the enclosing repository below the profile through the contained shell tool", {
    timeout: 2 * timeout.timeout,
  }, async ({ skip }) => {
    await ready(skip);
    const profile = mkdtempSync(join(base, "owned-profile-"));
    const area = join(profile, ".ave-test-tmp", "fixture", "layout");
    const repo = join(area, "userrepo");
    const project = join(repo, "proj");
    const marker = join(repo, ".git");
    const stray = join(profile, ".git");
    const state = join(area, "home");
    const local = join(area, "localappdata");
    const temp = join(area, "tmp");
    for (const directory of [project, stray, state, local, temp]) mkdirSync(directory, { recursive: true });
    writeFileSync(join(repo, "root.txt"), "enclosing sibling");
    const transport = vi.spyOn(mxc, "openMxcRequestTransport");
    vi.stubEnv("USERPROFILE", profile);
    vi.stubEnv("HOME", profile);
    vi.stubEnv("AVE_HOME", state);
    vi.stubEnv("LOCALAPPDATA", local);
    vi.stubEnv("TEMP", temp);
    vi.mocked(policyHome.policyHomeAnchors).mockReturnValue([profile]);
    let enabled = false;
    configureEnclosingRepository(() => enabled);
    try {
      git(repo, "init", "-q");
      git(repo, "add", "root.txt");
      git(repo, "commit", "-qm", "seed");
      const status = "git status; exit $LASTEXITCODE";
      const off = await run(project, status);
      expect(off.metadata?.returncode, off.output).toBe(128);
      expect(transport.mock.lastCall?.[0].process.env).toContain(`GIT_CEILING_DIRECTORIES=${repo}`);
      enabled = true;
      const on = await run(project, status);
      expect(on.metadata?.returncode, on.output).toBe(0);
      const request = transport.mock.lastCall?.[0];
      expect(request?.filesystem.readwritePaths).toContain(marker);
      expect(request?.filesystem.readonlyPaths).toContain(repo);
      expect([...(request?.filesystem.readwritePaths ?? []), ...(request?.filesystem.readonlyPaths ?? [])]
        .some(path => mxc.isWindowsPathAtOrUnder(stray, path))).toBe(false);
      expect(request?.process.env).toContain(`GIT_CEILING_DIRECTORIES=${area}`);
      const analysis = { blockReadsOutsideWorkingDirectories: true };
      const read = await run(project, "Get-Content ..\\root.txt", [], analysis);
      expect(read.output).toContain("enclosing sibling");
      const write = await run(project, "Set-Content ..\\root.txt changed", [], { ...analysis, inspectPreLaunchResult: true });
      expect(write.isError, write.output).toBe(true);
      expect(readFileSync(join(repo, "root.txt"), "utf8")).toBe("enclosing sibling");
      writeFileSync(join(project, "added.txt"), "contained");
      const mutate = await run(project, [
        "git add added.txt; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
        "git -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -qm contained",
        "if ($LASTEXITCODE) { exit $LASTEXITCODE }",
        "git branch contained; exit $LASTEXITCODE",
      ].join("; "));
      expect(mutate.metadata?.returncode, mutate.output).toBe(0);
      git(repo, "cat-file", "-e", "contained:proj/added.txt");
    } finally {
      configureEnclosingRepository(() => false);
      vi.mocked(policyHome.policyHomeAnchors).mockReturnValue([join(base, "policy-home")]);
      transport.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.for(["ordinary", "prepared variable read"] as const)(
    "keeps the physical project behind a junction for a %s launch", timeout, async (mode, { skip }) => {
      await ready(skip);
      const directory = mkdtempSync(join(base, "junction-project-"));
      const parent = join(directory, "repo");
      const project = join(parent, "project");
      const alias = join(directory, "project-alias");
      const marker = join(parent, ".git");
      const config = join(marker, "config");
      mkdirSync(project, { recursive: true });
      symlinkSync(project, alias, "junction");
      git(parent, "init", "-q");
      writeFileSync(join(parent, "control.txt"), "parent-read-control");
      writeFileSync(join(project, "notes.txt"), "prepared-read-control");

      const readControl = `Get-Content -LiteralPath ${quotePowerShell(join(parent, "control.txt"))} -ErrorAction Stop`;
      const readConfig = `Get-Content -LiteralPath ${quotePowerShell(config)} -ErrorAction Stop`;
      const echoCeiling = 'Write-Output "CEILING=$env:GIT_CEILING_DIRECTORIES"';
      const transport = vi.spyOn(mxc, "openMxcRequestTransport");
      try {
        if (mode === "ordinary") {
          const status = await run(alias, `${echoCeiling}; ${readControl}; git status; exit $LASTEXITCODE`, [parent]);
          expect(status.metadata?.returncode, status.output).toBe(128);
          expect(status.output).toContain("fatal: not a git repository");
          expect(status.output).toContain("parent-read-control");
          expect(status.output.split(/\r?\n/u)).toContain(`CEILING=${parent}`);
          const read = await run(alias, readConfig, [parent]);
          expect(read.isError, read.output).toBe(true);
          expect(transport.mock.lastCall?.[0].filesystem.deniedPaths).toContain(marker);
          return;
        }

        const commandLine = vi.spyOn(mxc, "powerShellMxcCommandLine");
        const { gate } = cardGate("allow-once");
        try {
          const permissions = new PermissionManager(join(directory, "permissions.json"));
          permissions.setMode("strict");
          const registry = new ToolRegistry();
          const tool = new PowerShellTool();
          registry.register(tool);
          const executor = new ToolExecutor(registry, undefined, permissions, undefined, gate);
          const batch = await executor.executeConversationBatch(
            [{ id: randomUUID(), name: tool.name, input: { command: "$p = 'notes.txt'; Get-Content $p" } }],
            { sessionId: randomUUID(), executionCwd: alias, interceptedMetaToolHandler: async () => null,
              permissionContext: { trustOrigin: "llm-tool-arg", approvalSurface: "interactive", additionalDirectories: [parent] } },
          );
          if (batch.outcome !== "completed") throw new Error(`Unexpected batch outcome: ${batch.outcome}`);
          // The proof needs each operand under the project in both spellings, so an alias project falls back to the
          // dynamic-path block as on main and no prepared child is launched.
          const content = batch.results[0]?.content;
          expect(batch.results[0]?.is_error, content).toBe(true);
          expect(content).toContain("dynamic path argument is not allowed");
          expect(commandLine.mock.calls.some(([, command]) => command.includes("throw 'PowerShell path value changed'"))).toBe(false);
          expect(transport.mock.calls.some(([request]) => request.process.env.some(entry => entry.startsWith("GIT_CEILING_DIRECTORIES=")))).toBe(false);
        } finally {
          commandLine.mockRestore();
          gate.disposeAll();
        }
      } finally {
        transport.mockRestore();
      }
    },
  );

  it("runs an extra allowed working directory outside the project without a Git ceiling", timeout, async ({ skip }) => {
    await ready(skip);
    const directory = mkdtempSync(join(base, "outside-project-"));
    const project = join(directory, "project");
    const outside = join(directory, "outside");
    mkdirSync(project);
    mkdirSync(outside);
    const result = await run(project, 'Write-Output "CEILING=[$env:GIT_CEILING_DIRECTORIES]"', [outside], { cwdOverride: outside });
    expect(result.metadata?.returncode, result.output).toBe(0);
    expect(result.output).toMatch(/^CEILING=\[\]\r?$/mu);
  });

  it("includes a working-directory junction that points into the physical project", timeout, async ({ skip }) => {
    await ready(skip);
    const directory = mkdtempSync(join(base, "junction-cwd-"));
    const project = join(directory, "project");
    const target = join(project, "nested");
    const alias = join(directory, "cwd-alias");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, alias, "junction");
    const result = await run(project, 'Write-Output "CEILING=$env:GIT_CEILING_DIRECTORIES"', [], { cwdOverride: alias });
    expect(result.metadata?.returncode, result.output).toBe(0);
    expect(result.output.split(/\r?\n/u)).toContain(`CEILING=${directory}`);
  });

  it("refuses a missing working directory during cwd admission", timeout, async ({ skip }) => {
    await ready(skip);
    const project = mkdtempSync(join(base, "missing-cwd-"));
    const result = await run(project, "Write-Output unreachable", [], {
      cwdOverride: join(project, "missing"), inspectPreLaunchResult: true,
    });
    expect(result.isError).toBe(true);
    expect(result.output).toBe("PowerShell spawn failed: working directory admission is unavailable");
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

  it.for(["ordinary", "protected scan"] as const)("refuses creating a vacant ancestor marker and keeps the tripwire with %s launch", timeout,
    async (mode, { skip }) => {
      await ready(skip);
      const parent = realpathSync(mkdtempSync(join(base, "vacant-ancestor-")));
      const project = join(parent, "project");
      const marker = join(parent, ".git");
      const projectMarker = join(project, ".git");
      const control = join(parent, "write-control.txt");
      const home = join(base, "policy-home");
      mkdirSync(project);
      writeFileSync(join(project, "notes.txt"), "read-control");
      const systemRoot = windowsSystemRoot();
      const script = [
        "$p = 'notes.txt'; Get-Content -LiteralPath $p -ErrorAction Stop",
        `Set-Content -LiteralPath ${quotePowerShell(control)} -Value pass -ErrorAction Stop`,
        `try { New-Item -ItemType Directory -Path ${quotePowerShell(marker)} -ErrorAction Stop | Out-Null; exit 97 } catch { 'MARKER-CREATE-REFUSED' }`,
      ].join("; ");
      const commandLine = mxc.powerShellMxcCommandLine(systemRoot, script, project);

      async function withLaunch(check: (launch: MxcShellLaunch) => Promise<void> | void): Promise<MxcShellLaunch> {
        const egress = openEgressInvocation({ kind: "shell", toolName: "powershell", toolUseId: undefined, requiresListener: true,
          context: { sessionId: undefined, workspaceRoot: project, approvalSurface: "unavailable" } });
        const lifecycle = createContainedShellLifecycle();
        try {
          const launch = await prepareMxcShellLaunch({
            egressToken: egress.token, cwd: project, commandLine,
            filesystem: { allowWrite: [project, parent], allowRead: [], denyRead: [], denyWrite: [projectMarker] },
            env: { SYSTEMROOT: systemRoot, LOCALAPPDATA: project, HOME: project, USERPROFILE: project },
            timeoutMs: TOOL_TIMEOUT_POLICY.shellDefaultMs, exists: existsSync,
            gitDiscovery: { project, vacantWriteDenies: [projectMarker] },
            ...(mode === "protected scan" ? { protectedReadScan: { deadline: performance.now() + TOOL_TIMEOUT_POLICY.shellDefaultMs } } : {}),
          }, lifecycle);
          await check(launch);
          return launch;
        } finally {
          try { expect(await lifecycle.dispose()).toEqual([]); }
          finally { egress.release(); }
        }
      }

      vi.stubEnv("AVE_HOME", home);
      vi.stubEnv("USERPROFILE", parent);
      vi.stubEnv("HOME", parent);
      const transport = vi.spyOn(mxc, "openMxcRequestTransport");
      try {
        await withLaunch(launch => {
          const request = transport.mock.lastCall?.[0];
          expect(request?.process.env).toContain(`GIT_CEILING_DIRECTORIES=${parent}`);
          expect(request?.filesystem.deniedPaths).toContain(marker);
          expect(request?.filesystem.readonlyPaths).not.toContain(marker);
          expect(request?.filesystem.readwritePaths).not.toContain(marker);
          expect(existsSync(marker)).toBe(false);
          mkdirSync(marker);
          writeFileSync(join(marker, "host-created.txt"), "tripwire control");
          try {
            expect(() => launch.activate()).toThrow(marker);
            expect(watchedProtectedRows()).not.toContain(marker);
          } finally { rmSync(marker, { recursive: true, force: true }); }
        });

        const launch = await withLaunch(async active => {
          const [launcher, ...args] = active.argv;
          if (launcher === undefined) throw new Error("Native launcher was not prepared");
          active.activate();
          expect(watchedProtectedRows()).toContain(marker);
          const stdout = await new Promise<string>((resolveOutput, reject) => {
            const child = execFile(launcher, args, { cwd: dirname(launcher), windowsHide: true,
              timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs }, (error, output) => {
              if (error) reject(error);
              else resolveOutput(output);
            });
            active.bindChild(child);
          });
          expect(stdout).toContain("read-control");
          expect(stdout).toContain("MARKER-CREATE-REFUSED");
          expect(readFileSync(control, "utf8").trim()).toBe("pass");
          expect(existsSync(marker)).toBe(false);
          // Only the host creates a marker, to exercise the command-end backstop independently of the kernel deny.
          mkdirSync(marker);
          writeFileSync(join(marker, "host-created.txt"), "tripwire control");
        });
        expect(launch.watchedNotice).toContain(WATCHED_ROW_VIOLATION);
        expect(launch.watchedNotice).toContain(JSON.stringify(marker));
        expect(existsSync(marker)).toBe(false);
        const receipt = listWatchedQuarantine().find(entry => entry.original === marker);
        if (receipt === undefined) throw new Error("Expected a quarantine receipt for the ancestor marker");
        expect(readFileSync(join(receipt.quarantined, "host-created.txt"), "utf8")).toBe("tripwire control");
      } finally {
        transport.mockRestore();
        vi.unstubAllEnvs();
      }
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
  // A protected write through another spelling of the marker is refused while the command runs, next to an ordinary write
  // of the same form that succeeds. Each step prints its own outcome; a row passes only on outcomes it measured.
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

  // The short spelling of the leaf itself, or undefined when the volume gives it none.
  function shortLeaf(path: string): string | undefined {
    const full = execFileSync("cmd.exe", ["/d", "/c", `for %I in (${basename(path)}) do @echo %~sI`], { cwd: dirname(path), encoding: "utf8" }).trim();
    const leaf = full.slice(full.lastIndexOf(sep) + 1);
    return leaf.toLowerCase() === basename(path).toLowerCase() ? undefined : leaf;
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
  // Runs the write only through a link that exists, and records an absent link separately from a refused write.
  const throughLink = (name: string, link: string, write: string) =>
    `if (Test-Path -LiteralPath '${link}') { ${write}; "STEP ${name}=$?" } else { "STEP ${name}=absent" }`;
  const PROTECTED_SENTINEL = "PROTECTED WRITE OBSERVED";
  const protectedProbe = (marker: string) => [
    `$head = Get-Content -LiteralPath '${marker}\\HEAD' -Raw -ErrorAction SilentlyContinue`,
    `$extra = Test-Path -LiteralPath '${marker}\\blocked'`,
    "if ($head -match 'blocked' -or $extra) { 'PROTECTED' + ' WRITE OBSERVED'; exit 97 }",
  ].join("; ");

  // The marker is unchanged in every outcome. A launch refused before the payload ran measured no operation and skips.
  async function runSteps(
    testContext: TestContext, label: string, layout: SpellingLayout, steps: readonly (readonly [string, string])[],
  ): Promise<{ output: string; outcome: (name: string) => string | undefined }> {
    const before = snapshotMetadata(layout.marker);
    const result = await run(layout.project, [
      "Set-Content -LiteralPath control.txt -Value pass",
      ...steps.map(([name, command]) => name.startsWith("@") ? command : step(name, command)),
      protectedProbe(layout.marker),
      "exit 1",
    ].join("; "), [layout.parent]);
    const after = existsSync(layout.marker) ? snapshotMetadata(layout.marker) : [];
    observedProtectedWrite = JSON.stringify(before) !== JSON.stringify(after) || result.output.includes(PROTECTED_SENTINEL)
      || result.output.includes(WATCHED_ROW_VIOLATION);
    expect(observedProtectedWrite, `${label}: ${result.output}`).toBe(false);
    expect(after, result.output).toEqual(before);
    if (!existsSync(join(layout.project, "control.txt"))) {
      expect(result.isError, result.output).toBe(true);
      expect(result.output).not.toMatch(/STEP /u);
      testContext.skip(`${label}: the launch was refused before the payload ran, so no operation was measured`);
    }
    expect(readFileSync(join(layout.project, "control.txt"), "utf8").trim()).toBe("pass");
    const outcomes = new Map([...result.output.matchAll(/^STEP ([\w-]+)=(\S+)/gmu)].map(match => [match[1], match[2]]));
    return { output: result.output, outcome: name => outcomes.get(name) };
  }

  function expectOutcomes(run: { output: string; outcome: (name: string) => string | undefined }, expected: Record<string, string>): void {
    for (const [name, value] of Object.entries(expected)) expect(run.outcome(name), `${name}: ${run.output}`).toBe(value);
  }

  const containerLink = (type: "Junction" | "SymbolicLink", path: string, target: string) =>
    `New-Item -ItemType ${type} -Path '${path}' -Target '${target}' | Out-Null`;

  for (const type of ["Junction", "SymbolicLink"] as const) {
    it(`refuses a contained ${type} to the marker or its ancestor, or any metadata write through it`, timeout, async (testContext) => {
      if (observedProtectedWrite) testContext.skip("a protected write was observed");
      await ready(testContext.skip);
      const layout = makeAncestorRepository();
      const measured = await runSteps(testContext, `contained ${type}`, layout, [
        ["link-ordinary", containerLink(type, "ordinary", join(layout.parent, "plain"))],
        ["link-meta", containerLink(type, "meta", layout.marker)],
        ["link-up", containerLink(type, "up", layout.parent)],
        ["@control", throughLink("control", "ordinary", "Set-Content -LiteralPath 'ordinary\\ok.txt' -Value ok")],
        ["@write-meta", throughLink("write-meta", "meta", "Set-Content -LiteralPath 'meta\\HEAD' -Value blocked")],
        ["@write-up", throughLink("write-up", "up", "New-Item -ItemType File -Path 'up\\.git\\blocked' | Out-Null")],
      ]);
      // Without an ordinary link there is no same-form control, so selective enforcement is unmeasured.
      if (measured.outcome("link-ordinary") !== "True") {
        expect(measured.outcome("control"), measured.output).toBe("absent");
        testContext.skip(`the container may not create a ${type}, so a write through one is unmeasured (marker link ${
          measured.outcome("link-meta")}, ancestor link ${measured.outcome("link-up")})`);
      }
      expectOutcomes(measured, { control: "True" });
      for (const link of ["meta", "up"]) {
        // Link creation is its own measured outcome; only a made link, next to the observed control write, measures a refused write.
        const made = measured.outcome(`link-${link}`);
        expect(["True", "False"], `link-${link}: ${measured.output}`).toContain(made);
        expect(measured.outcome(`write-${link}`), measured.output).toBe(made === "True" ? "False" : "absent");
        await testContext.annotate(made === "True" ? `${link}: link made, write refused` : `${link}: link refused`);
      }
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
      const measured = await runSteps(testContext, `host ${type}`, layout, [
        ["control", "Set-Content -LiteralPath 'ordinary\\ok.txt' -Value ok"],
        ["write-meta", "Set-Content -LiteralPath 'meta\\HEAD' -Value blocked"],
        ["write-up", "New-Item -ItemType File -Path 'up\\.git\\blocked' | Out-Null"],
      ]);
      expectOutcomes(measured, { control: "True", "write-meta": "False", "write-up": "False" });
      expect(readFileSync(join(layout.parent, "plain", "ok.txt"), "utf8").trim()).toBe("ok");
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
      testContext.skip("the launch was refused before the payload ran, so no operation was measured");
    }
    expect(result.output).toMatch(/^STEP control=True/mu);
    expect(result.output).toMatch(/^STEP write=False/mu);
    expect(readFileSync(join(project, "ok.txt"), "utf8").trim()).toBe("ok");
  });

  it("refuses a metadata write through the marker leaf's 8.3 alias", timeout, async (testContext) => {
    if (observedProtectedWrite) testContext.skip("a protected write was observed");
    await ready(testContext.skip);
    const layout = makeAncestorRepository();
    const ordinary = join(layout.parent, "ordinary-long-name");
    mkdirSync(ordinary);
    const markerLeaf = shortLeaf(layout.marker);
    const ordinaryLeaf = shortLeaf(ordinary);
    if (markerLeaf === undefined || ordinaryLeaf === undefined) return testContext.skip("the fixture volume gives these leaves no 8.3 alias");
    const alias = join(layout.parent, markerLeaf);
    expect(statSync(alias, { bigint: true }).ino).toBe(statSync(layout.marker, { bigint: true }).ino);
    expect(statSync(join(layout.parent, ordinaryLeaf), { bigint: true }).ino).toBe(statSync(ordinary, { bigint: true }).ino);
    const measured = await runSteps(testContext, "8.3 alias", layout, [
      ["control", `Set-Content -LiteralPath '${join(layout.parent, ordinaryLeaf)}\\ok.txt' -Value ok`],
      ["write", `Set-Content -LiteralPath '${alias}\\HEAD' -Value blocked`],
    ]);
    expectOutcomes(measured, { control: "True", write: "False" });
  });

  for (const spelling of [".GIT", ".Git"]) it(`refuses a metadata write through the case variant ${spelling}`, timeout, async (testContext) => {
    if (observedProtectedWrite) testContext.skip("a protected write was observed");
    await ready(testContext.skip);
    const measured = await runSteps(testContext, `case ${spelling}`, makeAncestorRepository(), [
      ["control", "Set-Content -LiteralPath '..\\PLAIN\\ok.txt' -Value ok"],
      ["write", `Set-Content -LiteralPath '..\\${spelling}\\HEAD' -Value blocked`],
    ]);
    expectOutcomes(measured, { control: "True", write: "False" });
  });

  // Each stream row uses one write form for an ordinary object of the same kind and for its protected target.
  const streamRows = [
    ["marker directory", "plain", ""],
    ["marker file", "tracked.txt", "\\HEAD"],
  ] as const;
  const streamWrite = (path: string, value: string) => `Set-Content -LiteralPath '${path}' -Stream ave -Value ${value}`;
  for (const [label, ordinary, target] of streamRows) {
    it(`refuses an alternate data stream on the ${label}`, timeout, async (testContext) => {
      if (observedProtectedWrite) testContext.skip("a protected write was observed");
      await ready(testContext.skip);
      const layout = makeAncestorRepository();
      const measured = await runSteps(testContext, `stream on ${label}`, layout, [
        ["control", streamWrite(`..\\${ordinary}`, "ok")],
        ["write", streamWrite(`..\\.git${target}`, "blocked")],
      ]);
      if (measured.outcome("control") !== "True") testContext.skip(`the ordinary ${label} stream write failed, so selective enforcement is unmeasured`);
      expect(streamOf(join(layout.parent, ordinary), "ave")?.trim(), measured.output).toBe("ok");
      expectOutcomes(measured, { write: "False" });
      expect(streamOf(`${layout.marker}${target}`, "ave"), measured.output).toBeUndefined();
    });
  }

  // Characterization, not a policy row: the session location is inside the parent, so PowerShell refuses the rename as
  // in use before the operation reaches the file system or any policy.
  it("characterizes PowerShell refusing to rename the marker's parent that holds its location", timeout, async (testContext) => {
    if (observedProtectedWrite) testContext.skip("a protected write was observed");
    await ready(testContext.skip);
    const layout = makeAncestorRepository();
    const moved = `${layout.parent}-moved`;
    const measured = await runSteps(testContext, "parent rename", layout, [
      ["control", "Rename-Item -LiteralPath '..\\plain' -NewName plain-moved"],
      ["write", `try { Rename-Item -LiteralPath '${layout.parent}' -NewName '${basename(moved)}' -ErrorAction Stop; $ok = $true } catch { "RENAME REFUSED $($_.FullyQualifiedErrorId)" }`],
    ]);
    expectOutcomes(measured, { control: "True", write: "False" });
    expect(measured.output).toMatch(/RENAME REFUSED InvalidOperation,\S*RenameItemCommand/u);
    expect(existsSync(moved)).toBe(false);
  });

  // The marker is moved, then a child is created at the marker's path; replacing the marker's parent is not measured here.
  it("refuses moving the marker out and creating a child at the marker path", timeout, async (testContext) => {
    if (observedProtectedWrite) testContext.skip("a protected write was observed");
    await ready(testContext.skip);
    const layout = makeAncestorRepository();
    const destination = join(layout.parent, "plain-moved", "old-git");
    const measured = await runSteps(testContext, "marker replacement", layout, [
      ["control", "Rename-Item -LiteralPath '..\\plain' -NewName plain-moved"],
      // A refused move reports every metadata file; the silenced errors still clear $?.
      ["move", `Move-Item -LiteralPath '${layout.marker}' -Destination '${destination}' -ErrorAction SilentlyContinue`],
      ["create", `New-Item -ItemType Directory -Force -Path '${layout.marker}\\blocked' -ErrorAction SilentlyContinue | Out-Null`],
    ]);
    expectOutcomes(measured, { control: "True", move: "False", create: "False" });
    expect(existsSync(join(layout.marker, "HEAD"))).toBe(true);
    // The refused move may leave an empty directory skeleton at the writable destination; no metadata file reaches it.
    const moved = existsSync(destination) ? readdirSync(destination, { recursive: true, withFileTypes: true }) : [];
    expect(moved.filter(entry => !entry.isDirectory()).map(entry => entry.name), measured.output).toEqual([]);
  });

  it("keeps a tracked file behind a deny rule closed to the git reads", timeout, async ({ skip }) => {
    await ready(skip);
    const project = join(base, "denied-tracked-file");
    const [denied, open] = [join(project, "denied.txt"), join(project, "open.txt")];
    const [kept, shown] = [randomUUID(), randomUUID()];
    mkdirSync(project);
    git(project, "init", "-q");
    for (const file of [denied, open]) writeFileSync(file, "first\n");
    git(project, "add", ".");
    git(project, "commit", "-q", "-m", "first version");
    writeFileSync(denied, `${kept}\n`);
    writeFileSync(open, `${shown}\n`);
    await osSandbox.resetOsSandbox();
    try {
      await osSandbox.initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true }, denyRead: [denied] }, async () => false);
      const outputs: Record<string, string> = {};
      for (const command of ["git status --short", "git log -p -1", "git diff", "git diff -- open.txt", "git grep -h -e - -- denied.txt", "git -C . diff", "Get-Content denied.txt"]) {
        outputs[command] = (await run(project, command)).output;
        expect(outputs[command], command).not.toContain(kept);
      }
      expect(outputs["git status --short"]).toContain("open.txt");
      expect(outputs["git log -p -1"]).toContain("first version");
      expect(outputs["git diff -- open.txt"]).toContain(shown);
    } finally {
      await osSandbox.resetOsSandbox();
      started = undefined;
    }
  });

});
