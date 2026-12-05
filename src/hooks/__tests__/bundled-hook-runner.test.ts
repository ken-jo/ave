vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

// The legacy bundled adapter tests keep their isolated wrapper fixture. User-hook tests explicitly admit a holder.
vi.mock("../../shared/container-platform.js", async (original) => {
  const actual = await original<typeof import("../../shared/container-platform.js")>();
  return { ...actual, isContainerHolderRouteEnabled: (platform: NodeJS.Platform) => (platform !== "linux" || linuxHolder) && actual.isContainerHolderRouteEnabled(platform) };
});
import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { egressInvocationOwner } from "../../permissions/egress-invocations.js";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { setProvenLinuxHolderRoute } from "../../permissions/linux-holder-route.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { MAX_HOOK_STDOUT_BYTES, type ScriptHookStdin } from "../script-hook-types.js";

const SANDBOX_TEMP_ROOT = "/tmp/ave-test-sandbox-tmp";
const HOST_PLATFORM = process.platform;
let sandboxActive = false;
let linuxHolder = false;
let admissionOpen = true;
const wrap = vi.fn<(cmdline: string, options?: unknown) => Promise<{ argv: string[]; env: NodeJS.ProcessEnv }>>();
vi.mock("../../main/managed-child-processes.js", async (original) => {
  const real = await original<typeof import("../../main/managed-child-processes.js")>();
  return {
    ...real,
    createManagedResources: vi.fn(real.createManagedResources),
    abandonManagedLaunch: vi.fn(real.abandonManagedLaunch),
    assertManagedChildProcessAdmissionOpen: (label: string) => {
      if (!admissionOpen) throw new Error("hook admission closed");
      return real.assertManagedChildProcessAdmissionOpen(label);
    },
    spawnManaged: vi.fn((...args: Parameters<typeof real.spawnManaged>) => {
      if (process.platform === "win32" && sandboxActive) throw new Error("Unexpected plain hook launch");
      if (HOST_PLATFORM !== "win32" || process.platform === "win32") return real.spawnManaged(...args);
      const [command, argv, options, track, onSpawn] = args;
      return real.spawnManaged(command, argv, { ...options, detached: false }, { ...track, killProcessGroup: false }, onSpawn);
    }),
    observeManagedProcessGroup: (...args: Parameters<typeof real.observeManagedProcessGroup>) => {
      if (HOST_PLATFORM !== "win32") return real.observeManagedProcessGroup(...args);
      // A Windows host has no POSIX groups: the simulated group is its leader, gone once it has exited.
      const [child] = args;
      const group = real.observeManagedProcessGroup(...args);
      return { ...group, confirmExit: async (reason?: string) => {
        const kill = process.kill.bind(process);
        const leader = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
          if (child.pid === undefined || pid !== -child.pid) return kill(pid, signal);
          if (signal !== 0) { child.kill(); return true; }
          if (child.exitCode !== null || child.signalCode !== null) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
          return true;
        }) as typeof process.kill);
        try { return await group.confirmExit(reason); } finally { leader.mockRestore(); }
      } };
    },
  };
});
vi.mock("../../permissions/asrt-sandbox.js", async (original) => {
  const real = await original<typeof import("../../permissions/asrt-sandbox.js")>();
  return { ...real, isAsrtSandboxActive: () => sandboxActive, isPluginWorkerConfinementActive: () => sandboxActive,
    wrapWorkerCommand: (cmdline: string, options?: unknown) => wrap(cmdline, options), cleanupAsrtSandboxAfterCommand: vi.fn(async () => undefined),
    // Not the real one: it creates `<AVE_HOME>/sandbox/tmp/…`, and this file does not isolate AVE_HOME.
    ensureSandboxTempPrincipalDir: (principal: SandboxTempPrincipal) => ({
      dir: join(SANDBOX_TEMP_ROOT, real.sandboxTempPrincipalDirName(principal)), root: SANDBOX_TEMP_ROOT }) };
});

