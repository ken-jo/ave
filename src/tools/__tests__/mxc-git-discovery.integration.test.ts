import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, type TestContext, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { quotePowerShell } from "../../__tests__/support/powershell-literal.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { openEgressInvocation } from "../../permissions/egress-invocations.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import { powerShellMxcCommandLine } from "../../permissions/mxc-windows.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import * as windowsPathFacts from "../../shared/windows-path-facts.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { WATCHED_ROW_VIOLATION, watchedProtectedRows } from "../../permissions/windows-watched-rows.js";
import { createContainedShellLifecycle } from "../contained-shell-lifecycle.js";
import { prepareMxcShellLaunch, type MxcShellLaunch } from "../mxc-shell-launch.js";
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

  async function run(cwd: string, command: string, extraAllowedDirectories: string[] = [], workingDirectory?: string,
    options: { timeoutSeconds?: number; abortSignal?: AbortSignal; inspectPreLaunchResult?: boolean } = {}) {
    const context = { cwd, extraAllowedDirectories, metadata: {}, hostShellExecutionPlan: getHostShellExecutionPlan(),
      ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }) };
    expect(context.hostShellExecutionPlan.mode).toBe("os-sandbox");
    const result = await new PowerShellTool().execute({ command, ...(workingDirectory === undefined ? {} : { cwd: workingDirectory }),
      timeoutSeconds: options.timeoutSeconds ?? TIMEOUT_SECONDS }, context);
    if (!options.inspectPreLaunchResult) expect(result.metadata?.sandboxed, result.output).toBe(true);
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
    const running = run(project, "Set-Content -LiteralPath ready.txt -Value ready; Start-Sleep -Seconds 8; git status --short; git rev-parse --show-toplevel");
    try {
      const deadline = Date.now() + TOOL_TIMEOUT_POLICY.shellDefaultMs;
      while (!existsSync(join(project, "ready.txt")) && Date.now() < deadline) await new Promise(settle => setTimeout(settle, 100));
      expect(existsSync(join(project, "ready.txt"))).toBe(true);
      renameSync(join(parent, "plain"), join(parent, "plain-moved"));
      expect(() => renameSync(marker, `${marker}-away`)).toThrow();
      // The project's own working-directory hold already pins the parent; this is not specific to the trust hold.
      expect(() => renameSync(parent, `${parent}-away`)).toThrow();
      expect(() => renameSync(join(marker, "objects"), join(parent, "objects-away"))).toThrow();
      // Host Git still writes objects, the index and refs inside the held marker.
      writeFileSync(join(parent, "tracked.txt"), "held");
      git(parent, "add", "tracked.txt");
      git(parent, "commit", "-q", "-m", "while held");
    } finally {
      await running.catch(() => undefined);
    }
    const result = await running;
    expect(result.metadata?.returncode, result.output).toBe(0);
    expect(result.output).toContain(parent.split(sep).join("/"));
    expect(execFileSync("git", ["-C", parent, "log", "-1", "--format=%s"], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(base, "empty.gitconfig") } }).trim()).toBe("while held");
    renameSync(marker, `${marker}-away`);
    renameSync(`${marker}-away`, marker);
  });

  // The trust handles are released only after the hold helper closes its kill-on-close job, so no contained process,
  // including one the command started, writes after the marker can move again.
  it.for([
    { ending: "normal exit", timeoutSeconds: TIMEOUT_SECONDS, cancel: false },
    { ending: "timeout", timeoutSeconds: 4, cancel: false },
    { ending: "cancel", timeoutSeconds: TIMEOUT_SECONDS, cancel: true },
  ])("releases the trusted parent only after every contained process has stopped ($ending)", timeout, async ({ ending, timeoutSeconds, cancel }, testContext) => {
    await ready(testContext.skip);
    const parent = mkdtempSync(join(base, "ended-parent-"));
    const project = join(parent, "project");
    mkdirSync(project);
    git(parent, "init", "-q");
    const marker = join(parent, ".git");
    const beat = join(project, "beat.txt");
    // Bounded: a normal exit ends after ten beats, the others would run for thirty seconds.
    const command = `foreach ($n in 1..${ending === "normal exit" ? 10 : 150}) { Add-Content -LiteralPath beat.txt -Value beat; Start-Sleep -Milliseconds 200 }`;
    const abort = new AbortController();
    const running = run(project, command, [], undefined, { timeoutSeconds, abortSignal: abort.signal });
    const deadline = Date.now() + TOOL_TIMEOUT_POLICY.shellDefaultMs;
    let settled = false;
    void running.finally(() => { settled = true; }).catch(() => undefined);
    while (!existsSync(beat) && !settled && Date.now() < deadline) await new Promise(settle => setTimeout(settle, 100));
    // The trust hold is in place while the command writes; from then on the marker is probed until it can move.
    expect(() => renameSync(marker, `${marker}-away`)).toThrow();
    let sizeAtRelease: number | undefined;
    const probe = (async () => {
      const until = Date.now() + 3 * TOOL_TIMEOUT_POLICY.shellDefaultMs;
      while (sizeAtRelease === undefined && Date.now() < until) {
        try {
          renameSync(marker, `${marker}-away`);
          sizeAtRelease = statSync(beat).size;
          renameSync(`${marker}-away`, marker);
        } catch { await new Promise(settle => setTimeout(settle, 10)); }
      }
    })();
    if (cancel) {
      await new Promise(settle => setTimeout(settle, 1000));
      abort.abort();
    }
    const result = await running.catch((error: unknown) => ({ output: String(error), metadata: {} }));
    await probe;
    expect(existsSync(beat), result.output).toBe(true);
    expect(result.metadata, result.output).toMatchObject(ending === "normal exit" ? { returncode: 0 } : cancel ? { aborted: true } : { timedOut: true });
    expect(sizeAtRelease, result.output).toBeTypeOf("number");
    // Nothing the command started writes once the marker can move.
    await new Promise(settle => setTimeout(settle, 1500));
    expect(statSync(beat).size).toBe(sizeAtRelease);
  });

  // A host that dies closes the hold helper's pipes and the helper exits; its kill-on-close job then stops the run.
  it("stops the contained run and releases the trusted parent when the hold helper exits", timeout, async (testContext) => {
    await ready(testContext.skip);
    const parent = mkdtempSync(join(base, "helper-exit-"));
    const project = join(parent, "project");
    mkdirSync(project);
    git(parent, "init", "-q");
    const marker = join(parent, ".git");
    const beat = join(project, "beat.txt");
    const running = run(project, "foreach ($n in 1..150) { Add-Content -LiteralPath beat.txt -Value beat; Start-Sleep -Milliseconds 200 }")
      .catch((error: unknown) => ({ output: String(error), metadata: {} }));
    const deadline = Date.now() + TOOL_TIMEOUT_POLICY.shellDefaultMs;
    while (!existsSync(beat) && Date.now() < deadline) await new Promise(settle => setTimeout(settle, 100));
    expect(existsSync(beat)).toBe(true);
    // Only this worker's own helper holding this project is stopped.
    const query = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='ave-path-kind.exe'" | `
      + `Where-Object { $_.CommandLine -like '*--hold*' -and $_.CommandLine -like '*${project}*' } | ForEach-Object { $_.ProcessId }`;
    const helpers = execFileSync("powershell.exe", ["-NoProfile", "-Command", query], { encoding: "utf8" }).split(/\s+/u).filter(Boolean).map(Number);
    expect(helpers).toHaveLength(1);
    process.kill(helpers[0] ?? 0);
    const result = await running;
    expect(result.metadata, result.output).not.toMatchObject({ returncode: 0 });
    const size = statSync(beat).size;
    expect(size).toBeLessThan(150 * "beat\r\n".length);
    await new Promise(settle => setTimeout(settle, 1500));
    expect(statSync(beat).size).toBe(size);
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
    const projectOnly = await run(project, "git rev-parse --show-toplevel", [], nested);
    expect(projectOnly.metadata?.returncode, projectOnly.output).toBe(0);
    expect(projectOnly.output).not.toMatch(/dubious ownership|error reading|permission denied/iu);
    expect(projectOnly.output.trim().split(/\r?\n/u)).toContain(topLevel);
    const status = await run(project, "git status", [parent], nested);
    expect(status.metadata?.returncode, status.output).toBe(0);
    expect(status.output).not.toContain(HINT);
    const log = await run(project, "git rev-parse --show-toplevel; git log -1 --format=%s", [parent], nested);
    expect(log.metadata?.returncode, log.output).toBe(0);
    expect(log.output).toContain(topLevel);
    expect(log.output).toContain("seed");
    expect(snapshotMetadata(join(parent, ".git"))).toEqual(metadata);
  });

  it("preserves parent files and metadata after phantom deletions in git status", timeout, async (testContext) => {
    await ready(testContext.skip);
    const parent = join(base, "phantom-status");
    const project = join(parent, "proj");
    const marker = join(parent, ".git");
    const stderrFile = "git-stderr.txt";
    mkdirSync(project, { recursive: true });
    git(parent, "init", "-q");
    writeFileSync(join(parent, "root.txt"), "committed root\n");
    writeFileSync(join(project, "notes.txt"), "committed notes\n");
    git(parent, "add", "root.txt", "proj/notes.txt");
    git(parent, "commit", "-qm", "seed");
    // A successful restore would replace these bytes with the committed contents.
    writeFileSync(join(parent, "root.txt"), "uncommitted root\n");
    writeFileSync(join(marker, "info", "exclude"), `/proj/${stderrFile}\n`);

    const snapshotParent = () => snapshotMetadata(parent)
      .filter(([path]) => path !== project && !path.startsWith(project + sep));
    function recordSnapshot(label: string, snapshot: ReturnType<typeof snapshotParent>): void {
      const hashes = new Map(snapshot);
      const digestEntries = (entries: typeof snapshot) => createHash("sha256")
        .update(JSON.stringify(entries.map(([path, hash]) => [path.slice(parent.length + 1), hash])))
        .digest("hex");
      console.info(JSON.stringify({
        label,
        index: hashes.get(join(marker, "index")),
        head: hashes.get(join(marker, "HEAD")),
        refs: digestEntries(snapshot.filter(([path]) => path.startsWith(join(marker, "refs") + sep))),
        objects: digestEntries(snapshot.filter(([path]) => path.startsWith(join(marker, "objects") + sep))),
        root: hashes.get(join(parent, "root.txt")),
        outsideProject: digestEntries(snapshot),
      }));
    }

    const before = snapshotParent();
    recordSnapshot("before", before);
    const status = await run(project, "git status; exit $LASTEXITCODE");
    console.info(JSON.stringify({ command: "git status", exit: status.metadata?.returncode, output: status.output }));
    expect(status.metadata?.returncode, status.output).toBe(0);
    expect(status.output).toMatch(/warning: could not open directory/iu);
    expect(status.output).toMatch(/deleted:\s+\.\.\/root\.txt/u);
    const afterStatus = snapshotParent();
    recordSnapshot("after git status", afterStatus);
    expect(afterStatus).toEqual(before);

    for (const command of ["git add -A", "git commit -a -m x", "git restore ../root.txt"]) {
      const stderrPath = join(project, stderrFile);
      const uncaptured = "stderr was not captured";
      writeFileSync(stderrPath, uncaptured);
      const isRestore = command === "git restore ../root.txt";
      const result = await run(project, `${command} 2> .\\${stderrFile}; exit $LASTEXITCODE`, [], undefined,
        { inspectPreLaunchResult: isRestore });
      const captured = readFileSync(stderrPath);
      const encoding = captured[0] === 0xff && captured[1] === 0xfe ? "utf16le" : "utf8";
      const stderr = captured.toString(encoding).replace(/^\uFEFF/u, "");
      const exit = result.metadata?.returncode ?? null;
      if (isRestore && result.metadata?.sandboxed === undefined) {
        console.info(JSON.stringify({ command, exit, stderr: null, refusal: result.output }));
        expect.soft(result.isError, result.output).toBe(true);
        expect.soft(result.output).toContain(`path ${join(parent, "root.txt")} is outside the sandbox boundary`);
        expect.soft(exit).toBeNull();
        expect.soft(stderr).toBe(uncaptured);
      } else {
        console.info(JSON.stringify({ command, exit, stderr }));
        expect.soft(result.metadata?.sandboxed, result.output).toBe(true);
        expect.soft(stderr, result.output).not.toBe(uncaptured);
        expect.soft(exit, result.output).toEqual(expect.any(Number));
      }
      const after = snapshotParent();
      recordSnapshot(`after ${command}`, after);
      expect.soft(after, `outside-project state after ${command}`).toEqual(before);
    }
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
      const denyRead: string[] = [];
      for (let directory = dirname(parent); ; directory = dirname(directory)) {
        denyRead.push(join(directory, ".git"));
        if (directory === dirname(directory)) break;
      }
      const systemRoot = windowsSystemRoot();
      const script = [
        "$p = 'notes.txt'; Get-Content -LiteralPath $p -ErrorAction Stop",
        `Set-Content -LiteralPath ${quotePowerShell(control)} -Value pass -ErrorAction Stop`,
        `try { New-Item -ItemType Directory -Path ${quotePowerShell(marker)} -ErrorAction Stop | Out-Null; exit 97 } catch { 'MARKER-CREATE-REFUSED' }`,
      ].join("; ");
      const commandLine = powerShellMxcCommandLine(systemRoot, script, project);

      async function withLaunch(check: (launch: MxcShellLaunch) => Promise<void> | void): Promise<MxcShellLaunch> {
        const egress = openEgressInvocation({ kind: "shell", toolName: "powershell", toolUseId: undefined, requiresListener: true,
          context: { sessionId: undefined, workspaceRoot: project, approvalSurface: "unavailable" } });
        const lifecycle = createContainedShellLifecycle();
        try {
          const launch = await prepareMxcShellLaunch({
            egressToken: egress.token, cwd: project, commandLine,
            filesystem: { allowWrite: [project, parent], allowRead: [], denyRead, denyWrite: [projectMarker, marker] },
            env: { SYSTEMROOT: systemRoot, LOCALAPPDATA: project, HOME: project, USERPROFILE: project },
            timeoutMs: TOOL_TIMEOUT_POLICY.shellDefaultMs, exists: existsSync,
            gitDiscovery: { project, vacantWriteDenies: [projectMarker, marker] },
            ...(mode === "protected scan" ? { protectedReadScan: { deadline: performance.now() + TOOL_TIMEOUT_POLICY.shellDefaultMs } } : {}),
          }, lifecycle);
          await check(launch);
          return launch;
        } finally {
          try { expect(await lifecycle.dispose()).toEqual([]); }
          finally { egress.release(); }
        }
      }

      const previousHome = process.env.AVE_HOME;
      process.env.AVE_HOME = home;
      try {
        await withLaunch(launch => {
          expect(existsSync(marker)).toBe(false);
          mkdirSync(marker);
          try {
            expect(() => launch.activate()).toThrow(marker);
            expect(watchedProtectedRows()).not.toContain(marker);
          } finally { rmdirSync(marker); }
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
        });
        expect(launch.watchedNotice).toContain(WATCHED_ROW_VIOLATION);
        expect(launch.watchedNotice).toContain(JSON.stringify(marker));
        expect(existsSync(marker)).toBe(false);
      } finally {
        if (previousHome === undefined) delete process.env.AVE_HOME;
        else process.env.AVE_HOME = previousHome;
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

});
