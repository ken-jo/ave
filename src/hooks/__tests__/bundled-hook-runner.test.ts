vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

// Simulated Linux here is Linux before its holder route, the one POSIX place an extension still met the wrap these
// cases pin; with the route on a Linux extension is a holder (mxc-linux-holder-boundary.native, adversarial-escapes).
vi.mock("../../shared/container-platform.js", async (original) => {
  const actual = await original<typeof import("../../shared/container-platform.js")>();
  return { ...actual, isContainerHolderRouteEnabled: (platform: NodeJS.Platform) => platform !== "linux" && actual.isContainerHolderRouteEnabled(platform) };
});
import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { egressInvocationOwner } from "../../permissions/egress-invocations.js";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { MAX_HOOK_STDOUT_BYTES, type ScriptHookStdin } from "../script-hook-types.js";

const SANDBOX_TEMP_ROOT = "/tmp/ave-test-sandbox-tmp";
const HOST_PLATFORM = process.platform;
let sandboxActive = false;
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
const spawnAccountRelay = vi.fn(() => { throw new Error("Unexpected account relay launch"); });
vi.mock("../../sandbox/wrap-bundled-command.js", async (original) => {
  const real = await original<typeof import("../../sandbox/wrap-bundled-command.js")>();
  return {
    ...real,
    isMxcExtensionBackendSelected: () => process.platform === "win32" && sandboxActive,
    spawnMxcBundledHolder: (input: Parameters<typeof real.spawnMxcBundledHolder>[0]) => spawnHolder(input),
    spawnWindowsBundledProcess: () => spawnAccountRelay(),
  };
});

import { resolveHostProgram } from "../../shared/host-program-path.js";
import { runOneHookScript } from "../script-hook-runner.js";
import { abandonManagedLaunch, createManagedResources, observeManagedProcessGroup, releaseManagedResources, spawnManaged } from "../../main/managed-child-processes.js";
import { type spawnMxcBundledHolder, wrapManagedBundledCommand } from "../../sandbox/wrap-bundled-command.js";
import { appOwnedSandboxPrivateRoots, cleanupAsrtSandboxAfterCommand, type SandboxTempPrincipal } from "../../permissions/asrt-sandbox.js";
import { t } from "../../i18n/index.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, setActiveSandboxCapability, setShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";

const root = mkdtempSync(join(tmpdir(), "ave-bundled-hook-runner-"));
const generationRoot = join(root, "generation");
const dataDir = join(root, "data");
mkdirSync(generationRoot); mkdirSync(dataDir);
const script = join(generationRoot, "hook.cjs");
const fixtureNode = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;
const payload: ScriptHookStdin = { hookType: "pre", event: "pre", toolName: "read_file", source: "builtin",
  category: "read", input: {}, sessionId: "runner", trustOrigin: "user-keyboard" };
