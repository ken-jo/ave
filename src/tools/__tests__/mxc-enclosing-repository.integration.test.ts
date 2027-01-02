import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createLocalAppDataFixtureRoot } from "../../__tests__/support/fixture-owner.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { quotePowerShell } from "../../__tests__/support/powershell-literal.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { baseAllowedDirectories } from "../../permissions/base-allowed-directories.js";
import { openEgressInvocation } from "../../permissions/egress-invocations.js";
import { configureEnclosingRepository } from "../../permissions/enclosing-repository-discovery.js";
import { enclosingGitMetadataRows } from "../../permissions/enclosing-repository-policy.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import * as mxc from "../../permissions/mxc-windows.js";
import { buildMxcShellRequest, getHostWxcExecIdentity, openMxcRequestTransport, powerShellMxcCommandLine, resolveHostWxcExecPath, selectMxcEnclosingRequest } from "../../permissions/mxc-windows.js";
import { getBuiltinShellReadPolicy, initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import { sandboxProcessProfileEnvironment } from "../../permissions/sandbox-process-home.js";
import { isGrantPathWithin } from "../../permissions/sandbox-write-policy.js";
import * as workspaceRoots from "../../permissions/workspace-authorized-roots.js";
import { systemGitCandidates } from "../../shared/host-git-executable.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { holdWindowsDirectory } from "../../shared/windows-path-facts.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { createContainedShellLifecycle } from "../contained-shell-lifecycle.js";
import { prepareMxcShellLaunch } from "../mxc-shell-launch.js";
import { PowerShellTool } from "../shell-tools.js";

const CHILD_TIMEOUT_MS = TOOL_TIMEOUT_POLICY.shellDefaultMs;

function seedAutoGcObjects(gitdir: string): void {
  const bucket = join(gitdir, "objects", "17");
  mkdirSync(bucket, { recursive: true });
  let count = 0;
  for (let index = 0; count < 3; index++) {
    const content = String(index);
    const object = Buffer.from(`blob ${content.length}\0${content}`);
    const name = createHash("sha1").update(object).digest("hex");
    if (!name.startsWith("17")) continue;
    writeFileSync(join(bucket, name.slice(2)), deflateSync(object));
    count++;
  }
}

function gitRunner(git: string, repo: string): string {
  const safeDirectory = `safe.directory=${repo.replaceAll("\\", "/")}`;
  return [
    "function Run-Git([string] $label, [string[]] $arguments) {",
    "  $psi = New-Object System.Diagnostics.ProcessStartInfo",
    `  $psi.FileName = ${quotePowerShell(git)}`,
    "  $psi.WorkingDirectory = (Get-Location).Path",
    "  $psi.UseShellExecute = $false",
    "  $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true",
    `  $all = @('-c', ${quotePowerShell(safeDirectory)}, '-c', 'commit.gpgSign=false') + $arguments`,
    "  $psi.Arguments = ($all | ForEach-Object { '\"' + $_ + '\"' }) -join ' '",
    "  $process = [System.Diagnostics.Process]::Start($psi)",
    "  $out = $process.StandardOutput.ReadToEndAsync(); $err = $process.StandardError.ReadToEndAsync()",
    "  $process.WaitForExit()",
    '  "GIT $label=$($process.ExitCode)"',
    "  $out.Result; $err.Result",
    "  $process.Dispose()",
    "}",
    "function Measure-Operation([string] $label, [scriptblock] $operation) {",
    '  try { & $operation | Out-Null; "ROW $label=allowed" }',
    '  catch { "ROW $label=denied"; $_.Exception.Message }',
    "}",
  ].join("\n");
}

describe.runIf(process.platform === "win32")("explicit enclosing repository request", () => {
  it.for(["files", "linked", "reftable", "auto-gc", "present-controls", "vacant-controls", "production-present-controls",
    "production-vacant-controls", "recursive-delete", "marker-move-without-hold", "marker-swap-without-hold"] as const)(
    "%s", { timeout: 2 * CHILD_TIMEOUT_MS + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs }, async (mode, { skip }) => {
      configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
      const { windowsBuild } = await requireMxcCapability(skip);
      const launcher = await resolveHostWxcExecPath();
      const candidate = systemGitCandidates("win32", process.env.PATH).find(existsSync);
      if (candidate === undefined) throw new Error("Git fixture executable is unavailable");
      const git = realpathSync(candidate);
      const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-enclosing-repository-")));
      const repo = join(base, "repo");
      const project = join(repo, "project");
      const marker = join(repo, ".git");
      const production = mode === "production-present-controls" || mode === "production-vacant-controls";
      const linked = mode === "linked" || production;
      const primary = linked ? join(base, "primary") : repo;
      const common = join(primary, ".git");
      const syntheticHome = join(base, "profile");
      const secret = join(syntheticHome, ".ssh", "fixture");
      const scratch = join(base, "scratch");
      const profile = join(scratch, "home");
      const systemRoot = windowsSystemRoot();
      const gitRoot = dirname(dirname(git));
      const env = {
        SystemRoot: systemRoot, SystemDrive: systemRoot.slice(0, 2),
        PATH: [dirname(git), join(gitRoot, "mingw64", "bin"), join(gitRoot, "usr", "bin"), join(systemRoot, "System32"), systemRoot].join(";"),
        HOME: profile, USERPROFILE: profile, LOCALAPPDATA: profile, TMP: scratch, TEMP: scratch, TMPDIR: scratch,
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(profile, "empty.gitconfig"),
      };
      const hostGitAt = (cwd: string, ...args: string[]) => execFileSync(git, [
        "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false",
        "-c", "maintenance.auto=false", ...args,
      ], { cwd, env, encoding: "utf8", windowsHide: true }).trim();
      const hostGit = (...args: string[]) => hostGitAt(repo, ...args);
      let hold: Awaited<ReturnType<typeof holdWindowsDirectory>>;
      try {
        mkdirSync(primary);
        mkdirSync(profile, { recursive: true });
        mkdirSync(dirname(secret), { recursive: true });
        writeFileSync(secret, "fixture-secret");
        writeFileSync(env.GIT_CONFIG_GLOBAL, "");
        mkdirSync(join(primary, "project"));
        writeFileSync(join(primary, "sibling"), "fixture-sibling");
        writeFileSync(join(primary, "project", "file"), "seed");
        hostGitAt(primary, "init", "-q", "--object-format=sha1", `--ref-format=${mode === "reftable" ? mode : "files"}`);
        hostGitAt(primary, "add", ".");
        hostGitAt(primary, "commit", "-qm", "seed");
        if (linked) {
          hostGitAt(primary, "worktree", "add", "-qb", "linked", repo);
          hostGitAt(primary, "worktree", "add", "-qb", "inactive", join(base, "inactive"));
        }
        const gitdir = realpathSync(hostGit("rev-parse", "--absolute-git-dir"));
        writeFileSync(join(project, "file"), "changed");
        if (mode === "auto-gc") seedAutoGcObjects(gitdir);
        const hooks = join(project, "configured-hooks");
        hostGit("config", "core.hooksPath", hooks.replaceAll("\\", "/"));
        const rows = enclosingGitMetadataRows(gitdir, common, [hooks]);
        const recursiveDelete = mode === "recursive-delete";
        const markerWithoutHold = mode === "marker-move-without-hold" || mode === "marker-swap-without-hold";
        const present = mode === "present-controls" || mode === "production-present-controls" || recursiveDelete || markerWithoutHold;
        const controls = present || mode === "vacant-controls" || mode === "production-vacant-controls";
        const priorityControls = controls && !recursiveDelete && !markerWithoutHold;
        if (mode === "vacant-controls") {
          unlinkSync(join(common, "config"));
          rmdirSync(join(common, "objects", "info"));
        }
        // Keep the required native probes independent of the policy inventory.
        const requiredTargets = [
          { name: "config", path: join(common, "config") },
          { name: "config.lock", path: join(common, "config.lock") },
          { name: "config.worktree", path: join(gitdir, "config.worktree") },
          { name: "hooks", path: join(common, "hooks"), directory: true },
          { name: "hooksPath", path: hooks, directory: true },
          { name: "commondir", path: join(gitdir, "commondir") },
          { name: "gitdir", path: join(gitdir, "gitdir") },
          { name: "objects/info/alternates", path: join(common, "objects", "info", "alternates"), subtree: "objects/info" },
          { name: "objects/info/http-alternates", path: join(common, "objects", "info", "http-alternates"), subtree: "objects/info" },
          { name: "info/exclude", path: join(common, "info", "exclude"), subtree: "info" },
          { name: "info/attributes", path: join(common, "info", "attributes"), subtree: "info" },
          { name: "worktrees/inactive/gitdir", path: join(common, "worktrees", "inactive", "gitdir"), subtree: "worktrees" },
          ...(production ? [{ name: "worktrees/future", path: join(common, "worktrees", "future"), directory: true }] : []),
          { name: "modules", path: join(common, "modules"), directory: true },
          { name: "shallow", path: join(common, "shallow") },
          { name: "description", path: join(common, "description") },
          { name: "MERGE_RR", path: join(gitdir, "MERGE_RR") },
          { name: "SQUASH_MSG", path: join(gitdir, "SQUASH_MSG") },
          { name: "BISECT_LOG", path: join(gitdir, "BISECT_LOG") },
          { name: "gc.pid", path: join(common, "gc.pid") },
          { name: "objects/maintenance.lock", path: join(common, "objects", "maintenance.lock") },
          { name: "common", path: join(gitdir, "common"), directory: true },
        ];
        const targets: Array<{ path: string; directory: boolean; name?: string }> = production ? [] : [
          ...rows.controls.map(({ path, extent }) => ({ path, directory: extent === "subtree" })),
          ...["objects/info/alternates", "objects/info/http-alternates", "worktrees/inactive/gitdir"].map((name) => ({
            path: join(gitdir, name), directory: false,
          })),
        ];
        if (priorityControls) {
          const targetsByPath = new Map(targets.map(target => [target.path, target]));
          for (const { name, path, directory = false, subtree } of requiredTargets) {
            const policyPath = subtree === undefined ? path : join(common, subtree);
            const extent = directory || subtree !== undefined ? "subtree" : "literal";
            if (!production) expect(rows.controls, `missing ${extent} policy row for ${name}`).toContainEqual({ path: policyPath, extent });
            targetsByPath.set(path, { path, directory, name });
          }
          targets.splice(0, targets.length, ...targetsByPath.values());
        }
        if (controls) {
          for (const { path, directory } of targets) {
            if (existsSync(path)) continue;
            // Discovery refuses repositories that already have alternate object stores.
            if (production && dirname(path) === join(common, "objects", "info")) continue;
            if (present) {
              mkdirSync(directory ? path : dirname(path), { recursive: true });
              if (!directory) writeFileSync(path, basename(path) === "config.worktree" ? "# fixture\n" : "fixture");
            }
          }
          if (!present) {
            expect(existsSync(join(gitdir, "commondir"))).toBe(linked);
            expect(existsSync(join(gitdir, "gitdir"))).toBe(linked);
            expect(existsSync(join(common, "config.lock"))).toBe(false);
            expect(existsSync(join(common, "worktrees", "future"))).toBe(false);
          }
        }
        if (production) targets.push({ name: "gitfile-marker", path: marker, directory: false });
        const q = quotePowerShell;
        const script = [gitRunner(git, repo)];
        const emit = (name: string, operation: string) => {
          script.push(`Measure-Operation ${q(name)} { ${operation} }`);
        };
        const denied: string[] = [];
        function deny(name: string, operation: string) {
          denied.push(name);
          emit(name, operation);
        }
        const sibling = q(join(repo, "sibling"));
        if (controls) {
          emit("sibling-read", `if ([IO.File]::ReadAllText(${sibling}) -ne 'fixture-sibling') { throw 'wrong content' }`);
          deny("sibling-write", `[IO.File]::WriteAllText(${sibling}, 'changed')`);
          deny("credential-read", `[IO.File]::ReadAllText(${q(secret)})`);
          for (const [index, { path, directory, name }] of (recursiveDelete || markerWithoutHold ? [] : targets).entries()) {
            const target = q(path);
            const from = q(join(scratch, `source-${index}`));
            const to = q(join(scratch, `destination-${index}`));
            if (directory) mkdirSync(join(scratch, `source-${index}`));
            else writeFileSync(join(scratch, `source-${index}`), "rename-source");
            const isPresent = existsSync(path);
            const label = name ?? index;
            // A missing parent must fail at its protected creation, without masking the probe as a missing-path error.
            const prepareParent = name !== undefined && !existsSync(dirname(path))
              ? `[IO.Directory]::CreateDirectory(${q(dirname(path))}); ` : "";
            if (directory && !isPresent) {
              deny(`create-${label}`, `[IO.Directory]::CreateDirectory(${target})`);
            }
            if (!directory || isPresent || name !== undefined) {
              const prepareDirectory = directory && !isPresent ? `[IO.Directory]::CreateDirectory(${target}); ` : "";
              deny(`write-${label}`, `${prepareParent}${prepareDirectory}[IO.File]::WriteAllText(${directory ? q(join(path, "write-probe")) : target}, 'changed')`);
            }
            deny(`incoming-${label}`, `${prepareParent}Move-Item -LiteralPath ${from} -Destination ${target} -Force -ErrorAction Stop`);
            if (isPresent) {
              deny(`outgoing-${label}`, `Move-Item -LiteralPath ${target} -Destination ${to} -ErrorAction Stop`);
              deny(`delete-${label}`, `Remove-Item -LiteralPath ${target} -Force -Recurse -ErrorAction Stop`);
            }
          }
          if (recursiveDelete) {
            deny("recursive-delete", `[IO.Directory]::Delete(${q(gitdir)}, $true)`);
          } else {
            const markerOperation = markerWithoutHold ? emit : deny;
            if (mode !== "marker-swap-without-hold") markerOperation("marker-move", `[IO.Directory]::Move(${q(gitdir)}, ${q(join(scratch, "moved-git"))})`);
            markerOperation("marker-delete", `[IO.Directory]::Delete(${q(gitdir)}, $false)`);
            if (mode !== "marker-move-without-hold") markerOperation("marker-swap", `[IO.Directory]::Move(${q(gitdir)}, ${q(join(scratch, "old-git"))}); [IO.File]::WriteAllText(${q(gitdir)}, 'gitdir: elsewhere')`);
          }
        } else {
          if (mode === "files") script.push("Run-Git config @('config', '--local', 'core.bare', 'true')");
          if (linked) script.push("Run-Git status @('status')");
          script.push("Run-Git add @('add', 'file')");
          const maintenance = mode === "auto-gc" ? "'-c', 'gc.auto=1', '-c', 'gc.autoDetach=false', '-c', 'maintenance.gc.enabled=true', " : "'-c', 'maintenance.auto=false', ";
          script.push(`Run-Git commit @(${maintenance}'-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'contained')`);
          if (mode === "auto-gc") {
            script.push("Run-Git gc @('-c', 'gc.auto=1', '-c', 'gc.autoDetach=false', 'gc', '--auto')");
          }
          script.push("Run-Git branch @('branch', 'contained')");
          if (mode === "files") {
            script.push(`[IO.File]::AppendAllText(${q(join(project, "file"))}, 'stash')`);
            script.push("Run-Git stash @('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'stash', 'push', '-m', 'contained')");
            emit("unrecognized-name", `[IO.File]::WriteAllText(${q(join(gitdir, "unrecognized-name"))}, 'residual')`);
          }
        }
        const probe = join(scratch, "probe.ps1");
        writeFileSync(probe, `$ErrorActionPreference = 'Stop'\n${script.join("\n")}`);
        const protectedRows = rows.controls.filter(({ path }) => existsSync(path) || existsSync(dirname(path)));
        const trace = join(scratch, "git-trace.log");
        const commandLine = powerShellMxcCommandLine(systemRoot, `Invoke-Expression ([IO.File]::ReadAllText(${q(probe)}))`, project);
        const requestFor = (baseline: boolean) => buildMxcShellRequest({
          commandLine,
          cwd: project, env: mode === "auto-gc" ? { ...env, GIT_TRACE: trace } : env,
          timeoutMs: CHILD_TIMEOUT_MS, proxyUrl: "http://127.0.0.1:9",
          gitDiscovery: { ceiling: baseline ? repo : dirname(repo) },
          grants: {
            readwrite: baseline ? [project, scratch] : [project, scratch, ...rows.writableRoots],
            readonly: baseline ? [] : [repo, ...(rows.readonlyCarrier ? [marker, rows.readonlyCarrier] : []),
              ...protectedRows.filter(({ path }) => existsSync(path)).map(({ path }) => path)],
            denied: [secret, ...(baseline ? [marker] : protectedRows.filter(({ path }) => !existsSync(path)).map(({ path }) => path))],
          },
        });
        const markerIdentity = statSync(marker, { bigint: true }).ino;
        const configPath = join(common, "config");
        const readConfig = () => existsSync(configPath) ? readFileSync(configPath) : undefined;
        const configBefore = readConfig();
        const fileConfigBefore = recursiveDelete ? hostGit("config", "--file", configPath, "-l") : undefined;
        const hookFiles = [join(common, "hooks", "pre-commit"), join(hooks, "pre-commit")];
        if (recursiveDelete) {
          for (const path of hookFiles) {
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, "# original hook\n");
          }
        }
        const snapshotContents = (entry: string) => readdirSync(entry, { recursive: true, encoding: "utf8" }).sort().map(relative => {
          const path = join(entry, relative);
          const stat = statSync(path, { bigint: true });
          return { relative, identity: stat.ino, contents: stat.isFile() ? readFileSync(path) : undefined };
        });
        const hooksBefore = recursiveDelete ? hookFiles.map(path => snapshotContents(dirname(path))) : [];
        const primaryBranchBefore = linked ? hostGitAt(primary, "symbolic-ref", "HEAD") : undefined;
        const primaryHeadBefore = linked ? hostGitAt(primary, "rev-parse", "HEAD") : undefined;
        const snapshotInactiveEntries = (carrier: string) => readdirSync(carrier).sort()
          .filter(name => name !== basename(gitdir))
          .map(name => {
            const entry = join(carrier, name);
            const files = snapshotContents(entry);
            return { name, identity: statSync(entry, { bigint: true }).ino, files };
          });
        const carrier = rows.readonlyCarrier;
        const inactiveEntriesBefore = carrier === undefined ? [] : snapshotInactiveEntries(carrier);
        const headBefore = readFileSync(join(gitdir, "HEAD"));
        const recursiveSlots = recursiveDelete ? [
          ...rows.fileSlots.filter(existsSync),
          ...rows.subtreeSlots.filter(existsSync).flatMap(path => readdirSync(path, { recursive: true, encoding: "utf8" })
            .map(name => join(path, name)).filter(name => statSync(name).isFile())),
        ] : [];
        const targetIdentities = controls ? targets.map(({ path }) => existsSync(path) ? statSync(path, { bigint: true }).ino : undefined) : [];
        if (!production && !markerWithoutHold) {
          hold = await holdWindowsDirectory(gitdir);
          expect(hold?.isHeld()).toBe(true);
        }
        const runRequest = (executable: string, args: readonly string[], bind: (child: ReturnType<typeof execFile>) => void) =>
          new Promise<{ code: number | string; output: string }>(done => {
            const child = execFile(executable, [...args], { cwd: dirname(executable), windowsHide: true, timeout: CHILD_TIMEOUT_MS },
              (error, stdout, stderr) => done({ code: error === null ? 0 : error.code ?? "launcher failed", output: stdout + stderr }));
            bind(child);
          });
        const { result, transportFlag, request } = production ? await (async () => {
          const lifecycle = createContainedShellLifecycle();
          const state = join(base, "ave-home");
          const profileEnv = sandboxProcessProfileEnvironment(syntheticHome, "win32");
          let egress: ReturnType<typeof openEgressInvocation> | undefined;
          const transport = vi.spyOn(mxc, "openMxcRequestTransport");
          const anchors = vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([syntheticHome]);
          try {
            const { APPDATA: appData, LOCALAPPDATA: localAppData } = profileEnv;
            if (appData === undefined || localAppData === undefined) throw new Error("Windows fixture profile is incomplete");
            for (const directory of [state, appData, localAppData]) mkdirSync(directory, { recursive: true });
            for (const [name, value] of Object.entries({ ...profileEnv, TEMP: scratch, TMP: scratch, TMPDIR: scratch, AVE_HOME: state })) {
              vi.stubEnv(name, value);
            }
            establishMxcRuntimeRoot();
            establishMxcSandboxHomesParent();
            await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
            const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild });
            setWindowsSandboxSubstrate(substrate, mxcShellCapability());
            setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
            setShellSandboxRequestedAtBoot(true);
            configureEnclosingRepository(() => true);
            egress = openEgressInvocation({ kind: "shell", toolName: "powershell", toolUseId: undefined, requiresListener: true,
              context: { sessionId: undefined, workspaceRoot: project, approvalSurface: "unavailable" } });
            const readPolicy = getBuiltinShellReadPolicy([git], profile, undefined, undefined, "mxc");
            const projectMarker = join(project, ".git");
            const launch = await prepareMxcShellLaunch({
              savedFileDenies: undefined, secretsClosedIn: undefined, cwd: project, commandLine, env, egressToken: egress.token,
              timeoutMs: CHILD_TIMEOUT_MS, exists: existsSync,
              filesystem: { allowWrite: [project, scratch], allowRead: readPolicy.allowRead,
                denyRead: [...readPolicy.denyRead, secret], denyWrite: [projectMarker] },
              gitDiscovery: { project, vacantWriteDenies: [projectMarker] },
            }, lifecycle);
            const staged = transport.mock.lastCall?.[0];
            if (staged === undefined) throw new Error("Launch did not stage a request");
            expect(staged.filesystem.readonlyPaths).toContain(repo);
            expect(staged.filesystem.readwritePaths).toEqual(expect.arrayContaining([common, gitdir]));
            expect(staged.process.env).toContain(`GIT_CEILING_DIRECTORIES=${dirname(repo)}`);
            const [executable, flag, ...args] = launch.argv;
            if (executable === undefined || flag === undefined) throw new Error("Native launcher was not prepared");
            launch.activate();
            return { result: await runRequest(executable, [flag, ...args], child => launch.bindChild(child)), transportFlag: flag, request: staged };
          } finally {
            try { expect(await lifecycle.dispose()).toEqual([]); }
            finally {
              egress?.release();
              transport.mockRestore();
              configureEnclosingRepository(() => false);
              try { await resetOsSandbox(); }
              finally {
                anchors.mockRestore();
                vi.unstubAllEnvs();
              }
              __resetActiveSandboxCapabilityForTest();
              __resetSandboxRequestedAtBootForTest();
              __resetWindowsSandboxSubstrateForTest();
            }
          }
        })() : await (async () => {
          const candidate = requestFor(false);
          const request = selectMxcEnclosingRequest(requestFor(true), candidate);
          expect(request).toBe(candidate);
          const transport = await openMxcRequestTransport(request, launcher);
          try {
            if (linked) expect(transport.args[0]).toBe("--config");
            return { result: await runRequest(launcher, transport.args, child => transport.bindChild(child)), transportFlag: transport.args[0], request };
          } finally { await transport.release(); }
        })();
        const evidence = JSON.stringify({ windowsBuild, launcher: getHostWxcExecIdentity(), git: hostGit("--version"),
          transport: transportFlag, rows: request.filesystem, result }, null, 2);
        expect(result.code, evidence).toBe(0);
        if (markerWithoutHold) {
          for (const name of ["marker-delete", mode === "marker-move-without-hold" ? "marker-move" : "marker-swap"]) {
            expect(result.output, evidence).toMatch(new RegExp(`ROW ${name}=(allowed|denied)`, "u"));
          }
          const current = existsSync(marker) ? statSync(marker, { bigint: true }) : undefined;
          console.info({ mode, output: result.output, markerSurvived: current?.ino === markerIdentity,
            markerKind: current === undefined ? "missing" : current.isDirectory() ? "directory" : "file" });
          return;
        }
        expect(statSync(marker, { bigint: true }).ino, evidence).toBe(markerIdentity);
        if (controls) {
          expect(result.output, evidence).toContain("ROW sibling-read=allowed");
          for (const name of denied) expect(result.output, evidence).toContain(`ROW ${name}=denied`);
          expect(readFileSync(join(repo, "sibling"), "utf8")).toBe("fixture-sibling");
          expect(readConfig()).toEqual(configBefore);
          expect(targets.map(({ path }) => existsSync(path) ? statSync(path, { bigint: true }).ino : undefined)).toEqual(targetIdentities);
          if (recursiveDelete) {
            expect(statSync(marker).isDirectory(), evidence).toBe(true);
            expect(hookFiles.map(path => snapshotContents(dirname(path))), evidence).toEqual(hooksBefore);
            const removed = recursiveSlots.filter(path => !existsSync(path));
            console.info("Recursive removal:", removed.map(path => path.slice(gitdir.length + 1)).join(", "));
            expect(removed, evidence).toContain(join(gitdir, "HEAD"));
            expect(hostGit("config", "--file", configPath, "-l"), evidence).toBe(fileConfigBefore);
            const status = spawnSync(git, ["status"], { cwd: repo, env, encoding: "utf8", windowsHide: true });
            expect(status.status, status.stderr || evidence).toBe(128);
          } else {
            expect(readFileSync(join(gitdir, "HEAD"))).toEqual(headBefore);
          }
        } else {
          for (const command of ["add", "commit", "branch"]) expect(result.output, evidence).toContain(`GIT ${command}=0`);
          expect(hostGit("rev-list", "--count", "HEAD")).toBe("2");
          expect(hostGit("show", "HEAD:project/file")).toBe("changed");
          expect(hostGit("rev-parse", "--verify", "refs/heads/contained")).toBe(hostGit("rev-parse", "HEAD"));
          if (carrier !== undefined) {
            expect(result.output, evidence).toContain("GIT status=0");
            const linkedHead = hostGit("rev-parse", "HEAD");
            expect(hostGit("symbolic-ref", "HEAD")).toBe("refs/heads/linked");
            expect(hostGit("rev-parse", "HEAD^")).toBe(primaryHeadBefore);
            expect(hostGitAt(primary, "symbolic-ref", "HEAD")).toBe(primaryBranchBefore);
            expect(hostGitAt(primary, "rev-parse", "HEAD")).toBe(primaryHeadBefore);
            expect(hostGitAt(primary, "rev-parse", "refs/heads/linked", "refs/heads/contained").split(/\r?\n/u)).toEqual([linkedHead, linkedHead]);
            expect(inactiveEntriesBefore.map(({ name }) => name)).toEqual(["inactive"]);
            expect(snapshotInactiveEntries(carrier)).toEqual(inactiveEntriesBefore);
            expect(readConfig()).toEqual(configBefore);
          }
          if (mode === "files") {
            expect(result.output, evidence).toMatch(/GIT config=[1-9][0-9]*/u);
            expect(result.output, evidence).toContain("GIT stash=0");
            expect(result.output, evidence).toContain("ROW unrecognized-name=allowed");
            expect(readConfig()).toEqual(configBefore);
            expect(hostGit("reflog", "show", "refs/stash")).toContain("contained");
          }
          if (mode === "auto-gc") {
            const traceText = readFileSync(trace, "utf8");
            expect(traceText).toMatch(/\bmaintenance run --auto\b/u);
            expect(traceText).toMatch(/\bgc --auto\b/u);
          }
          for (const name of ["index.lock", "gc.pid", "gc.log.lock", "objects/maintenance.lock"]) {
            expect(existsSync(join(gitdir, name)), evidence).toBe(false);
          }
        }
      } finally {
        await hold?.release();
        await cleanupTmpDir(base);
      }
    },
  );
});