const spawnHolder = vi.fn<typeof spawnMxcBundledHolder>();
const nativeHolder = vi.hoisted(() => ({
  translate: vi.fn<typeof import("../../permissions/mxc-linux-holder-launch.js").translateLinuxHolderRequest>(),
  start: vi.fn<typeof import("../../permissions/mxc-linux-holder-launch.js").startLinuxHolder>(),
}));
vi.mock("../../permissions/mxc-linux-holder-launch.js", async (original) => ({
  ...await original<typeof import("../../permissions/mxc-linux-holder-launch.js")>(),
  assertLinuxCaptureFolder: () => {},
  assertLinuxHolderBwrapIdentity: () => {},
  translateLinuxHolderRequest: nativeHolder.translate,
  startLinuxHolder: nativeHolder.start,
}));
vi.mock("../../permissions/mxc-linux-placeholders.js", async (original) => {
  const actual = await original<typeof import("../../permissions/mxc-linux-placeholders.js")>();
  const { currentMxcRuntimeHost } = await import("../../permissions/mxc-runtime-root.js");
  const hold: typeof actual.holdMxcLinuxPlaceholders = (lookups, rank, host = currentMxcRuntimeHost()) =>
    actual.holdMxcLinuxPlaceholders(lookups, rank, HOST_PLATFORM === "linux" ? host : { ...host, processStart: () => "fixture-owner" });
  return { ...actual, holdMxcLinuxPlaceholders: hold };
});
const spawnAccountRelay = vi.fn(() => { throw new Error("Unexpected account relay launch"); });
vi.mock("../../sandbox/wrap-bundled-command.js", async (original) => {
  const real = await original<typeof import("../../sandbox/wrap-bundled-command.js")>();
  return {
    ...real,
    isMxcExtensionBackendSelected: () => process.platform === "win32" && sandboxActive,
    spawnMxcBundledHolder: (input: Parameters<typeof real.spawnMxcBundledHolder>[0]) =>
      spawnHolder.getMockImplementation() ? spawnHolder(input) : real.spawnMxcBundledHolder(input),
    spawnWindowsBundledProcess: () => spawnAccountRelay(),
  };
});

import { resolveHostProgram } from "../../shared/host-program-path.js";
import { runOneHookScript } from "../script-hook-runner.js";
import { abandonManagedLaunch, createManagedResources, observeManagedProcessGroup, releaseManagedResources, spawnManaged, type ConfirmedExit } from "../../main/managed-child-processes.js";
import { type spawnMxcBundledHolder, wrapManagedBundledCommand } from "../../sandbox/wrap-bundled-command.js";
import { appOwnedSandboxPrivateRoots, cleanupAsrtSandboxAfterCommand, type SandboxTempPrincipal } from "../../permissions/asrt-sandbox.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, getHostShellExecutionPlan,
  posixContainerOnlyCapability, setContainerShellSubstrate, setLinuxHolderSupport,
  setActiveSandboxCapability, setShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";
import { _forgetMxcRuntimeRootForTest, currentMxcRuntimeHost, establishMxcRuntimeRoot } from "../../permissions/mxc-runtime-root.js";
import { startEgressRelayService, stopEgressRelayService } from "../../permissions/egress-relay/relay.js";

withSourceHostResources();

const root = mkdtempSync(join(tmpdir(), "ave-bundled-hook-runner-"));
const generationRoot = join(root, "generation");
const dataDir = join(root, "data");
mkdirSync(generationRoot); mkdirSync(dataDir);
const script = join(generationRoot, "hook.cjs");
const fixtureNode = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;
const payload: ScriptHookStdin = { hookType: "pre", event: "pre", toolName: "read_file", source: "builtin",
  category: "read", input: {}, sessionId: "runner", trustOrigin: "user-keyboard" };
const runnable = () => ({ id: "hook", hookType: "pre" as const, source: "config" as const,
  hookPath: script, command: [fixtureNode, script], configDir: generationRoot, fileDependencies: [script],
  confinement: { kind: "bundled" as const, pluginId: "hook-plugin", dataDir, generationRoot } });

// A POSIX user hook under the shell sandbox's wrap: Linux, where a hook never selects the container. A macOS hook is a
// holder once its holder route is on (script-hook-runner-mxc and seatbelt-holder-boundary.native cover that route).
const HOOK_WRAP_PLATFORM = "linux" as const;