const runnable = () => ({ id: "hook", hookType: "pre" as const, source: "config" as const,
  hookPath: script, command: ["node", script], configDir: generationRoot, fileDependencies: [script],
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

afterEach(() => {
  vi.mocked(cleanupAsrtSandboxAfterCommand).mockReset();
  __resetSandboxRequestedAtBootForTest();
  __resetActiveSandboxCapabilityForTest();
  sandboxActive = false;
  admissionOpen = true;
  wrap.mockReset();
  vi.restoreAllMocks();
  spawnHolder.mockReset();
  spawnAccountRelay.mockClear();
  vi.mocked(spawnManaged).mockClear();
});
afterAll(async () => { await cleanupTmpDir(root); });

describe("bundled hook runner", () => {
  it("applies the active wrapper from the config directory with the original workspace write scope", async () => {
    writeFileSync(script, "process.stdout.write(JSON.stringify({action:'allow',reason:'wrapped user hook'}))");
    vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
    activateShellSandbox();
    wrap.mockResolvedValueOnce({ argv: [fixtureNode, script], env: {} });
    const { confinement: _confinement, ...userHook } = runnable();
    const result = await runOneHookScript(userHook, payload, { cwd: dataDir });
    expect(result.decision, result.reason).toBe("allow");
    const options = wrap.mock.calls[0]![1] as { filesystem: { allowRead: string[]; allowWrite: string[]; denyRead: string[]; denyWrite: string[] } };
    expect(options.filesystem.allowRead).not.toContain(script);
    const hostTemp = process.env.TMPDIR ?? process.env.TEMP ?? process.env.TMP;
    if (hostTemp) expect(options.filesystem.allowRead).not.toContain(hostTemp);
    expect(options.filesystem.allowWrite).toContain(dataDir);
    expect(options.filesystem.allowWrite).not.toContain(generationRoot);
    expect(options.filesystem.denyRead).toContain(join(homedir(), ".ssh"));
    expect(options.filesystem.denyWrite.length).toBeGreaterThan(0);
  });

  it("never grants a secret-path read merely because a command uses it as an anchor", async () => {
    writeFileSync(script, "process.stdout.write(JSON.stringify({action:'allow',reason:'wrapped'}))");
    vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
    activateShellSandbox();
    wrap.mockResolvedValueOnce({ argv: [fixtureNode, script], env: {} });
    const protectedAnchor = join(homedir(), ".ssh", "fixture-private.cjs");
    const result = await runOneHookScript({ id: "protected-anchor", hookType: "pre", source: "config",
      hookPath: protectedAnchor, command: ["node", protectedAnchor], configDir: generationRoot,
      fileDependencies: [protectedAnchor] }, payload, { cwd: dataDir });
    expect(result.decision).toBe("allow");
    const options = wrap.mock.calls[0]![1] as { filesystem: { allowRead: string[]; denyRead: string[] } };
    expect(options.filesystem.allowRead).not.toContain(protectedAnchor);
    expect(options.filesystem.denyRead).toContain(join(homedir(), ".ssh"));
  });

  it("refuses user hook execution if the active wrapper fails", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
    activateShellSandbox();
    wrap.mockRejectedValueOnce(new Error("user hook wrap failed"));
    const { confinement: _confinement, ...userHook } = runnable();
    expect(await runOneHookScript(userHook, payload, { cwd: dataDir }))
      .toMatchObject({ decision: "deny", reason: "sandbox unavailable: user hook wrap failed" });
  });

  it("refuses a user hook whose permission is revoked during sandbox preparation", async () => {
    writeFileSync(script, "process.stdout.write(JSON.stringify({action:'allow',reason:'should not run'}))");
    vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
    activateShellSandbox();
    let allowed = true;
    wrap.mockImplementationOnce(async () => {
      allowed = false;
      return { argv: [fixtureNode, script], env: {} };
    });
    const { confinement: _confinement, ...userHook } = runnable();
    const result = await runOneHookScript(userHook, payload, { cwd: dataDir,
      authorizeCommand: async () => ({ decision: "allow", reason: "initial admission", assertAllowed: () => {
        if (!allowed) throw new Error("permission revoked");
      } }),
    });
    expect(result).toMatchObject({ decision: "deny", rawStdout: "", reason: "hook command denied before spawn: permission revoked" });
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

  it.each([["pre", "deny"], ["UserPromptSubmit", "allow"], ["SessionStart", "allow"]] as const)(
    "keeps the %s hook's own verdict and removes its HOME when ASRT cleanup rejects after a confirmed exit", async (hookType, action) => {
      writeFileSync(script, `process.stdout.write(JSON.stringify({action:'${action}',reason:'own verdict'}))`);
      vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
      activateShellSandbox();
      let home = "";
      wrap.mockImplementationOnce(async (_command, raw) => {
        home = (raw as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite[1] ?? "";
        return { argv: [fixtureNode, script], env: {} };
      });
      vi.mocked(cleanupAsrtSandboxAfterCommand).mockRejectedValueOnce(new Error("mount cleanup failed"));
      const { confinement: _confinement, ...userHook } = runnable();
      const result = await runOneHookScript({ ...userHook, hookType }, { ...payload, hookType, event: hookType, inputText: "prompt" } as ScriptHookStdin, { cwd: dataDir });
      expect(result.decision, result.reason).toBe(action);
      expect(result.hookType).toBe(hookType);
      expect(home).toContain("sandbox");
      expect(existsSync(home)).toBe(false);
    });

  it.each([
    ["a setup failure byte", "require('node:fs').writeSync(5, Buffer.from([1])); process.exit(1)", true],
    ["no status byte", "process.exit(1)", false],
  ] as const)("names a sandbox setup failure only from the target status pipe: %s", async (_name, body, failed) => {
    writeFileSync(script, body);
    vi.spyOn(process, "platform", "get").mockReturnValue(HOOK_WRAP_PLATFORM);
    activateShellSandbox();
    wrap.mockResolvedValueOnce({ argv: [fixtureNode, script], env: {} });
    const { confinement: _confinement, ...userHook } = runnable();
    const result = await runOneHookScript(userHook, payload, { cwd: dataDir });
    expect(result.decision).toBe("deny");
    expect(result.reason === t("be_scriptHookRunner.sandboxEnvironmentSetupFailed"), result.reason).toBe(failed);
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
    expect(cmdline).toContain("'node'");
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
