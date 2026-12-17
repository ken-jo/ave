import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { resolveUvTarget } from "../../../scripts/uv-targets.mjs";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { openMxcMachineFixture } from "../../__tests__/support/mxc-machine-fixture.js";
import { mxcFixtureImageIdentity } from "../../__tests__/support/mxc-supervisor.js";
import { mxcFixtureBootstrapSha256 } from "../../__tests__/support/mxc-supervisor-install.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { planWindowsSandbox } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { prepareMxcPluginChildLaunch } from "../../plugins/isolation/mxc-plugin-child-launch.js";
import { spawnMxcPluginChild, type MxcPluginChild } from "../../plugins/isolation/mxc-plugin-child.js";
import { type PluginWorkerExitInfo, WORKER_CONTROL_FRAME_BYTES_MAX } from "../../plugins/public-contract.js";
import { hostRuntimeReads } from "../../sandbox/wrap-bundled-command.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { buildSafeChildEnv } from "../../tools/safe-env.js";
import { startEgressRelayService, stopEgressRelayService } from "../egress-relay/relay.js";
import { assertManagedPythonBootstrap, assertOrdinaryManagedPythonPath, managedPythonMarkerMatches, prepareManagedPythonBootstrap, selectManagedPythonWorker } from "../managed-python-worker.js";
import { buildMxcConfinedChildRequest } from "../mxc-confined-child-request.js";
import { assertMxcHolderRuntime, mxcSupervisorEnvironment, spawnMxcExtensionProcess } from "../mxc-extension-process.js";
import { liveMxcPluginChildHolder } from "../mxc-holder-lifetime.js";
import { establishMxcRuntimeRoot } from "../mxc-runtime-root.js";
import { assertHostWxcExecPin, getHostWxcExecIdentity, rankMxcFilesystem } from "../mxc-windows.js";
import { admitMxcExtensionFilesystem, getDefaultSensitiveWriteDenyEntries } from "../os-sandbox.js";
import { __resetWindowsSandboxSubstrateForTest, setWindowsSandboxSubstrate } from "../sandbox-capability.js";
import { publishWindowsExtensionBootLauncher } from "../windows-extension-start-integrity.js";
import { runWithWindowsMxcWorkerParent, spawnWorker } from "../worker-spawn.js";
import { WORKER_CONTROL_PROTOCOL, WORKER_CONTROL_VERSION } from "../worker-stdio-control.js";

function testRunHome(): string {
  const home = process.env.AVE_TEST_RUN_HOME;
  if (!home) throw new Error("AVE_TEST_RUN_HOME is not set");
  return home;
}

vi.mock("../mxc-extension-process.js", { spy: true });

function managedPythonFixture(source: string) {
  const target = resolveUvTarget("win32", "x64");
  const pin = target.managedPython;
  if (!pin) throw new Error("Expected a managed Python pin for Windows x64");
  if (source.length === 0) throw new Error("AVE_TEST_MXC_MANAGED_PYTHON_ENV is set but empty");
  const image = join(source, "python", pin.key, "python.exe");
  const marker = join(source, "venv", ".ready");
  if (!statSync(image, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`AVE_TEST_MXC_MANAGED_PYTHON_ENV is missing its managed Python image: ${image}`);
  }
  if (!statSync(marker, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`AVE_TEST_MXC_MANAGED_PYTHON_ENV is missing its managed Python marker: ${marker}`);
  }
  return { target, pin, marker };
}