// User hooks require the shell sandbox and full confinement capability; worker-only confinement does not apply.
function activateShellSandbox(): void {
  sandboxActive = true;
  setShellSandboxRequestedAtBoot(true);
  setActiveSandboxCapability({ kind: "asrt", confidence: "verified", platform: HOOK_WRAP_PLATFORM, reason: "test shell sandbox",
    confines: { filesystem: true, process: true, network: true } });
}

function admitLinuxHolder() {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  linuxHolder = true;
  setShellSandboxRequestedAtBoot(true);
  setActiveSandboxCapability(posixContainerOnlyCapability("linux"));
  setContainerShellSubstrate("linux", { state: "available" });
  setLinuxHolderSupport({ state: "available" });
  setProvenLinuxHolderRoute({
    programs: { launcher: "/test/launcher", helper: "/test/filter", env: {}, validate() {} },
    helperSha256: "fixture-filter", captureFolder: "/test/capture", bwrap: { path: "/test/bwrap", identity: "fixture-bwrap" },
  });
  const plan = getHostShellExecutionPlan("default", "hook");
  expect(plan).toMatchObject({ mode: "asrt", substrate: "mxc" });
  return { cwd: dataDir, authorizeCommand: async () => ({ decision: "allow" as const, reason: "fixture admission", plan }) };
}

function hookHolder(answer: { action?: string; reason: string; exitCode?: number }, release = vi.fn(async () => {})) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const completion = new Promise<{ exitCode: number; timedOut: boolean }>(resolve => {
    stdin.resume();
    stdin.once("end", () => {
      stdout.end(answer.action === undefined ? "" : JSON.stringify(answer));
      stderr.end(answer.action === undefined ? answer.reason : "");
      resolve({ exitCode: answer.exitCode ?? 0, timedOut: false });
    });
  });
  return {
    confinement: "linux-container" as const, process: { id: 1, stdin, stdout, stderr, completion, dispose: release },
    release, quarantined: false,
  };
}

afterEach(() => {
  vi.mocked(cleanupAsrtSandboxAfterCommand).mockReset();
  __resetSandboxRequestedAtBootForTest();
  __resetActiveSandboxCapabilityForTest();
  sandboxActive = false;
  linuxHolder = false;
  setProvenLinuxHolderRoute(undefined);
  setLinuxHolderSupport(undefined);
  admissionOpen = true;
  wrap.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  spawnHolder.mockReset();
  nativeHolder.translate.mockReset();
  nativeHolder.start.mockReset();
  spawnAccountRelay.mockClear();
  vi.mocked(spawnManaged).mockClear();
});
afterAll(async () => { await cleanupTmpDir(root); });

