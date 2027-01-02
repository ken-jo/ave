import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ts } from "ts-morph";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitFixtureEnv } from "../../__tests__/support/git-fixture-env.mjs";
import { shellQuote } from "../../lib/shell-resolver.js";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";
import { buildHostGitArgs, holdSandboxGitWrites, isHostGitWorkspaceAvailable } from "../host-git.js";
import * as hostWorkspaceGate from "../host-workspace-gate.js";

describe("host Git configuration floor", () => {
  it("applies the mandatory floor after caller configuration without changing command arguments", () => {
    const args = buildHostGitArgs(["-C", "/project", "status"], {
      configArgs: ["-c", "core.fsmonitor=untrusted-monitor", "-c", "safe.bareRepository=all"],
      disabledHooksPath: "/host/empty",
    });
    expect(args.slice(0, 10)).toEqual([
      "-c", "core.fsmonitor=untrusted-monitor", "-c", "safe.bareRepository=all",
      "-c", "safe.bareRepository=explicit", "-c", "core.fsmonitor=false",
      "-c", "core.hooksPath=/host/empty",
    ]);
    expect(args.slice(-3)).toEqual(["-C", "/project", "status"]);
    // Then every hook event, switched off as a whole.
    const events = args.slice(10, -3);
    expect(events.filter((_, index) => index % 2 === 0).every(arg => arg === "-c")).toBe(true);
    const switched = events.filter((_, index) => index % 2 === 1);
    expect(switched.every(entry => /^hook\.[a-z0-9-]+\.enabled=false$/u.test(entry))).toBe(true);
    expect(switched).toEqual(expect.arrayContaining(["prepare-commit-msg", "post-commit", "reference-transaction", "post-checkout", "post-merge", "post-index-change"].map(event => `hook.${event}.enabled=false`)));
  });

  it("uses the null device when no owned empty directory is supplied", () => {
    expect(buildHostGitArgs(["--version"])).toContain(`core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`);
  });
});

describe("host Git workspace ordering", () => {
  let root: string;
  const releases: Array<() => void> = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ave-host-git-order-"));
  });
  afterEach(() => {
    for (const release of releases.splice(0)) release();
    rmSync(root, { recursive: true, force: true });
  });

  function hold(roots: readonly string[]): () => void {
    const release = holdSandboxGitWrites(roots);
    releases.push(release);
    return release;
  }

  it("refuses a workspace the host workspace gate refuses, with no hold on it", () => {
    const project = join(root, "project");
    mkdirSync(project);
    const gate = vi.spyOn(hostWorkspaceGate, "isHostWorkspaceConsumable").mockImplementation(workspace => workspace !== project);
    try {
      expect(isHostGitWorkspaceAvailable(project)).toBe(false);
      expect(isHostGitWorkspaceAvailable(join(root, "sibling"))).toBe(true);
    } finally {
      gate.mockRestore();
    }
    expect(isHostGitWorkspaceAvailable(project)).toBe(true);
  });

  it("blocks exact, ancestor and descendant workspaces while preserving independent siblings", () => {
    const project = join(root, "project");
    mkdirSync(project);
    const release = hold([project]);
    expect(isHostGitWorkspaceAvailable(project)).toBe(false);
    expect(isHostGitWorkspaceAvailable(root)).toBe(false);
    expect(isHostGitWorkspaceAvailable(join(project, "src"))).toBe(false);
    expect(isHostGitWorkspaceAvailable(join(root, "project-sibling"))).toBe(true);
    release();
    expect(isHostGitWorkspaceAvailable(project)).toBe(true);
  });

  it("retains overlapping failed-cleanup holds until their own idempotent release", () => {
    const firstRelease = hold([root]);
    const failedCleanupRelease = hold([join(root, "src")]);
    firstRelease();
    firstRelease();
    expect(isHostGitWorkspaceAvailable(root)).toBe(false);
    expect(isHostGitWorkspaceAvailable(join(root, "src", "nested"))).toBe(false);
    expect(isHostGitWorkspaceAvailable(join(root, "independent"))).toBe(true);
    failedCleanupRelease();
    failedCleanupRelease();
    expect(isHostGitWorkspaceAvailable(root)).toBe(true);
  });

  it("resolves physical aliases for holds and queries, including not-yet-created descendants", () => {
    const physical = join(root, "physical");
    const alias = join(root, "alias");
    mkdirSync(physical);
    symlinkSync(physical, alias, process.platform === "win32" ? "junction" : "dir");
    const release = hold([join(alias, "future")]);
    expect(isHostGitWorkspaceAvailable(physical)).toBe(false);
    expect(isHostGitWorkspaceAvailable(join(physical, "future", "nested"))).toBe(false);
    expect(isHostGitWorkspaceAvailable(join(alias, "future"))).toBe(false);
    expect(isHostGitWorkspaceAvailable(join(physical, "sibling"))).toBe(true);
    release();
    expect(isHostGitWorkspaceAvailable(join(alias, "future"))).toBe(true);
  });

  it("refuses unresolved query identities while another hold is unsettled", () => {
    hold([root]);
    const dangling = join(root, "dangling");
    symlinkSync(join(root, "missing"), dangling, process.platform === "win32" ? "junction" : "dir");
    expect(isHostGitWorkspaceAvailable(dangling)).toBe(false);
  });

  it("does not hold any workspace for an empty write-root list", () => {
    const release = hold([]);
    expect(isHostGitWorkspaceAvailable(root)).toBe(true);
    release();
    release();
    expect(isHostGitWorkspaceAvailable(root)).toBe(true);
  });
});