const WORKER = `
import asyncio
import ctypes
from ctypes import wintypes
import json
import os
import socket
import sys
import threading

def appcontainer_token():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    advapi = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    advapi.OpenProcessToken.argtypes = (wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE))
    advapi.GetTokenInformation.argtypes = (
        wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)
    )
    token = wintypes.HANDLE()
    if not advapi.OpenProcessToken(kernel.GetCurrentProcess(), 8, ctypes.byref(token)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        value = wintypes.DWORD()
        returned = wintypes.DWORD()
        if not advapi.GetTokenInformation(token, 29, ctypes.byref(value), ctypes.sizeof(value), ctypes.byref(returned)):
            raise ctypes.WinError(ctypes.get_last_error())
        return value.value
    finally:
        kernel.CloseHandle(token)

def forbid_inet(event, args):
    if event == "socket.__new__" and args[1] in (socket.AF_INET, socket.AF_INET6):
        print("Unexpected INET socket in worker", file=sys.stderr, flush=True)
        os._exit(79)

sys.addaudithook(forbid_inet)
token = appcontainer_token()
assert token == 1
loop = asyncio.new_event_loop()
ready = threading.Event()
awakened = loop.create_future()
def wake():
    if ready.wait(3):
        loop.call_soon_threadsafe(awakened.set_result, True)

thread = threading.Thread(target=wake, daemon=True)
thread.start()
try:
    loop.call_soon(ready.set)
    assert loop.run_until_complete(asyncio.wait_for(awakened, 5))
    for line in sys.stdin:
        request = json.loads(line)
        method = request["method"]
        if method.endswith("/hello"):
            result = {"protocol": request["params"]["protocol"], "version": "1"}
        elif method == "health":
            result = {"appContainer": token, "threadWakeup": awakened.result()}
        else:
            raise AssertionError(method)
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
finally:
    thread.join(3)
    loop.close()
`;