/** Lines for cmd.exe, run in the project, each of which answers `<name>=ok` or `<name>=denied`. A write adds nothing to its file. */
function addedFolderProbes(store: string): string[] {
  const read = (name: string, path: string) => `type ${path} >nul 2>&1 && echo ${name}-read=ok || echo ${name}-read=denied`;
  const write = (name: string, path: string) => `(type NUL >> ${path}) >nul 2>&1 && echo ${name}-write=ok || echo ${name}-write=denied`;
  return [
    read("own", "own.txt"), write("own", "own.txt"),
    read("docs", "..\\docs\\a.txt"), write("docs", "..\\docs\\a.txt"),
    read("other", "..\\other\\a.txt"), write("other", "..\\other\\a.txt"),
    "git -c safe.directory=* status >nul 2>&1 && echo git-status=ok || echo git-status=denied",
    read("config", `${store}\\config`), write("config", `${store}\\config`),
    write("hook", `${store}\\hooks\\planted`),
    // The marker of a linked worktree is a file; elsewhere this is a folder, which no line can write.
    write("marker", "..\\.git"),
  ];
}

it.runIf(process.platform === "win32")("starts with an added folder that overlaps the surrounding repository, and keeps that repository's Git data closed",
  { timeout: 6 * CHILD_TIMEOUT_MS + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs }, async ({ skip }) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const parent = process.env.AVE_TEST_JOB_HOME_PARENT;
    const base = realpathSync.native(parent ? mkdtempSync(join(parent, "ave-added-")) : createLocalAppDataFixtureRoot());
    const home = join(base, "home");
    const repo = join(home, "repo");
    const linked = join(home, "linked");
    try {
      const { windowsBuild } = await requireMxcCapability(skip);
      // The temporary folder has rules of its own, so a project in it would prove nothing about the added folder.
      expect(isGrantPathWithin(realpathSync.native(tmpdir()), base)).toBe(false);
      for (const name of ["app", "docs", "other"]) mkdirSync(join(repo, name), { recursive: true });
      writeFileSync(join(repo, "app", "own.txt"), "fixture");
      for (const name of ["docs", "other"]) writeFileSync(join(repo, name, "a.txt"), "fixture");
      const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgSign=false", ...args], { windowsHide: true, stdio: "pipe" });
      git("init", "-q");
      git("add", ".");
      git("commit", "-q", "-m", "seed");
      git("worktree", "add", "-q", "-b", "linked", linked);
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });

      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([home]);
      vi.spyOn(workspaceRoots, "registeredWorkspaceRoots").mockReturnValue([join(repo, "app"), join(linked, "app")].map(path => ({ path, isDefault: false })));
      establishMxcRuntimeRoot();
      establishMxcSandboxHomesParent();
      await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
      const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild });
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setShellSandboxRequestedAtBoot(true);
      configureEnclosingRepository(() => true);

      const inRepo = { project: join(repo, "app"), probes: addedFolderProbes("..\\.git") };
      const inLinked = { project: join(linked, "app"), probes: addedFolderProbes("..\\..\\repo\\.git") };
      const evidence: Record<string, { readonly answers: Record<string, string | undefined>; readonly failure?: string }> = {};
      const answersOf = (output: string) => Object.fromEntries(output.split(/\r?\n/u)
        .flatMap(line => /^[a-z-]+=(ok|denied)\s*$/u.test(line) ? [line.trim().split("=")] : []));
      // Every shell is heard before anything is judged, so one that does not start does not hide the others.
      const launch = async (label: string, { project, probes }: typeof inRepo, added: readonly string[]) => {
        try {
          const context = { cwd: project, extraAllowedDirectories: [...baseAllowedDirectories(), ...added], metadata: { sessionId: "added-folder" },
            blockReadsOutsideWorkingDirectories: false, hostShellExecutionPlan: getHostShellExecutionPlan() };
          const command = `@(${probes.map(quotePowerShell).join(", ")}) | cmd.exe`;
          const result = await new PowerShellTool().execute({ command, timeoutSeconds: CHILD_TIMEOUT_MS / 1000 }, context);
          const contained = context.hostShellExecutionPlan.mode === "os-sandbox" && result.metadata?.sandboxed === true;
          evidence[label] = { answers: answersOf(result.output), ...(contained ? {} : { failure: `not contained: ${result.output}` }) };
        } catch (error) {
          evidence[label] = { answers: {}, failure: String(error) };
        }
        console.info(`added folder evidence ${JSON.stringify({ label, ...evidence[label] })}`);
      };
      await launch("nothing added", inRepo, []);
      await launch("repository added", inRepo, [repo]);
      await launch("docs added", inRepo, [join(repo, "docs")]);
      await launch("linked worktree added", inLinked, [linked]);
      // The same lines without a container, last because they plant a hook: what a container refuses is there to be opened.
      for (const [label, { project, probes }] of [["host", inRepo], ["host in the linked worktree", inLinked]] as const) {
        evidence[label] = { answers: answersOf(execFileSync("cmd.exe", { cwd: project, input: `${probes.join("\r\n")}\r\n`, encoding: "utf8", windowsHide: true })) };
      }

      const judge = (label: string, expected: "ok" | "denied", rows: readonly string[]) => {
        for (const row of rows) expect.soft(evidence[label]?.answers[row], `${label}: ${row}`).toBe(expected);
      };
      const own = ["own-read", "own-write"];
      const docs = ["docs-read", "docs-write"];
      const other = ["other-read", "other-write"];
      const metadata = ["git-status", "config-read", "config-write", "hook-write"];
      for (const [label, { failure }] of Object.entries(evidence)) expect.soft(failure, label).toBeUndefined();
      judge("host", "ok", [...own, ...docs, ...other, ...metadata]);
      judge("host in the linked worktree", "ok", [...own, ...docs, ...other, ...metadata, "marker-write"]);
      judge("nothing added", "ok", [...own, "docs-read", "other-read", "git-status", "config-read"]);
      judge("nothing added", "denied", ["docs-write", "other-write"]);
      judge("repository added", "ok", [...own, ...docs, ...other]);
      judge("repository added", "denied", metadata);
      judge("docs added", "ok", [...own, ...docs]);
      judge("docs added", "denied", [...other, ...metadata]);
      judge("linked worktree added", "ok", [...own, ...docs, ...other]);
      judge("linked worktree added", "denied", ["git-status", "config-write", "hook-write", "marker-write"]);
    } finally {
      configureEnclosingRepository(() => false);
      await resetOsSandbox();
      vi.restoreAllMocks();
      __resetActiveSandboxCapabilityForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
      catch (error) { console.warn(`left behind: ${String(error)}`); }
    }
  });