describe.runIf(process.platform === "darwin" || process.platform === "linux")("host Git with real repositories", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ave-host-git-"));
    env = { ...gitFixtureEnv(root), GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function git(cwd: string, args: string[], hardened = false) {
    const result = spawnSync("git", hardened ? buildHostGitArgs(args) : args, { cwd, env, encoding: "utf8", timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs });
    if (result.error) throw result.error;
    return result;
  }

  function requireGit(cwd: string, args: string[]): void {
    const result = git(cwd, args);
    expect(result.status, result.stderr).toBe(0);
  }

  function program(path: string, text: string): void {
    writeFileSync(path, `#!/bin/sh\n${text}\n`);
    chmodSync(path, 0o755);
  }

  it("proves a planted bare monitor executes before the floor and is blocked after it", () => {
    const planted = join(root, "non-repository-root");
    mkdirSync(planted);
    requireGit(planted, ["init", "--bare", "--quiet"]);
    // A discovered bare layout can claim an ordinary working tree in its config.
    requireGit(planted, ["config", "core.bare", "false"]);
    requireGit(planted, ["config", "core.worktree", planted]);
    writeFileSync(join(planted, "tracked.txt"), "fixture\n");
    requireGit(planted, ["add", "tracked.txt"]);
    const monitor = join(root, "monitor");
    const marker = join(root, "monitor-ran");
    program(monitor, `printf executed > ${shellQuote(marker)}; printf "token\\0"`);
    requireGit(planted, ["config", "core.fsmonitor", monitor]);

    const before = git(planted, ["status", "--porcelain"]);
    expect(before.status, before.stderr).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("executed");
    rmSync(marker);

    const hardened = git(planted, ["status", "--porcelain"], true);
    expect(hardened.status).not.toBe(0);
    expect(hardened.stderr).toContain("safe.bareRepository");
    expect(existsSync(marker)).toBe(false);

    // An explicitly selected store is still usable, with its monitor disabled.
    const explicit = git(planted, [`--git-dir=${planted}`, `--work-tree=${planted}`, "status", "--porcelain"], true);
    expect(explicit.status, explicit.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("neutralizes a repository hook while preserving normal host commits", () => {
    requireGit(root, ["init", "--quiet"]);
    const marker = join(root, "hook-ran");
    program(join(root, ".git", "hooks", "pre-commit"), `printf executed > ${shellQuote(marker)}; exit 1`);
    const before = git(root, ["commit", "--quiet", "--allow-empty", "-m", "fixture"]);
    expect(before.status).not.toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("executed");
    rmSync(marker);
    const after = git(root, ["commit", "--quiet", "--allow-empty", "-m", "fixture"], true);
    expect(after.status, after.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("host git starts only where the hold is asked", () => {
  const src = fileURLToPath(new URL("../../", import.meta.url));
  /** The one start, and the one caller that asks the hold for a plan the shell tool runs later. */
  const ASKS_THE_HOLD = new Set(["shared/host-git.ts", "permissions/verified-shell-command.ts"]);
  const HOST_GIT_RESOLUTION = /\b(?:resolveHostGit|withHostGitLaunch|withHostGitRecovery|discoverHostGitAsync)\b|["'][^"'\n]*\/host-git-executable\.js["']/u;
  const DIRECT_PROCESS_START = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(/gu;
  const PROCESS_IMPORT = /^\s*import\s+(?!type\b)[^;]*from\s+["'](?:node:)?child_process["']|\b(?:require|import)\s*\(\s*["'](?:node:)?child_process["']/mu;
  /** Launch entry points that can take a caller-supplied executable or command. */
  const PROCESS_LAUNCH_WRAPPERS = [
    ["hooks/script-hook-runner.ts", "runHookChain"],
    ["hooks/script-hook-runner.ts", "runOneHookScript"],
    ["main/codex-conversation-runtime.ts", "spawnCodexAppServer"],
    ["main/codex-native-spawn.ts", "spawnCodexNative"],
    ["main/document-engine-system-command.ts", "runDocumentEngineSystemCommand"],
    ["main/editor-command.ts", "launchEditor"],
    ["main/managed-child-processes.ts", "_spawnGatedManagedProcessForTest"],
    ["main/managed-child-processes.ts", "spawnGatedManagedProcess"],
    ["main/managed-child-processes.ts", "spawnManaged"],
    ["main/tailnet-cli.ts", "runTailscaleCommand"],
    ["main/windows-job-launcher.ts", "spawnWindowsJobProcess"],
    ["marketplace/git/global-config.ts", "readCopiedCredentialConfig"],
    ["marketplace/git/run-git.ts", "GitRunner"],
    ["mcp/mcp-client.ts", "McpClient"],
    ["permissions/confined-child.ts", "spawnConfinedChild"],
    ["permissions/confined-child.ts", "spawnMxcConfinedChild"],
    ["permissions/judge/external-judge.ts", "ExternalJudge"],
    ["permissions/mxc-extension-process.ts", "_spawnMxcExtensionProcessForTest"],
    ["permissions/mxc-extension-process.ts", "spawnMxcExtensionProcess"],
    ["permissions/mxc-extension-process.ts", "spawnMxcExtensionProcessForDiagnostics"],
    ["permissions/worker-spawn.ts", "spawnWorker"],
    ["plugins/isolation/child-loopback-link.ts", "serveStdioRelay"],
    ["plugins/isolation/mxc-plugin-child.ts", "spawnMxcPluginChild"],
    ["plugins/isolation/out-of-process-plugin.ts", "spawnConfinedPluginChild"],
    ["sandbox/wrap-bundled-command.ts", "spawnMxcBundledHolder"],
    ["shared/host-git-probe.ts", "runGitProbeAsync"],
    ["shared/host-git-probe.ts", "runGitProbeSync"],
    ["shared/host-git-probe.ts", "runWorkspaceGitProbe"],
    ["shared/host-git.ts", "spawnHostGitIfWorkspaceFree"],
    ["shared/sync-process.ts", "execProcessSync"],
    ["shared/sync-process.ts", "spawnProcessSync"],
    ["tools/shell-tools.ts", "_spawnPowerShellForTest"],
    ["tools/shell-tools.ts", "spawnWithSandbox"],
  ] as const;
  const WRAPPED_PROCESS_START = new RegExp(`\\b(?:${PROCESS_LAUNCH_WRAPPERS.map(([, wrapper]) => wrapper).join("|")})\\b`, "gu");
  // Discovery probes installations, the marketplace owns its runner, and workspace calls use the guarded shared launch.
  const APPROVED_LAUNCH_WRAPPERS: ReadonlyMap<string, readonly string[]> = new Map([
    ["shared/host-git-executable.ts", ["runGitProbeAsync", "runGitProbeSync"]],
    ["marketplace/git/marketplace-git.ts", ["GitRunner", "readCopiedCredentialConfig"]],
    ["memory/project-agents-md.ts", ["spawnHostGitIfWorkspaceFree"]],
    ["permissions/verified-shell-command.ts", ["runWorkspaceGitProbe"]],
    ["work-board/workflow/host-git.ts", ["spawnHostGitIfWorkspaceFree"]],
  ]);
  const productSources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? entry.name === "__tests__" ? [] : productSources(join(dir, entry.name))
    : /\.tsx?$/u.test(entry.name) && !/\.d\.ts$/u.test(entry.name) ? [join(dir, entry.name)] : []);
  const tree = (): Map<string, string> => new Map(productSources(src).map(file => [relative(src, file).split(sep).join("/"), readFileSync(file, "utf8")]));

  const SHELL_TOOLS = "tools/shell-tools.ts";
  const FOREGROUND = "foreground Bash";
  const POSIX_BACKGROUND = "direct POSIX background Bash";
  const WINDOWS_BACKGROUND = "Windows native background job";
  const WINDOWS_CONTAINED = "Windows contained PowerShell";
  const POSIX_LAUNCH_BRIDGE = "tools/mxc-posix-shell-launch.ts";
  const printer = ts.createPrinter({ removeComments: true });

  function findNode<T extends ts.Node>(root: ts.Node | undefined, matches: (node: ts.Node) => node is T): T | undefined {
    if (root === undefined || matches(root)) return root;
    return ts.forEachChild(root, child => findNode(child, matches));
  }

  function arrowBody(node: ts.Node | undefined): ts.Block | undefined {
    return node && ts.isArrowFunction(node) && ts.isBlock(node.body) ? node.body : undefined;
  }
  const uncheckedLaunch = (route: string) => `${SHELL_TOOLS}: ${route} lacks a synchronous availability check at launch`;

  const missingImageHold = (route: string) => `${SHELL_TOOLS}: ${route} lacks a synchronous image hold at launch`;

  function bashLaunchProblems(sources: ReadonlyMap<string, string>): string[] {
    const parse = (path: string) => ts.createSourceFile(path, sources.get(path) ?? "", ts.ScriptTarget.Latest, true);
    const shellSource = parse(SHELL_TOOLS);
    const print = (node: ts.Node | undefined) => node === undefined ? "" : printer.printNode(ts.EmitHint.Unspecified, node, shellSource);
    const shellFunction = (name: string) => shellSource.statements.find((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === name);
    const launch = (name: string) => findNode(shellFunction(name), (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "launch")?.initializer;
    const shell = printer.printFile(shellSource);
    const bash = shell.slice(shell.indexOf("export class BashTool"), shell.indexOf("function reportedHostCwd("));
    const backgroundLaunch = launch("spawnBackground");
    const background = backgroundLaunch && ts.isArrowFunction(backgroundLaunch)
      && !backgroundLaunch.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)
      ? arrowBody(backgroundLaunch) : undefined;
    const childIndex = background?.statements.findIndex(statement => ts.isVariableStatement(statement)
      && statement.declarationList.declarations.some(declaration => declaration.name.getText() === "child")) ?? -1;
    const backgroundSpawn = /^const child = spawnWithImageHold\(releaseImages, \(\): ChildProcess => process\.platform === "win32"\s*\?\s*spawnWindowsJobProcess\(shell\.cmd, \[\.\.\.argv\], \{ cwd, env \}, hold\)\s*:\s*spawn\(shell\.cmd, \[\.\.\.argv\], \{/u.test(print(background?.statements[childIndex]));
    const imageHold = "const releaseImages = holdPreparedWindowsNativeImages(prepared);";
    const backgroundHold = print(background?.statements[childIndex - 1]) === imageHold;
    const beforeChild = background?.statements[childIndex - (backgroundHold ? 2 : 1)];
    const preceding = print(beforeChild);
    const shared = preceding === "assertPreparedShellAvailable(prepared);"
      || (beforeChild !== undefined && ts.isTryStatement(beforeChild)
        && beforeChild.finallyBlock === undefined
        && /^\{\s*assertPreparedShellAvailable\(prepared\);\s*\}$/u.test(print(beforeChild.tryBlock))
        && beforeChild.catchClause?.variableDeclaration?.name.getText() === "error"
        && print(beforeChild.catchClause.block.statements.at(-1)) === "throw error;");
    const branchOperator = /^if \(process\.platform (===|!==) "win32"\) \{\s*assertPreparedShellAvailable\(prepared\);\s*\}$/u.exec(preceding)?.[1];
    const checksBackground = (branch: "windows" | "posix") =>
      (shared || branchOperator === (branch === "windows" ? "===" : "!=="));

    const foreground = launch("spawnWithTimeout");
    const promise = foreground && ts.isArrowFunction(foreground) && !foreground.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) && ts.isNewExpression(foreground.body)
      ? foreground.body : undefined;
    const foregroundTry = arrowBody(promise?.arguments?.[0])?.statements.find(ts.isTryStatement);
    const foregroundLaunch = print(foregroundTry?.tryBlock);
    const foregroundCheck = /^\{\s*const target = launchHold\?\.command\(shell\.cmd, argv\) \?\? \{ executable: shell\.cmd, args: \[\.\.\.argv\] \};\s*if \(prelude === undefined && authorizeShellStart\(plan\) === "route-changed"\)\s*throw new ConversationShellRouteChangedError\(\);\s*assertPreparedShellAvailable\(prepared\);/u.exec(foregroundLaunch)?.[0];
    const foregroundHold = /^\s*const releaseImages = holdPreparedWindowsNativeImages\(prepared\);\s*child = spawnWithImageHold\(releaseImages, \(\) => withWindowsJobImage\(target, launchHold\?\.stdio !== undefined, job => spawn\(job\.executable, job\.args,/u.test(foregroundLaunch.slice(foregroundCheck?.length));

    const powerShellSpawn = findNode(shellFunction("spawnPowerShellInMxc"), (node): node is ts.CallExpression =>
      ts.isCallExpression(node) && node.expression.getText() === "spawnWithImageHold");
    const powerShellLaunch = print(powerShellSpawn && ts.findAncestor(powerShellSpawn, ts.isTryStatement)?.tryBlock);
    const powerShellCheck = /if \(authorizeShellStart\(plan\) === "route-changed"\)\s*throw new ConversationShellRouteChangedError\(\);\s*if \(windowsNativeInvocation !== undefined\) \{[\s\S]*?\}\s*assertNativeImages\(\);/u.exec(powerShellLaunch);
    const powerShellHold = powerShellCheck !== null && /^\s*let releaseNativeImages: \(\(\) => void\) \| undefined;\s*try \{\s*releaseNativeImages = holdWindowsNativeInvocation\(windowsNativeInvocation, command, requestedCwd, "powershell", interpreterImage\);\s*\}\s*catch \(error\) \{\s*nativeImagesChanged = true;\s*throw error;\s*\}\s*child = spawnWithImageHold\(releaseNativeImages, \(\) => withWindowsJobImage\(target, true, job => spawn\(job\.executable, job\.args,/u.test(
      powerShellLaunch.slice(powerShellCheck.index + powerShellCheck[0].length),
    );
    const contained = shellFunction("runPosixContainerShell");
    const start = findNode(contained, (node): node is ts.CallExpression =>
      ts.isCallExpression(node) && node.expression.getText() === "launch.start");
    const linuxCallback = print(arrowBody(start?.arguments[2]));
    const macosCallback = print(arrowBody(start?.arguments[1]));
    const wrapper = findNode(contained, (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) && node.name.getText() === "assertLaunchAvailable");
    const input = findNode(shellFunction("spawnWithSandbox"), (node): node is ts.CallExpression =>
      ts.isCallExpression(node) && node.expression.getText() === "runPosixContainerShell")?.arguments[0];
    const callback = input && ts.isObjectLiteralExpression(input)
      ? input.properties.find(property => ts.isPropertyAssignment(property) && property.name.getText() === "assertLaunchAvailable")
      : undefined;
    const containedCheck = /^\{\s*try \{\s*input\.assertLaunchAvailable\?\.\(\);\s*\}/u.test(print(arrowBody(wrapper?.initializer)))
      && /^assertLaunchAvailable: \(\) => assertPreparedShellAvailable\(prepared\)$/u.test(print(callback));
    const bridgeSource = parse(POSIX_LAUNCH_BRIDGE);
    const bridge = printer.printFile(bridgeSource);
    const linuxStart = findNode(bridgeSource, (node): node is ts.CallExpression =>
      ts.isCallExpression(node) && node.expression.getText() === "startMxcLinuxShell");
    const authorizeEnvironment = linuxStart?.arguments[6];
    const linuxLaunchTry = linuxStart && ts.findAncestor(linuxStart, ts.isTryStatement);
    const bridgeCallback = linuxLaunchTry && ts.isBlock(linuxLaunchTry.parent) && authorizeEnvironment && ts.isIdentifier(authorizeEnvironment)
      ? linuxLaunchTry.parent.statements.filter(ts.isVariableStatement)
        .flatMap(statement => [...statement.declarationList.declarations])
        .find(declaration => declaration.end < linuxLaunchTry.pos && declaration.name.getText() === authorizeEnvironment.text)
      : undefined;
    const bridgeStatement = arrowBody(bridgeCallback?.initializer)?.statements[0];
    const bridgeTry = bridgeStatement && ts.isTryStatement(bridgeStatement) ? bridgeStatement : undefined;
    const bridgeReturn = bridgeTry?.tryBlock.statements.at(-1);
    const bridgeCatch = bridgeTry?.catchClause;
    const bridgeFailsClosed = bridgeTry?.finallyBlock === undefined && bridgeCatch !== undefined
      && /^catch \(error\) \{\s*environmentReleaseFailure = \{ error \};\s*return false;\s*\}$/u.test(
        printer.printNode(ts.EmitHint.Unspecified, bridgeCatch, bridgeSource),
      );
    const linux = printer.printFile(parse("sandbox/linux-container-shell.ts"));
    const macos = printer.printFile(parse("permissions/mxc-shell-supervisor-client.ts"));
    const windows = printer.printFile(parse("main/windows-job-launcher.ts"));

    // Contained supervisors start first and wait for the environment or grant before running the command.
    const routes: ReadonlyArray<readonly [string, boolean]> = [
      [FOREGROUND, foregroundCheck !== undefined],
      [WINDOWS_CONTAINED, powerShellCheck !== null],
      [POSIX_BACKGROUND, checksBackground("posix")],
      [WINDOWS_BACKGROUND, checksBackground("windows")
        && /const target = \{ executable: resolveWindowsJobLauncher\(\), args: \[\.\.\.hold\?\.launcherArgs \?\? \[\], executable, \.\.\.args\] \};\s*return withWindowsJobImage\(target, true, command => spawn\(command\.executable, command\.args,/u.test(windows)],
      ["Linux contained Bash", containedCheck
        && /^\{\s*routeChanged = authorizeShellStart\(input\.plan\) === "route-changed";\s*if \(routeChanged\)\s*return false;\s*assertLaunchAvailable\(\);\s*startLimit\(\);\s*return true;\s*\}$/u.test(linuxCallback)
        && bridgeReturn !== undefined && printer.printNode(ts.EmitHint.Unspecified, bridgeReturn, bridgeSource) === "return authorizeEnvironmentRelease();"
        && bridgeFailsClosed
        && /if \(authorizeEnvironment === undefined \|\| \(child\.pid !== undefined && authorizeEnvironment\(child\.pid\)\)\) \{\s*writeLinuxShellEnvironment\(child, bytes\);/u.test(linux)],
      ["macOS contained Bash", containedCheck
        && /^\{\s*const decision = await authorize\(\(\) => \{\s*assertLaunchAvailable\(\);\s*return grant\(\);\s*\}\);/u.test(macosCallback)
        && /startMxcShellSupervisor\([^;]+,\s*async \(grant\) => \{[\s\S]*?return authorize\(\(command\) => \{\s*assertAdmission\(\);\s*enclosing\?\.verify\(\);\s*linked\?\.verify\(\);\s*return grant\(command\);/u.test(bridge)
        && /used\.go\([^;]+, \(grant\) => authorize\(\(\) => \{\s*assertAdmission\(\);\s*enclosing\?\.verify\(\);\s*return grant\(\(\) => \{\s*if \(!samePrograms\(\)\)\s*return false;\s*egress\.activate\(\);\s*return true;\s*\}\);\s*\}\)/u.test(bridge)
        && /const grant = \(command\?: MxcReleasedCommand\): boolean => \{[\s\S]*?void channel\.send\(\{ type: "spawn-authorized", \.\.\.\(command === undefined \? \{\} : \{ command \}\) \}\)\.catch\(handleFailure\);\s*return true;\s*\};\s*void authorize\(grant\)/u.test(macos)],
    ];
    const found = routes.filter(([, checked]) => !checked).map(([route]) => uncheckedLaunch(route));

    const holds: ReadonlyArray<readonly [string, boolean, boolean]> = [
      [FOREGROUND, foregroundCheck !== undefined, foregroundHold],
      [POSIX_BACKGROUND, checksBackground("posix"), backgroundHold && backgroundSpawn],
      [WINDOWS_BACKGROUND, checksBackground("windows"), backgroundHold && backgroundSpawn],
      [WINDOWS_CONTAINED, powerShellCheck !== null, powerShellHold],
    ];
    for (const [route, checked, held] of holds) {
      if (checked && !held) found.push(missingImageHold(route));
    }

    // Inventory launch calls so a new site cannot inherit a passing check.
    const launchSites: ReadonlyArray<readonly [string, RegExp, readonly string[]]> = [
      [bash, /\b(?:spawn\w*|execFile\w*|fork|runPosixContainerShell|startMxc\w*)\s*\(/gu,
        ["spawnWithSandbox", "spawnBackground", "spawnWithTimeout", "spawnBackground", "spawnWithImageHold", "spawnWindowsJobProcess",
          "spawn", "runPosixContainerShell", "runPosixContainerShell", "spawnWithSandbox", "runPosixContainerShell", "spawnWithTimeout", "spawnWithImageHold", "spawn"]],
      [bridge, /\b(?:startMxc\w*|spawn\w*)\s*\(/gu, ["startMxcLinuxShell", "startMxcShellSupervisor"]],
      [windows, DIRECT_PROCESS_START, ["spawn"]],
      [linux, DIRECT_PROCESS_START, ["spawn"]],
      [macos, DIRECT_PROCESS_START, ["spawn"]],
    ];
    for (const [source, pattern, expected] of launchSites) {
      const unchecked = Array.from(source.matchAll(pattern), ([call]) => call.slice(0, -1).trim());
      for (const name of expected) {
        const index = unchecked.indexOf(name);
        if (index >= 0) unchecked.splice(index, 1);
        else found.push(`${SHELL_TOOLS}: missing inventoried Bash launch site ${name}`);
      }
      for (const name of new Set(unchecked)) found.push(`${SHELL_TOOLS}: unscanned Bash launch site ${name}`);
    }
    return found;
  }

  function problems(sources: ReadonlyMap<string, string>): string[] {
    const found: string[] = [];
    for (const [file, text] of sources) {
      // The instruction service also checks the hold before it can use a memoized verdict.
      const outsideCache = file === "memory/project-agents-md.ts"
        ? text.replace("isHostGitWorkspaceAvailable, ", "")
          .replace(/(async function gitIgnores[^\n]+\n\s*)if \(!isHostGitWorkspaceAvailable\(repoRoot\)\) return false;/u, "$1")
        : text;
      if (/\bisHostGitWorkspaceAvailable\b/u.test(outsideCache) && !ASKS_THE_HOLD.has(file)) found.push(`${file}: asks the hold apart from the start`);
    }
    for (const [file, text] of sources) {
      if (!HOST_GIT_RESOLUTION.test(text)) continue;
      // The verified plan only probes the executable version from the installation directory.
      const other = file === "permissions/verified-shell-command.ts"
        ? text.replace(/import \{ execFile \} from "node:child_process";/u, "")
          .replace(/execFile\(bashExecutable \?\? executable,\s*bashExecutable === undefined \? \["--version"\] : ownedBashArguments\(\[executable, "--version"\]\), \{\s*encoding: "utf8", cwd: dirname\(executable\),/u, "")
        : text;
      if ([...other.matchAll(DIRECT_PROCESS_START)].length !== 0) found.push(`${file}: starts a process itself`);
      if (PROCESS_IMPORT.test(other)) found.push(`${file}: imports a process start`);
      const approved = APPROVED_LAUNCH_WRAPPERS.get(file);
      for (const wrapper of new Set(other.match(WRAPPED_PROCESS_START))) {
        if (!approved?.includes(wrapper)) found.push(`${file}: uses a process launch wrapper ${wrapper}`);
      }
    }
    if ((sources.get("shared/host-git.ts") ?? "").match(/\bspawn\(/gu)?.length !== 1) found.push("shared/host-git.ts: starts git other than in the one start");
    found.push(...bashLaunchProblems(sources));
    return found;
  }

  it("in the tree", () => {
    expect(problems(tree())).toEqual([]);
  });

  it("refuses process starts by newly added consumers of the host Git resolver", () => {
    const sources = tree();
    sources.set("workspace/new-consumer.ts", `
      import { spawn as start } from "node:child_process";
      import { withHostGitRecovery } from "../shared/host-git-executable.js";
      withHostGitRecovery(null, async ({ git }) => start(git.path, args, { cwd }));
    `);
    expect(problems(sources)).toContain("workspace/new-consumer.ts: imports a process start");
  });

  it.each(PROCESS_LAUNCH_WRAPPERS)("refuses %s wrapper %s in a new resolver consumer", (module, wrapper) => {
    const file = "workspace/new-consumer.ts";
    const modulePath = module.replace(/\.ts$/u, ".js");
    const sources = new Map([[file, `
      import { withHostGitRecovery } from "../shared/host-git-executable.js";
      import { ${wrapper} as startChild } from "../${modulePath}";
      withHostGitRecovery(null, async ({ git }) => startChild(git.path, args, { cwd }));
    `]]);
    expect(problems(sources)).toContain(`${file}: uses a process launch wrapper ${wrapper}`);
  });

  it.each([
    ["missing check", "", [POSIX_BACKGROUND, WINDOWS_BACKGROUND]],
    ["conditional rethrow", "try { assertPreparedShellAvailable(prepared); } catch (error) { if (signal?.aborted) throw error; }", [POSIX_BACKGROUND, WINDOWS_BACKGROUND]],
    ["Windows-only check", 'if (process.platform === "win32") { assertPreparedShellAvailable(prepared); }', [POSIX_BACKGROUND]],
    ["POSIX-only check", 'if (process.platform !== "win32") { assertPreparedShellAvailable(prepared); }', [WINDOWS_BACKGROUND]],
    ["await after check", "assertPreparedShellAvailable(prepared); await Promise.resolve();", [POSIX_BACKGROUND, WINDOWS_BACKGROUND]],
  ] as const)("refuses a background Bash launch with %s", (_plant, replacement, routes) => {
    const sources = tree();
    sources.set(SHELL_TOOLS, (sources.get(SHELL_TOOLS) ?? "").replace(
      /try \{ assertPreparedShellAvailable\(prepared\); \}\s*catch \(error\) \{[\s\S]*?throw error;\s*\}/u,
      replacement,
    ));
    expect(bashLaunchProblems(sources)).toEqual(routes.map(uncheckedLaunch));
  });

  it.each(["assertAdmission();", "enclosing?.verify();", "if (!samePrograms()) return false;", "egress.activate();"])("refuses a waiting shell's go without %s", (check) => {
    const sources = tree();
    const bridge = sources.get(POSIX_LAUNCH_BRIDGE) ?? "";
    const go = bridge.indexOf("used.go(");
    sources.set(POSIX_LAUNCH_BRIDGE, bridge.slice(0, go) + bridge.slice(go).replace(check, ""));
    expect(bashLaunchProblems(sources)).toEqual([uncheckedLaunch("macOS contained Bash")]);
  });

  it("refuses Linux contained Bash when the release check moves outside the launch callback", () => {
    const sources = tree();
    sources.set(POSIX_LAUNCH_BRIDGE, (sources.get(POSIX_LAUNCH_BRIDGE) ?? "")
      .replace("return authorizeEnvironmentRelease();", "return true;")
      .replace("const authorizeEnvironment =", "if (input.backgroundable) { return authorizeEnvironmentRelease(); }\nconst authorizeEnvironment ="));
    expect(bashLaunchProblems(sources)).toEqual([uncheckedLaunch("Linux contained Bash")]);
  });

  it("refuses Linux contained Bash when the launch callback authorizes after recording an error", () => {
    const sources = tree();
    sources.set(POSIX_LAUNCH_BRIDGE, (sources.get(POSIX_LAUNCH_BRIDGE) ?? "").replace(
      /(environmentReleaseFailure = \{ error \};\s*)return false;/u,
      "$1return true;",
    ));
    expect(bashLaunchProblems(sources)).toEqual([uncheckedLaunch("Linux contained Bash")]);
  });

  it("refuses contained Bash when the availability callback is commented out", () => {
    const sources = tree();
    sources.set(SHELL_TOOLS, (sources.get(SHELL_TOOLS) ?? "").replace(
      "assertLaunchAvailable: () => assertPreparedShellAvailable(prepared),",
      "// assertLaunchAvailable: () => assertPreparedShellAvailable(prepared),",
    ));
    expect(bashLaunchProblems(sources)).toEqual(["Linux contained Bash", "macOS contained Bash"].map(uncheckedLaunch));
  });

  it("refuses an availability assertion outside the foreground launch closure", () => {
    const sources = tree();
    const source = sources.get(SHELL_TOOLS) ?? "";
    const foreground = source.indexOf("async function spawnWithTimeout(");
    sources.set(SHELL_TOOLS, source.slice(0, foreground) + source.slice(foreground)
      .replace("const launch = (): Promise<SpawnResult>", "const launch = () => start();\n  const start = (): Promise<SpawnResult>"));
    expect(bashLaunchProblems(sources)).toEqual([uncheckedLaunch(FOREGROUND)]);
  });

  it("flags an unscanned Bash launch helper", () => {
    const sources = tree();
    sources.set(SHELL_TOOLS, (sources.get(SHELL_TOOLS) ?? "").replace(
      "const result = await spawnBackground(",
      "await spawnAnotherBackground(command); const result = await spawnBackground(",
    ));
    expect(bashLaunchProblems(sources)).toContain(`${SHELL_TOOLS}: unscanned Bash launch site spawnAnotherBackground`);
  });

  it("refuses verified Bash without the foreground availability assertion", () => {
    const sources = tree();
    sources.set(SHELL_TOOLS, (sources.get(SHELL_TOOLS) ?? "").replace(/^\s*assertPreparedShellAvailable\(prepared\);$/mu, ""));
    expect(problems(sources)).toContain(uncheckedLaunch(FOREGROUND));
  });

  it.each([
    ["foreground Bash", "async function spawnWithTimeout(", "const releaseImages = holdPreparedWindowsNativeImages(prepared);", [FOREGROUND]],
    ["background Bash", "async function spawnBackground(", "const releaseImages = holdPreparedWindowsNativeImages(prepared);", [POSIX_BACKGROUND, WINDOWS_BACKGROUND]],
    ["contained PowerShell", "async function spawnPowerShellInMxc(", 'releaseNativeImages = holdWindowsNativeInvocation(windowsNativeInvocation, command, requestedCwd, "powershell", interpreterImage);', [WINDOWS_CONTAINED]],
  ] as const)("refuses %s with its image hold removed", (_route, start, hold, routes) => {
    const sources = tree();
    const source = sources.get(SHELL_TOOLS) ?? "";
    const offset = source.indexOf(start);
    sources.set(SHELL_TOOLS, source.slice(0, offset) + source.slice(offset).replace(hold, ""));
    expect(bashLaunchProblems(sources)).toEqual(routes.map(missingImageHold));
  });

  it("refuses a Bash launch with the route check removed", () => {
    const sources = tree();
    const file = "tools/shell-tools.ts";
    const source = sources.get(file) ?? "";
    const foreground = source.indexOf("async function spawnWithTimeout(");
    sources.set(file, source.slice(0, foreground) + source.slice(foreground).replace(
      'if (prelude === undefined && authorizeShellStart(plan) === "route-changed") throw new ConversationShellRouteChangedError();',
      "",
    ));
    expect(problems(sources)).toContain(`${file}: foreground Bash lacks a synchronous availability check at launch`);
  });

  it("refuses a planted start of the resolved git and a planted hold check", () => {
    const sources = tree();
    const planted = new Map(sources);
    planted.set("memory/project-agents-md.ts", `${sources.get("memory/project-agents-md.ts")}\nexecFile(git.path, args);\n`);
    planted.set("work-board/workflow/host-git.ts", `import { spawn } from "node:child_process";\n${sources.get("work-board/workflow/host-git.ts")}\nspawn(git.path, args, {});\n`);
    planted.set("marketplace/git/run-git.ts", `${sources.get("marketplace/git/run-git.ts")}\nisHostGitWorkspaceAvailable(root);\n`);
    expect(problems(planted).sort()).toEqual([
      "marketplace/git/run-git.ts: asks the hold apart from the start",
      "memory/project-agents-md.ts: starts a process itself",
      "work-board/workflow/host-git.ts: imports a process start",
      "work-board/workflow/host-git.ts: starts a process itself",
    ]);
  });
});