it.runIf(process.platform === "win32" && process.arch === "x64")(
  "answers hello from a managed Python AppContainer without INET sockets",
  { timeout: 180_000 },
  async (context) => {
    const source = process.env.AVE_TEST_MXC_MANAGED_PYTHON_ENV;
    if (source === undefined) {
      context.skip("Set AVE_TEST_MXC_MANAGED_PYTHON_ENV to a provisioned managed runtime environment");
      return;
    }
    const { target, pin, marker: sourceMarker } = managedPythonFixture(source);
    if (!process.env.AVE_TEST_MXC_MACHINE_FIXTURE) {
      context.skip("Requires an admin-provisioned machine fixture unavailable in local runs and CI");
      return;
    }
    const sourceResources = { resourcePath: join(process.cwd(), "resources"), isPackaged: false };
    configureHostResources(sourceResources);
    const mxc = await requireMxcCapability(context.skip);
    const fixture = await openMxcMachineFixture("Ave-Python-", process.execPath);
    const executable = process.execPath;
    let root: string | undefined;
    let parent: MxcPluginChild | undefined;
    let parentStartAttempted = false;
    let relayStarted = false;
    const start = vi.mocked(spawnMxcExtensionProcess);
    start.mockClear();
    try {
      root = realpathSync.native(mkdtempSync(join(testRunHome(), "mxc-python-")));
      const hostHome = join(root, "home");
      const localAppData = join(root, "local");
      const parentFiles = join(root, "plugin");
      const workerFiles = join(root, "payload");
      for (const directory of [hostHome, localAppData, parentFiles, workerFiles]) mkdirSync(directory);
      vi.stubEnv("AVE_HOME", hostHome);
      vi.stubEnv("LOCALAPPDATA", localAppData);
      establishMxcRuntimeRoot();

      const sourceSelection = JSON.parse(readFileSync(sourceMarker, "utf8")) as { lockDigest?: string };
      const lockDigest = sourceSelection.lockDigest ?? "";
      expect(lockDigest).toMatch(/^[a-f0-9]{64}$/u);
      const runtime = join(hostHome, "runtime", "python-envs", `${target.dir}-py312-${lockDigest.slice(0, 24)}`);
      mkdirSync(runtime, { recursive: true });
      protectAveHomeFixture(hostHome);
      protectAveHomeFixture(join(hostHome, "runtime"));
      for (const directory of ["python", "venv"]) {
        cpSync(join(source, directory), join(runtime, directory), { recursive: true, errorOnExist: true });
      }
      const image = realpathSync.native(join(runtime, "python", pin.key, "python.exe"));
      prepareManagedPythonBootstrap(image);
      const launcher = join(runtime, "venv", "Scripts", "python.exe");
      const sitePackages = join(runtime, "venv", "Lib", "site-packages");
      const marker = join(runtime, "venv", ".ready");
      const selection = { lockDigest, target: target.dir, build: pin.key, archiveSha256: pin.sha256, uvSha256: pin.uvBinarySha256 };
      const binding = { image, launcher, sitePackages, assertCurrent() {
        assertOrdinaryManagedPythonPath(image, false);
        assertManagedPythonBootstrap(image);
        assertOrdinaryManagedPythonPath(launcher, false);
        assertOrdinaryManagedPythonPath(sitePackages, true);
        expect(managedPythonMarkerMatches(marker, selection)).toBe(true);
      } };

      process.execPath = fixture.executable;
      configureHostResources({ resourcePath: fixture.resources, isPackaged: true });
      vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", mxcFixtureBootstrapSha256(fixture.resources));
      const identity = getHostWxcExecIdentity();
      assertHostWxcExecPin(identity);
      publishWindowsExtensionBootLauncher(identity);
      assertMxcHolderRuntime();
      const { substrate } = planWindowsSandbox({
        shellRequested: false, workerRequested: true, mxc, extensionMxc: { state: "available" }, windowsBuild: null,
      });
      setWindowsSandboxSubstrate(substrate);
      startEgressRelayService({ ask: async () => false });
      relayStarted = true;

      const pluginId = "asyncio-fixture";
      const entry = join(parentFiles, "entry.cjs");
      writeFileSync(entry, "process.stdin.resume();\n");
      const intent = { pluginId, cwd: parentFiles, command: fixture.executable, args: [entry],
        envelope: { read: [parentFiles], write: [] }, baseEnv: buildSafeChildEnv(), floorPierces: [] };
      const launch = await prepareMxcPluginChildLaunch({ ...intent, pluginDataDir: join(root, "data") });
      parentStartAttempted = true;
      parent = await spawnMxcPluginChild(launch, intent);
      expect(parent.containerConfinement).toBe("windows-mxc");
      const holder = liveMxcPluginChildHolder(pluginId);
      if (!holder) throw new Error("Expected a live native plugin parent");

      const script = join(workerFiles, "worker.py");
      writeFileSync(script, WORKER);
      const effective = selectManagedPythonWorker({
        workerId: "probe", control: "stdio-control-v1", command: launcher,
        args: [script], allowReadPaths: [workerFiles],
      }, binding);
      const worker = await runWithWindowsMxcWorkerParent(holder, () => spawnWorker({ ...effective, pluginId }), binding);
      if (worker.control !== "stdio-control-v1") throw new Error("Expected stdio control");
      const exited = new Promise<PluginWorkerExitInfo>((resolve) => worker.onExit(resolve));
      await expect(worker.request("health")).resolves.toEqual({ appContainer: 1, threadWakeup: true });

      expect(start).toHaveBeenCalledTimes(2);
      const launchResult = start.mock.results[1];
      if (launchResult?.type !== "return") throw new Error("Expected a native worker supervisor");
      const owned = await launchResult.value;
      owned.stdin.end();
      await expect(owned.completion).resolves.toEqual({ exitCode: 0, timedOut: false });
      await expect(exited).resolves.toEqual({ code: 0, signal: null, reason: "exited" });
    } finally {
      try {
        if (parent) {
          parent.link.terminate("fixture complete");
          await parent.waitForExit();
        }
      } finally {
        try {
          if (relayStarted) await stopEgressRelayService();
        } finally {
          process.execPath = executable;
          configureHostResources(sourceResources);
          publishWindowsExtensionBootLauncher(undefined);
          __resetWindowsSandboxSubstrateForTest();
          start.mockClear();
          vi.unstubAllGlobals();
          vi.unstubAllEnvs();
          fixture.dispose();
        }
      }
      if (root && (parent || !parentStartAttempted)) await cleanupTmpDir(root);
    }
  },
);

