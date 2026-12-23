import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import { PYTHON_VERSION } from "../../../.github/scripts/python-archive-cache.mjs";
import { resolveUvTarget } from "../../../scripts/uv-targets.mjs";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { openMxcMachineFixture } from "../../__tests__/support/mxc-machine-fixture.js";
import { traceMxcNativeSupervisor } from "../../__tests__/support/mxc-native-supervisor-trace.js";
import { mxcFixtureBootstrapSha256 } from "../../__tests__/support/mxc-supervisor-install.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { planWindowsSandbox } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { startEgressRelayService, stopEgressRelayService } from "../../permissions/egress-relay/relay.js";
import { assertMxcHolderRuntime } from "../../permissions/mxc-extension-process.js";
import { establishMxcRuntimeRoot } from "../../permissions/mxc-runtime-root.js";
import { assertHostWxcExecPin, getHostWxcExecIdentity } from "../../permissions/mxc-windows.js";
import * as osSandbox from "../../permissions/os-sandbox.js";
import { __resetWindowsSandboxSubstrateForTest, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import { publishWindowsExtensionBootLauncher } from "../../permissions/windows-extension-start-integrity.js";
import { _resetAveHomePrivacyForTest, ensureAveHomePrivate, readWindowsDirectoryDacls, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { hostRuntimeReads, spawnMxcBundledHolder } from "../wrap-bundled-command.js";

vi.unmock("../../shared/windows-boot-path-facts.js");

interface RuntimeResult {
  readonly error?: string;
  readonly status: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
}

// The supervisor pins the holder image to the machine installation. The
// managed runtime binaries are children of that holder and inherit its policy.
const RUN_RUNTIME = [
  'const { spawnSync } = require("node:child_process");',
  'const { statSync } = require("node:fs");',
  'const { tmpdir } = require("node:os");',
  'const { dirname, join } = require("node:path");',
  'const temp = join(dirname(process.env.HOME), "temp").toLowerCase();',
  'if ([process.env.TEMP, process.env.TMP, process.env.TMPDIR, tmpdir()].some(value => value?.toLowerCase() !== temp) ||',
  '    process.env.LOCALAPPDATA?.toLowerCase() !== process.env.HOME.toLowerCase() || !statSync(tmpdir()).isDirectory())',
  '  throw new Error("Runtime holder did not inherit the sealed staging directories");',
  'const [command, ...args] = process.argv.slice(1);',
  'const result = spawnSync(command, args, { encoding: "utf8" });',
  // The host closes stdin after checking the boundary while this holder is still alive.
  'process.stdin.resume();',
  'console.log(JSON.stringify({ error: result.error?.code, status: result.status, stdout: result.stdout, stderr: result.stderr }));',
].join(" ");

async function runRuntime(
  launcher: string,
  command: string,
  args: string[],
  allowRead: string[],
  runtimeBoundary?: string,
): Promise<RuntimeResult> {
  const reads = [dirname(launcher), ...allowRead];
  const systemRoot = windowsSystemRoot();
  const holder = await spawnMxcBundledHolder({
    label: "runtime-grant",
    command: launcher,
    args: ["-e", RUN_RUNTIME, "--", command, ...args],
    baseEnv: { SYSTEMROOT: systemRoot, PATH: join(systemRoot, "System32") },
    holderEnv: {},
    allowRead: reads,
    ownedReadRoots: reads,
    allowWrite: [],
    egressOwner: { kind: "worker", role: "worker", pluginId: undefined, instanceId: "runtime-grant", network: "offline" },
    workerTransport: "output-only-v1",
  });
  try {
    if (holder.confinement !== "windows-mxc") throw new Error("Expected a Windows runtime holder");
    const { stdin, stdout, stderr, completion } = holder.process;
    const lines = createInterface({ input: stdout, crlfDelay: Infinity });
    try {
      const [runtimeResult, errors, result] = await Promise.all([
        lines[Symbol.asyncIterator]().next().then(({ done, value }) => {
          if (done) throw new Error("Runtime holder closed stdout before reporting a result");
          const runtimeResult = JSON.parse(value) as RuntimeResult;
          if (runtimeBoundary !== undefined) expectBoundaryUntouched(runtimeBoundary);
          stdin.end();
          return runtimeResult;
        }),
        text(stderr),
        completion,
      ]);
      expect(result, errors).toMatchObject({ exitCode: 0, timedOut: false });
      return runtimeResult;
    } finally {
      lines.close();
    }
  } finally {
    await holder.release();
  }
}

function expectBoundaryUntouched(runtime: string): void {
  const [boundary] = readWindowsDirectoryDacls([runtime]);
  if (!boundary) throw new Error("Runtime boundary DACL is unavailable");
  expect(boundary).toMatchObject({ protected: true, ownerSid: boundary.currentUserSid });
  // The private shape is the user and SYSTEM, in either order; a container entry here would be the defect.
  expect(boundary.rules?.map((rule) => rule.sid).toSorted()).toEqual([boundary.currentUserSid, "S-1-5-18"].toSorted());
}

describe.runIf(process.platform === "win32")("runtime boundary read grants under the Windows container", () => {
  it("runs uv and a venv interpreter from the runtime boundary with only their children granted", { timeout: 300_000 }, async (context) => {
    const trace = traceMxcNativeSupervisor("runtime-grant");
    if (trace) context.onTestFinished(trace.finish);
    const sourceResources = { resourcePath: resolve("resources"), isPackaged: false };
    configureHostResources(sourceResources);
    const mxc = await requireMxcCapability(context.skip);

    const created = mkdtempSync(join(tmpdir(), "mxc-runtime-grant-"));
    const executable = process.execPath;
    let fixture: Awaited<ReturnType<typeof openMxcMachineFixture>> | undefined;
    let relayStarted = false;
    let bootGuard: { mockRestore(): void } | undefined;
    try {
      fixture = await openMxcMachineFixture("Ave-Runtime-", process.env.AVE_TEST_NODE_EXEC_PATH ?? executable);
      const helperSha256 = mxcFixtureBootstrapSha256(fixture.resources);
      establishMxcRuntimeRoot();
      setFixtureOwner(created);
      const container = realpathSync.native(created);
      const home = join(container, "ave-home");
      const runtime = join(home, "runtime");
      const work = join(container, "work");
      mkdirSync(work);
      vi.stubEnv("AVE_HOME", home);
      const privacy = ensureAveHomePrivate(home);
      expect(privacy, JSON.stringify(privacy)).toMatchObject({ enforcement: "win32-dacl" });
      setAveHomePrivacyAtBoot(privacy);

      const target = resolveUvTarget(process.platform, process.arch);
      const uvDirectory = join(home, "runtime", "uv", target.dir, "fixture");
      mkdirSync(uvDirectory, { recursive: true });
      const uv = join(uvDirectory, target.bin);
      copyFileSync(resolve("resources", "uv", target.dir, target.bin), uv);
      // Built on the host as provisioning does, with the managed interpreter inside the env root, so the venv's base
      // interpreter is the `python` child the grant names.
      const env = join(home, "runtime", "python-envs", "fixture-env");
      mkdirSync(env, { recursive: true });
      const uvEnv = { ...process.env, UV_PYTHON_INSTALL_DIR: join(env, "python"), UV_CACHE_DIR: join(env, "uv-cache"),
        // Reuse only downloaded archives; the interpreter, venv and package cache remain inside this fixture.
        UV_PYTHON_CACHE_DIR: process.env.UV_PYTHON_CACHE_DIR ?? join(env, "python-archives"),
        ...(process.env.AVE_PYTHON_DOWNLOAD_MIRROR ? { UV_PYTHON_INSTALL_MIRROR: process.env.AVE_PYTHON_DOWNLOAD_MIRROR } : {}),
        UV_PYTHON_PREFERENCE: "only-managed", UV_NO_PROGRESS: "1" };
      execFileSync(uv, ["python", "install", PYTHON_VERSION, "--no-bin", "--no-registry"], { env: uvEnv, windowsHide: true, stdio: "pipe" });
      execFileSync(uv, ["venv", join(env, "venv"), "--python", PYTHON_VERSION], { env: uvEnv, windowsHide: true, stdio: "pipe" });
      const python = join(env, "venv", "Scripts", "python.exe");
      // A pip-synced package, as provisioning installs one from the plugin lockfile: uv links it into site-packages from the uv cache
      // beside the venv (hardlinks on one volume), so the grant on `venv` must reach files whose other name sits in the ungranted cache.
      const requirements = join(env, "requirements.lock");
      writeFileSync(requirements, "six==1.16.0\n");
      execFileSync(uv, ["pip", "sync", requirements, "--python", python], { env: uvEnv, windowsHide: true, stdio: "pipe" });

      const node = fixture.executable;
      process.execPath = node;
      configureHostResources({ resourcePath: fixture.resources, isPackaged: true });
      vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", helperSha256);
      const launcher = getHostWxcExecIdentity();
      assertHostWxcExecPin(launcher);
      publishWindowsExtensionBootLauncher(launcher);
      await assertMxcHolderRuntime();
      const { substrate } = planWindowsSandbox({ shellRequested: false, workerRequested: true, mxc,
        extensionMxc: { state: "available" }, windowsBuild: null });
      setWindowsSandboxSubstrate(substrate);
      // Starting the whole sandbox here would include the real user's folders, so this test does not cover the boot guard.
      bootGuard = vi.spyOn(osSandbox, "assertExtensionStartAllowed").mockImplementation(() => {});
      startEgressRelayService({ ask: async () => false });
      relayStarted = true;

      expectBoundaryUntouched(runtime);
      trace?.mark("runtime-uv-denied");
      expect(await runRuntime(node, uv, ["--version"], [])).toMatchObject({
        error: expect.stringMatching(/^(?:EACCES|EPERM|ENOENT)$/),
        status: null,
      });

      const uvReads = hostRuntimeReads(uv);
      expect(uvReads).toEqual([join(runtime, "uv")]);
      trace?.mark("runtime-uv-granted");
      expect(await runRuntime(node, uv, ["--version"], uvReads, runtime)).toMatchObject({
        status: 0,
        stdout: expect.stringMatching(/^uv \d/),
      });
      const pythonReads = hostRuntimeReads(python);
      expect(pythonReads).toEqual([join(env, "venv"), join(env, "python")]);
      const probe = join(work, "probe.py");
      writeFileSync(probe, [
        "import os, sys, tempfile, six",
        "temp = os.path.join(os.path.dirname(os.environ['HOME']), 'temp')",
        "assert os.path.normcase(tempfile.gettempdir()) == os.path.normcase(temp)",
        "with tempfile.TemporaryFile() as output:",
        "    output.write(b'staged')",
        "print(sys.prefix)",
        "print(sys.base_prefix)",
        "print(six.__file__)",
      ].join("\n"));
      trace?.mark("runtime-python-granted");
      const result = await runRuntime(node, python, ["-I", probe], [work, ...pythonReads], runtime);
      expect(result.status, result.error ?? result.stderr).toBe(0);
      const [prefix, basePrefix, sixFile] = result.stdout?.trim().toLowerCase().split(/\r?\n/) ?? [];
      expect(prefix).toBe(join(env, "venv").toLowerCase());
      expect(basePrefix?.startsWith(`${join(env, "python").toLowerCase()}${sep}`)).toBe(true);
      expect(sixFile?.startsWith(`${join(env, "venv").toLowerCase()}${sep}`)).toBe(true);
      expectBoundaryUntouched(runtime);
    } finally {
      process.execPath = executable;
      configureHostResources(sourceResources);
      bootGuard?.mockRestore();
      publishWindowsExtensionBootLauncher(undefined);
      __resetWindowsSandboxSubstrateForTest();
      vi.unstubAllEnvs();
      _resetAveHomePrivacyForTest();
      try {
        if (relayStarted) await stopEgressRelayService();
      } finally {
        try {
          await cleanupTmpDir(created);
        } finally {
          fixture?.dispose();
        }
      }
    }
  });
});
