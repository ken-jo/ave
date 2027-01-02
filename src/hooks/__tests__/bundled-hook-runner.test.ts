vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

// User-hook tests explicitly admit a holder. Disabled routes exercise refusal.
vi.mock("../../shared/container-platform.js", async (original) => {
  const actual = await original<typeof import("../../shared/container-platform.js")>();
  return { ...actual, isContainerHolderRouteEnabled: (platform: NodeJS.Platform) => (platform !== "linux" || linuxHolder) && actual.isContainerHolderRouteEnabled(platform) };
});
import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { egressInvocationOwner, openEgressInvocation } from "../../permissions/egress-invocations.js";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { setProvenLinuxHolderRoute } from "../../permissions/linux-holder-route.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { MAX_HOOK_STDOUT_BYTES, type ScriptHookStdin } from "../script-hook-types.js";

const HOST_PLATFORM = process.platform;
let sandboxActive = false;
let linuxHolder = false;
let admissionOpen = true;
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
vi.mock("../../permissions/os-sandbox.js", async (original) => {
  const real = await original<typeof import("../../permissions/os-sandbox.js")>();
  return { ...real, isOsSandboxActive: () => sandboxActive };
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
vi.mock("../../sandbox/wrap-bundled-command.js", async (original) => {
  const real = await original<typeof import("../../sandbox/wrap-bundled-command.js")>();
  return {
    ...real,
    isMxcExtensionBackendSelected: () => process.platform === "win32" && sandboxActive,
    spawnMxcBundledHolder: (input: Parameters<typeof real.spawnMxcBundledHolder>[0]) =>
      spawnHolder.getMockImplementation() ? spawnHolder(input) : real.spawnMxcBundledHolder(input),
  };
});

import { resolveHostProgram } from "../../shared/host-program-path.js";
import { runOneHookScript } from "../script-hook-runner.js";
import { abandonManagedLaunch, createManagedResources, observeManagedProcessGroup, recordManagedCleanup, releaseManagedResources, spawnManaged, type ConfirmedExit } from "../../main/managed-child-processes.js";
import type { spawnMxcBundledHolder } from "../../sandbox/wrap-bundled-command.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, getHostShellExecutionPlan,
  posixContainerOnlyCapability, setContainerShellSubstrate, setLinuxHolderSupport,
  setActiveSandboxCapability, setShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";
import { _forgetMxcRuntimeRootForTest, currentMxcRuntimeHost, establishMxcRuntimeRoot } from "../../permissions/mxc-runtime-root.js";
import { startEgressRelayService, stopEgressRelayService } from "../../permissions/egress-relay/relay.js";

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

/** The hook as Windows names it. The host's own node may be `/usr/bin/node`, which Windows rules read as a Git Bash program. */
const windowsNode = "C:\\Program Files\\nodejs\\node.exe";
const windowsRunnable = () => ({ ...runnable(), command: [windowsNode, script] });

const NO_HOLDER_PLATFORM = "linux" as const;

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
  expect(plan).toMatchObject({ mode: "os-sandbox", substrate: "mxc" });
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
  __resetSandboxRequestedAtBootForTest();
  __resetActiveSandboxCapabilityForTest();
  sandboxActive = false;
  linuxHolder = false;
  setProvenLinuxHolderRoute(undefined);
  setLinuxHolderSupport(undefined);
  admissionOpen = true;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  spawnHolder.mockReset();
  nativeHolder.translate.mockReset();
  nativeHolder.start.mockReset();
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

  it.each(["while the sandbox is prepared", "after the sandbox is prepared"])("names the changed file instead of the sandbox when a hook changes %s", async (when) => {
    const options = admitLinuxHolder();
    const holder = hookHolder({ action: "allow", reason: "should not run" });
    let current = true;
    spawnHolder.mockImplementationOnce(async (input) => {
      current = false;
      if (when.startsWith("while")) input.assertStillValid?.();
      return holder;
    });
    const { confinement: _confinement, ...userHook } = runnable();
    expect(await runOneHookScript({ ...userHook, validateTrust: () => current, changedText: () => "check.cjs changed" }, payload, options))
      .toMatchObject({ decision: "deny", reason: "check.cjs changed", failure: "trust-changed" });
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("refuses a hook whose check throws", async () => {
    const options = admitLinuxHolder();
    const holder = hookHolder({ action: "allow", reason: "should not run" });
    spawnHolder.mockImplementationOnce(async (input) => {
      input.assertStillValid?.();
      return holder;
    });
    const { confinement: _confinement, ...userHook } = runnable();
    expect(await runOneHookScript({ ...userHook, validateTrust: () => { throw new Error("the package is gone"); } }, payload, options))
      .toMatchObject({ decision: "deny", reason: expect.stringContaining("the package is gone") });
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("uses the ordinary route for a user hook with only worker confinement", async () => {
    writeFileSync(script, "process.stdout.write(JSON.stringify({action:'allow',reason:'ordinary user hook'}))");
    sandboxActive = true;
    const { confinement: _confinement, ...userHook } = runnable();
    // The platform is simulated, so the plain spawn gets an absolute program instead of a host PATH lookup.
    const node = resolveHostProgram("node");
    vi.spyOn(process, "platform", "get").mockReturnValue(NO_HOLDER_PLATFORM);
    const result = await runOneHookScript({ ...userHook, command: [node, script] }, payload, { cwd: dataDir });
    expect(result.decision, result.reason).toBe("allow");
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

  it("runs the rest of a managed hook's release past a rejected cleanup and retries only that step", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue(NO_HOLDER_PLATFORM);
    const cleanup = vi.fn(async () => {});
    cleanup.mockRejectedValueOnce(new Error("launch cleanup failed"));
    const resources = createManagedResources();
    const invocation = openEgressInvocation({ kind: "worker", role: "hook", pluginId: undefined, instanceId: "release-retry" });
    const home = mkdtempSync(join(root, "hook-home-"));
    const removeHome = vi.fn(() => rmSync(home, { recursive: true, force: true }));
    recordManagedCleanup(resources, cleanup, invocation.release, removeHome);
    const child = new ChildProcess();
    Object.defineProperty(child, "pid", { value: undefined });
    const exit = observeManagedProcessGroup(child, resources);
    child.emit("close", 0, null);
    const receipt = await exit.confirmExit();
    if (!receipt) throw new Error("Expected a confirmed exit.");
    await expect(releaseManagedResources(resources, receipt)).rejects.toThrow("launch cleanup failed");
    expect(egressInvocationOwner(invocation.token)).toBeUndefined();
    expect(existsSync(home)).toBe(false);
    await releaseManagedResources(resources, receipt);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(removeHome).toHaveBeenCalledOnce();
  });

  it("checks process admission before allocating a holder", async () => {
    sandboxActive = true;
    admissionOpen = false;
    await expect(runOneHookScript(runnable(), payload)).rejects.toThrow("hook admission closed");
    expect(spawnHolder).not.toHaveBeenCalled();
    expect(spawnManaged).not.toHaveBeenCalled();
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
        workerStatus: { state: "unknown" },
        id: 1, stdin, stdout, stderr, completion, dispose: vi.fn(async () => {}),
        diagnostics: { nodeVersion: process.version, nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "fixture" },
        startEvidence: undefined, fenceInput: vi.fn(), retryDisposal: vi.fn(async () => {}),
      },
      confinement: "windows-mxc", release, quarantined: false,
    });
    sandboxActive = true;
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const result = await runOneHookScript({ ...windowsRunnable(), env: { HOOK_PROBE: "-a=b" } }, payload);
    expect(result).toMatchObject({ decision: "allow", reason: "holder verdict", exitCode: 0 });
    expect(spawnHolder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      label: "hook:hook-plugin", cwd: generationRoot,
      allowRead: [generationRoot], allowWrite: [dataDir], ownedReadRoots: [generationRoot], workspaceRoots: [],
      command: windowsNode, args: [script],
      holderEnv: expect.objectContaining({ PLUGIN_ROOT: generationRoot, PLUGIN_DATA: dataDir, HOOK_PROBE: "-a=b", PYTHONDONTWRITEBYTECODE: "1" }),
    }));
    expect(JSON.parse(input)).toMatchObject({ event: "pre" });
    expect(spawnManaged).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it("denies a Windows sandboxed hook whose holder refuses the grant without starting another way", async () => {
    sandboxActive = true;
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    spawnHolder.mockRejectedValue(new Error("grant refused"));
    const result = await runOneHookScript(windowsRunnable(), payload);
    expect(result).toMatchObject({ decision: "deny", reason: "sandbox unavailable: grant refused" });
    expect(spawnHolder).toHaveBeenCalledOnce();
    expect(spawnManaged).not.toHaveBeenCalled();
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