const SDK_RUNNER = `
const { buffer } = require("node:stream/consumers");
const chunks = [];
process.stdin.on("data", chunk => chunks.push(chunk)).on("end", async () => {
  const result = {};
  try {
    const { container, hello } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const sdk = await import("@microsoft/mxc-sdk/v1");
    const child = await sdk.spawn({ ...container, timeoutMs: 18_000 });
    try {
      const stdout = buffer(child.standardOutput);
      const stderr = buffer(child.standardError);
      child.standardInput.end(hello);
      const [output, errors, receipt] = await Promise.all([stdout, stderr, child.wait()]);
      result.stdout = output.toString("utf8");
      result.stderr = errors.toString("hex");
      result.exitCode = receipt.exitCode;
    } finally {
      child.dispose();
    }
  } catch (error) {
    result.threw = String(error);
  }
  process.stdout.write(JSON.stringify(result));
});
`;

function runMxcRequest(
  env: NodeJS.ProcessEnv,
  container: ReturnType<typeof buildMxcConfinedChildRequest>,
  hello: string,
) {
  const runner = spawnSync(process.execPath, ["-e", SDK_RUNNER], {
    input: JSON.stringify({ container, hello }),
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 24_000,
  });
  if (runner.error) throw runner.error;
  expect(runner.status, runner.stderr || runner.stdout).toBe(0);
  const result = JSON.parse(runner.stdout) as { stdout?: string; stderr?: string; exitCode?: number; threw?: string };
  expect(result.threw).toBeUndefined();

  const stderr = Buffer.from(result.stderr ?? "", "hex");
  const startupRecord = Buffer.concat([Buffer.from("AVEMXC01", "ascii"), Buffer.alloc(4)]);
  expect(stderr.subarray(0, startupRecord.length)).toEqual(startupRecord);
  return { ...result, diagnostics: stderr.subarray(startupRecord.length).toString("utf8") };
}