describe("bundled hook runner", () => {
  it("uses the admitted holder from the config directory with the original workspace write scope", async () => {
    const options = admitLinuxHolder();
    const holder = hookHolder({ action: "allow", reason: "holder verdict" });
    spawnHolder.mockResolvedValueOnce(holder);
    const { confinement: _confinement, ...userHook } = runnable();
    const result = await runOneHookScript(userHook, payload, options);
    expect(result).toMatchObject({ decision: "allow", reason: "holder verdict" });
    expect(spawnHolder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      cwd: generationRoot, allowRead: [], ownedReadRoots: [], allowWrite: [dataDir], workspaceRoots: [dataDir],
    }));
    expect(holder.release).toHaveBeenCalledOnce();
    expect(wrap).not.toHaveBeenCalled();
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("never grants a secret-path read merely because a command uses it as an anchor", async () => {
    const options = admitLinuxHolder();
    spawnHolder.mockResolvedValueOnce(hookHolder({ action: "allow", reason: "holder verdict" }));
    const protectedAnchor = join(homedir(), ".ssh", "fixture-private.cjs");
    const result = await runOneHookScript({ id: "protected-anchor", hookType: "pre", source: "config",
      hookPath: protectedAnchor, command: [fixtureNode, protectedAnchor], configDir: generationRoot,
      fileDependencies: [protectedAnchor] }, payload, options);
    expect(result.decision, result.reason).toBe("allow");
    expect(spawnHolder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      args: [protectedAnchor], allowRead: [], ownedReadRoots: [],
    }));
  });

  it("refuses user hook execution if holder setup fails", async () => {
    const options = admitLinuxHolder();
    spawnHolder.mockRejectedValueOnce(new Error("user hook holder setup failed"));
    const { confinement: _confinement, ...userHook } = runnable();
    expect(await runOneHookScript(userHook, payload, options))
      .toMatchObject({ decision: "deny", reason: "sandbox unavailable: user hook holder setup failed" });
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("refuses a user hook whose permission is revoked during sandbox preparation", async () => {
    const options = admitLinuxHolder();
    const admission = await options.authorizeCommand();
    const holder = hookHolder({ action: "allow", reason: "should not run" });
    let allowed = true;
    spawnHolder.mockImplementationOnce(async () => {
      allowed = false;
      return holder;
    });
    const { confinement: _confinement, ...userHook } = runnable();
    const result = await runOneHookScript(userHook, payload, { ...options,
      authorizeCommand: async () => ({ ...admission, assertAllowed: () => {
        if (!allowed) throw new Error("permission revoked");
      } }),
    });
    expect(result).toMatchObject({ decision: "deny", rawStdout: "", reason: "hook command denied before spawn: permission revoked" });
    expect(holder.release).toHaveBeenCalledOnce();
    expect(holder.process.stdin.writableEnded).toBe(false);
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("does not wrap a user hook when ASRT runs only for plugin workers", async () => {
    writeFileSync(script, "process.stdout.write(JSON.stringify({action:'allow',reason:'unwrapped user hook'}))");
    sandboxActive = true;
    const { confinement: _confinement, ...userHook } = runnable();
    // The platform is simulated, so the plain spawn gets an absolute program instead of a host PATH lookup.
    const node = resolveHostProgram("node");
    vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
    const result = await runOneHookScript({ ...userHook, command: [node, script] }, payload, { cwd: dataDir });
    expect(result.decision, result.reason).toBe("allow");
    expect(wrap).not.toHaveBeenCalled();
  });

  it("creates and abandons no managed handle on the direct Windows hook path", async () => {
    writeFileSync(script, "process.stdout.write(JSON.stringify({action:'allow',reason:'direct windows hook'}))");
    const node = resolveHostProgram("node");
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(createManagedResources).mockClear();
    vi.mocked(abandonManagedLaunch).mockClear();
    const { confinement: _confinement, ...userHook } = runnable();
    const result = await runOneHookScript({ ...userHook, command: [node, script] }, payload, { cwd: dataDir });
    expect(result.decision, result.reason).toBe("allow");
    expect(createManagedResources).not.toHaveBeenCalled();
    expect(abandonManagedLaunch).not.toHaveBeenCalled();
  });

  it("spawns the script with the sealed cwd, scoped env, and stdin envelope", async () => {
    writeFileSync(script, `const fs = require('node:fs'); let input = ''; process.stdin.on('data', (part) => input += part);
process.stdin.on('end', () => process.stdout.write(JSON.stringify({action:'allow',reason:JSON.stringify({cwd:fs.realpathSync(process.cwd())===fs.realpathSync(process.env.PLUGIN_ROOT),root:process.env.PLUGIN_ROOT?.includes('generation'),data:process.env.PLUGIN_DATA?.includes('data'),event:JSON.parse(input).event})})));`);
    const result = await runOneHookScript(runnable(), payload);
    expect(result.decision).toBe("allow");
    expect(JSON.parse(result.reason)).toEqual({ cwd: true, root: true, data: true, event: "pre" });
  });

  it("denies a blocking event when wrapping fails before spawn", async () => {
    sandboxActive = true;
    vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
    wrap.mockRejectedValueOnce(new Error("wrap failed"));
    const result = await runOneHookScript(runnable(), payload);
    expect(result).toMatchObject({ decision: "deny", reason: expect.stringContaining("sandbox unavailable") });
    expect(result.reason).toContain("wrap failed");
  });

  it("releases the egress invocation and the wrap when the launcher argv is missing", async () => {
    sandboxActive = true;
    vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
    wrap.mockResolvedValueOnce({ argv: [], env: {} });
    vi.mocked(cleanupAsrtSandboxAfterCommand).mockClear();
    const result = await runOneHookScript(runnable(), payload);
    expect(result).toMatchObject({ decision: "deny", reason: expect.stringContaining("empty argv") });
    const token = (wrap.mock.calls[0]![1] as { commandId: string }).commandId;
    expect(egressInvocationOwner(token)).toBeUndefined();
    expect(cleanupAsrtSandboxAfterCommand).toHaveBeenCalledOnce();
  });

  it.runIf(HOST_PLATFORM !== "win32").each([["pre", "deny"], ["UserPromptSubmit", "allow"], ["SessionStart", "allow"]] as const)(
    "keeps the %s hook's verdict and removes its real HOME after rejected endpoint cleanup", async (hookType, action) => {
      const options = admitLinuxHolder();
      const policyHome = realpathSync(mkdtempSync(join(root, "policy-home-")));
      const project = realpathSync(mkdtempSync(join(root, "hook-project-")));
      vi.stubEnv("AVE_TEST_SANDBOX_BASE", mkdtempSync(join(root, "holder-runtime-")));
      vi.stubEnv("HOME", policyHome);
      const secretRoot = join(policyHome, ".ssh");
      const protectedName = join(project, ".vscode");
      mkdirSync(secretRoot);
      mkdirSync(protectedName, { recursive: true });
      establishMxcRuntimeRoot();
      startEgressRelayService({ ask: async () => false });
      const native = hookHolder({ action, reason: "own verdict" });
      let home: string | undefined;
      let leftover: string | undefined;
      let exited = false;
      const dispose = vi.fn<() => Promise<ConfirmedExit>>();
      const warn = vi.spyOn(console, "warn");
      let socket: string | undefined;
      nativeHolder.translate.mockImplementation(async ({ request, requestPath }) => {
        const staged = JSON.parse(readFileSync(requestPath, "utf8")) as ReturnType<typeof import("../../permissions/mxc-linux.js").buildBubblewrapHolderRequest>;
        home = staged.process.env.find(entry => entry.startsWith("HOME="))?.slice(5);
        socket = request.filesystem.readonlyPaths.find(path => basename(path) === "proxy.sock");
        if (socket === undefined || home === undefined) throw new Error("Missing holder HOME or endpoint");
        expect(existsSync(home)).toBe(true);
        return { options: [], command: [fixtureNode], seccomp: Buffer.alloc(0) };
      });
      nativeHolder.start.mockImplementation(async (_call, launch) => {
        const completion = native.process.completion.then(({ exitCode }) => {
          if (socket === undefined) throw new Error("Missing holder endpoint");
          leftover = join(dirname(socket), "cleanup-fixture");
          writeFileSync(leftover, "");
          exited = true;
          return { code: exitCode, signal: null };
        });
        dispose.mockImplementation(async () => {
          await completion;
          await launch.afterVerifiedStop?.();
          return {} as ConfirmedExit;
        });
        return { confinement: "linux-container", process: { ...native.process, pid: 1, completion }, dispose };
      });
      const { confinement: _confinement, ...userHook } = runnable();
      try {
        const result = await runOneHookScript({ ...userHook, hookType, configDir: project },
          { ...payload, hookType, event: hookType, inputText: "prompt" } as ScriptHookStdin, { ...options, cwd: project });
        expect(nativeHolder.translate, result.reason).toHaveBeenCalledOnce();
        const { request: { filesystem }, requestPath } = nativeHolder.translate.mock.calls[0]![0];
        expect(filesystem.deniedPaths).toContain(secretRoot);
        expect([...filesystem.readonlyPaths, ...filesystem.deniedPaths]).toContain(protectedName);
        expect(filesystem.readwritePaths).toContain(project);
        expect(filesystem.readwritePaths).not.toContain(protectedName);
        expect(exited).toBe(true);
        expect(dispose).toHaveBeenCalledOnce();
        expect(leftover && existsSync(leftover)).toBe(true);
        expect(existsSync(requestPath)).toBe(false);
        expect.soft(home && existsSync(home)).toBe(false);
        expect.soft(result).toMatchObject({ decision: action, reason: "own verdict", hookType });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Linux user hook staging removal failed"));
      } finally {
        if (leftover !== undefined) rmSync(dirname(leftover), { recursive: true, force: true });
        await stopEgressRelayService();
        _forgetMxcRuntimeRootForTest(currentMxcRuntimeHost().cacheHome);
      }
    });

  it.each([
    ["a holder setup error", true],
    ["an ordinary nonzero exit", false],
  ] as const)("distinguishes holder setup failure from the hook result: %s", async (_name, failed) => {
    const options = admitLinuxHolder();
    if (failed) spawnHolder.mockRejectedValueOnce(new Error("holder setup failed"));
    else spawnHolder.mockResolvedValueOnce(hookHolder({ reason: "holder setup failed", exitCode: 1 }));
    const { confinement: _confinement, ...userHook } = runnable();
    const result = await runOneHookScript(userHook, payload, options);
    expect(result.decision).toBe("deny");
    if (failed) expect(result.reason).toBe("sandbox unavailable: holder setup failed");
    else expect(result).toMatchObject({ exitCode: 1, reason: "hook exited non-zero (1): holder setup failed" });
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("runs the rest of a wrapped handle's release past a rejected ASRT cleanup and retries only that step", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
    activateShellSandbox();
    wrap.mockResolvedValueOnce({ argv: ["node", script], env: {} });
    const cleanup = vi.mocked(cleanupAsrtSandboxAfterCommand);
    cleanup.mockClear();
    cleanup.mockRejectedValueOnce(new Error("mount cleanup failed"));
    const resources = createManagedResources();
    const wrapped = await wrapManagedBundledCommand({ command: "node", args: [script], resources, targetEnv: {}, allowWrite: [dataDir], ownPluginReads: [],
      tempPrincipal: { kind: "hook", id: "release-retry" }, egressOwner: { kind: "worker", role: "hook", pluginId: undefined, instanceId: "release-retry" } });
    const [, options] = wrap.mock.calls[0] ?? [];
    const token = (options as { commandId: string }).commandId;
    const child = new ChildProcess();
    Object.defineProperty(child, "pid", { value: undefined });
    const exit = observeManagedProcessGroup(child, resources);
    child.emit("close", 0, null);
    const receipt = await exit.confirmExit();
    if (!receipt) throw new Error("Expected a confirmed exit.");
    await expect(releaseManagedResources(resources, receipt)).rejects.toThrow("mount cleanup failed");
    expect(egressInvocationOwner(token)).toBeUndefined();
    expect(wrapped.homeEnv.HOME).toContain("sandbox");
    expect(existsSync(String(wrapped.homeEnv.HOME))).toBe(false);
    await releaseManagedResources(resources, receipt);
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it("checks process admission before allocating a sandbox wrap", async () => {
    sandboxActive = true;
    admissionOpen = false;
    await expect(runOneHookScript(runnable(), payload)).rejects.toThrow("hook admission closed");
    expect(wrap).not.toHaveBeenCalled();
  });

  it("passes the data-only write grant and sensitive deny floors to the wrapper", async () => {
    writeFileSync(script, "process.stdout.write(JSON.stringify({action:'allow',reason:'wrapped'}))");
    sandboxActive = true;
    vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
    let staged: string[] = [];
    wrap.mockImplementationOnce(async (_command, raw) => {
      const home = (raw as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite[1];
      if (home === undefined) throw new Error("Missing sandbox HOME grant");
      staged = readdirSync(home, { withFileTypes: true }).filter(entry => entry.isFile())
        .map(entry => readFileSync(join(home, entry.name), "utf8"));
      return { argv: [fixtureNode, script], env: {} };
    });
    const result = await runOneHookScript({ ...runnable(), env: { HOOK_PROBE: "-a=b" } }, payload);
    expect(result.decision).toBe("allow");
    const [cmdline, raw] = wrap.mock.calls[0]!;
    const token = (raw as { commandId: string }).commandId;
    expect(token).toMatch(/^[a-f0-9]{32}$/);
    expect(egressInvocationOwner(token)).toBeUndefined();
    const options = raw as { filesystem: { allowWrite: string[]; denyRead: string[]; denyWrite: string[] } };
    expect(options.filesystem.allowWrite).toContain(dataDir);
    expect(options.filesystem.allowWrite).not.toContain(generationRoot);
    // Its plugin's temp directory, set as TMPDIR inside the wrap, granted alone; the shared root holding every other principal's is read-denied.
    const tempDir = join(SANDBOX_TEMP_ROOT, `plugin-${Buffer.from("hook-plugin").toString("hex")}`);
    expect(cmdline).not.toContain("HOOK_PROBE");
    expect(staged.some(contents => contents.includes("HOOK_PROBE=-a=b")), "canary in a launcher file").toBe(false);
    expect(cmdline).toContain(`'${tempDir}'`);
    expect(cmdline).toContain(fixtureNode);
    expect(options.filesystem.allowWrite).toContain(tempDir);
    expect(options.filesystem.allowWrite).not.toContain(SANDBOX_TEMP_ROOT);
    expect(options.filesystem.denyRead).toEqual(expect.arrayContaining(appOwnedSandboxPrivateRoots()));
    expect(options.filesystem.denyRead).toContain(join(homedir(), ".ssh"));
    expect(options.filesystem.denyWrite.length).toBeGreaterThan(0);
    // Another plugin's directories are refused: the plugins root is denied, and the hook's own generation is the read re-allow inside it.
    const reach = raw as { filesystem: { allowRead: string[]; denyPluginsRoot?: boolean } };
    expect(reach.filesystem.denyPluginsRoot).toBe(true);
    expect(reach.filesystem.allowRead).toContain(generationRoot);
    expect(reach.filesystem.allowRead).toContain(dataDir);
  });

  it("runs a Windows sandboxed hook through its holder with only its own grant and streams", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const release = vi.fn(async () => {});
    let input = "";
    stdin.setEncoding("utf8").on("data", (part: string) => { input += part; });
    const completion = new Promise<{ exitCode: number; timedOut: boolean }>(resolve => {
      stdin.once("end", () => {
        stdout.end(JSON.stringify({ action: "allow", reason: "holder verdict" }));
        stderr.end();
        resolve({ exitCode: 0, timedOut: false });
      });
    });
    spawnHolder.mockResolvedValue({
      process: {
        id: 1, stdin, stdout, stderr, completion, dispose: vi.fn(async () => {}),
        diagnostics: { nodeVersion: process.version, nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "fixture" },
        startEvidence: undefined, fenceInput: vi.fn(),
      },
      confinement: "windows-mxc", release, quarantined: false,
    });
    sandboxActive = true;
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const result = await runOneHookScript(runnable(), payload);
    expect(result).toMatchObject({ decision: "allow", reason: "holder verdict", exitCode: 0 });
    expect(spawnHolder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      label: "hook:hook-plugin", cwd: generationRoot,
      allowRead: [generationRoot], allowWrite: [dataDir], ownedReadRoots: [generationRoot], workspaceRoots: [],
      holderEnv: expect.objectContaining({ PLUGIN_ROOT: generationRoot, PLUGIN_DATA: dataDir }),
    }));
    expect(JSON.parse(input)).toMatchObject({ event: "pre" });
    expect(wrap).not.toHaveBeenCalled();
    expect(spawnManaged).not.toHaveBeenCalled();
    expect(spawnAccountRelay).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it("denies a Windows sandboxed hook whose holder refuses the grant without starting another way", async () => {
    sandboxActive = true;
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    spawnHolder.mockRejectedValue(new Error("grant refused"));
    const result = await runOneHookScript(runnable(), payload);
    expect(result).toMatchObject({ decision: "deny", reason: "sandbox unavailable: grant refused" });
    expect(spawnHolder).toHaveBeenCalledOnce();
    expect(wrap).not.toHaveBeenCalled();
    expect(spawnManaged).not.toHaveBeenCalled();
    expect(spawnAccountRelay).not.toHaveBeenCalled();
  });

  it("keeps timeout and captured output ceilings for bundled hooks", async () => {
    writeFileSync(script, "setInterval(() => {}, 1000)");
    const timed = await runOneHookScript(runnable(), payload, { timeoutMs: 100 });
    expect(timed).toMatchObject({ decision: "deny", timedOut: true });
    writeFileSync(script, `process.stdout.write('x'.repeat(${MAX_HOOK_STDOUT_BYTES * 2}))`);
    const capped = await runOneHookScript(runnable(), payload);
    expect(capped.decision).toBe("deny");
    expect(Buffer.byteLength(capped.rawStdout)).toBeLessThanOrEqual(MAX_HOOK_STDOUT_BYTES);
  });
});