it.runIf(process.platform === "win32" && process.arch === "x64")(
  "answers hello through the MXC holder without the machine fixture",
  { timeout: 180_000 },
  async (context) => {
    const source = process.env.AVE_TEST_MXC_MANAGED_PYTHON_ENV;
    if (source === undefined) {
      context.skip("Set AVE_TEST_MXC_MANAGED_PYTHON_ENV to a provisioned managed runtime environment");
      return;
    }
    const { target, pin, marker: sourceMarker } = managedPythonFixture(source);

    const root = realpathSync.native(mkdtempSync(join(testRunHome(), "mxc-python-hello-")));
    const resources = join(process.cwd(), "resources");
    const hostHome = join(root, "host");
    const localAppData = join(root, "local");
    const stage = join(root, "stage");
    const home = join(stage, "home");
    const temp = join(stage, "temp");
    const payload = join(root, "payload");
    const script = join(payload, "worker.py");
    const bootstrap = join(root, "windows-job", process.arch, "ave-job.exe");
    try {
      for (const directory of [hostHome, localAppData, home, temp, payload, dirname(bootstrap)]) {
        mkdirSync(directory, { recursive: true });
      }
      vi.stubEnv("AVE_HOME", hostHome);
      vi.stubEnv("LOCALAPPDATA", localAppData);
      configureHostResources({ resourcePath: resources, isPackaged: false });
      establishMxcRuntimeRoot();
      await requireMxcCapability(context.skip);

      const { lockDigest = "" } = JSON.parse(readFileSync(sourceMarker, "utf8")) as { lockDigest?: string };
      expect(lockDigest).toMatch(/^[a-f0-9]{64}$/u);
      const runtime = join(hostHome, "runtime", "python-envs", `${target.dir}-py312-${lockDigest.slice(0, 24)}`);
      mkdirSync(runtime, { recursive: true });
      protectAveHomeFixture(hostHome);
      protectAveHomeFixture(join(hostHome, "runtime"));
      // The synchronous recursive copy crashes the Electron test worker on this runtime tree.
      for (const directory of ["python", "venv"]) {
        await cp(join(source, directory), join(runtime, directory), { recursive: true, errorOnExist: true });
      }

      const image = realpathSync.native(join(runtime, "python", pin.key, "python.exe"));
      prepareManagedPythonBootstrap(image);
      const launcher = join(runtime, "venv", "Scripts", "python.exe");
      const sitePackages = join(runtime, "venv", "Lib", "site-packages");
      const marker = join(runtime, "venv", ".ready");
      const selection = { lockDigest, target: target.dir, build: pin.key, archiveSha256: pin.sha256, uvSha256: pin.uvBinarySha256 };
      const binding = {
        image,
        launcher,
        sitePackages,
        assertCurrent() {
          assertOrdinaryManagedPythonPath(image, false);
          assertManagedPythonBootstrap(image);
          assertOrdinaryManagedPythonPath(launcher, false);
          assertOrdinaryManagedPythonPath(sitePackages, true);
          expect(managedPythonMarkerMatches(marker, selection)).toBe(true);
        },
      };
      copyFileSync(join(resources, "windows-job", process.arch, "ave-job.exe"), bootstrap);
      writeFileSync(script, `${WORKER}print(f"TokenIsAppContainer={token}", file=sys.stderr, flush=True)\n`);
      const effective = selectManagedPythonWorker({
        workerId: "asyncio-hello",
        control: "stdio-control-v1",
        command: launcher,
        args: [script],
        allowReadPaths: [payload],
      }, binding);

      const ownedReads = [payload, ...hostRuntimeReads(image)];
      const admitted = admitMxcExtensionFilesystem({
        allowRead: [...ownedReads, dirname(image), bootstrap],
        allowWrite: [stage],
        denyWrite: [...getDefaultSensitiveWriteDenyEntries(), join(stage, ".ave")],
      }, { readRoots: ownedReads, writeRoots: [stage], hostStorageRoots: [] }, stage);
      const systemRoot = windowsSystemRoot();
      const baseEnv = { SYSTEMROOT: systemRoot, PATH: join(systemRoot, "System32") };
      const args = effective.args;
      if (!args) throw new Error("Expected managed Python worker arguments");
      const container = buildMxcConfinedChildRequest({
        command: effective.command,
        args,
        bootstrap,
        imageIdentity: mxcFixtureImageIdentity(image),
        cwd: home,
        home,
        temp,
        grants: rankMxcFilesystem(admitted.model),
        baseEnv,
        proxyUrl: "http://127.0.0.1:9",
      });
      const environment = mxcSupervisorEnvironment({
        ...baseEnv, TEMP: root, TMP: root, TMPDIR: root,
      }, join(root, "sdk"));
      const hello = {
        jsonrpc: "2.0",
        id: 0,
        method: "$/ai.agent-connector.ave/hello",
        params: {
          protocol: WORKER_CONTROL_PROTOCOL,
          versions: [WORKER_CONTROL_VERSION],
          frameBytesMax: WORKER_CONTROL_FRAME_BYTES_MAX,
        },
      };

      const result = runMxcRequest(environment, container, `${JSON.stringify(hello)}\n`);
      expect(result.diagnostics).not.toContain("Unexpected INET socket in worker");
      expect(result.exitCode, result.diagnostics).toBe(0);
      expect(result.diagnostics).toMatch(/^TokenIsAppContainer=1\r?$/mu);
      expect(JSON.parse(result.stdout ?? "")).toEqual({
        jsonrpc: "2.0",
        id: hello.id,
        result: { protocol: WORKER_CONTROL_PROTOCOL, version: WORKER_CONTROL_VERSION },
      });
    } finally {
      vi.unstubAllEnvs();
      await cleanupTmpDir(root);
    }
  },
);
