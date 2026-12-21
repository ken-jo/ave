import AdmZip from "adm-zip";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { openMxcMachineFixture } from "../../__tests__/support/mxc-machine-fixture.js";
import { mxcFixtureBootstrapSha256 } from "../../__tests__/support/mxc-supervisor-install.js";
import { assertSealedWorkerHomeAncestors } from "../../__tests__/support/sealed-worker-home.js";
import { createSealedWorkerParentIntent } from "../../__tests__/support/sealed-worker-parent.js";
import { planWindowsSandbox } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { currentDependencyPlatform, selectDependencyArtifact } from "../../plugins/dependencies/declaration.js";
import { pluginDependencyStore } from "../../plugins/dependencies/host.js";
import { spawnMxcPluginChild } from "../../plugins/isolation/mxc-plugin-child.js";
import { prepareMxcPluginChildLaunch } from "../../plugins/isolation/mxc-plugin-child-launch.js";
import { _resetAveHomePrivacyForTest, aveHome } from "../../shared/ave-home.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { startEgressRelayService, stopEgressRelayService } from "../egress-relay/relay.js";
import { assertMxcHolderRuntime } from "../mxc-extension-process.js";
import { liveMxcPluginChildHolder } from "../mxc-holder-lifetime.js";
import { establishMxcRuntimeRoot } from "../mxc-runtime-root.js";
import { assertHostWxcExecPin, getHostWxcExecIdentity } from "../mxc-windows.js";
import { __resetWindowsSandboxSubstrateForTest, setWindowsSandboxSubstrate } from "../sandbox-capability.js";
import { WindowsDependencyWorker } from "../sealed-dependency-worker.js";
import { publishWindowsExtensionBootLauncher } from "../windows-extension-start-integrity.js";
import { runWithWindowsMxcWorkerParent, spawnWorker, waitForPluginWorkersStopped, type OutputOnlyWorker } from "../worker-spawn.js";

const PLUGIN_ID = "sealed-worker";
const PROBE = [
  'const path = require("node:path");',
  'const dll = path.join(path.dirname(process.execPath), "probe.dll");',
  'const addon = { exports: {} };',
  'process.dlopen(addon, dll);',
  'if (typeof addon.exports.config !== "function") throw Error("Library initialization failed");',
  'console.log("loaded");',
  'process.stdin.resume();',
].join(" "); // The container requires a single-line argument for -e.

async function sealProbe(executable: string): Promise<WindowsDependencyWorker> {
  const native = createRequire(import.meta.url);
  native("koffi");
  const library = Object.keys(native.cache).find(file => file.endsWith("\\koffi.node"));
  const platform = currentDependencyPlatform();
  if (!library || !platform) throw new Error("Missing native library fixture");
  const archive = new AdmZip();
  archive.addFile("bin/node.exe", readFileSync(executable));
  archive.addFile("bin/probe.dll", readFileSync(library));
  // Never mapped. Its rename probe distinguishes a supervisor hold from a loader lock.
  archive.addFile("bin/late.dll", readFileSync(library));
  const bytes = archive.toBuffer();
  const artifact = { url: "https://example.org/probe.zip", sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length, archive: "zip" as const, executables: { probe: "bin/node.exe" } };
  const declaration = { id: "probe", license: "MIT", sourceUrl: artifact.url, artifacts: { [platform]: artifact } };
  const selection = selectDependencyArtifact(declaration, platform);
  if (selection.kind !== "artifact") throw new Error("Missing native artifact fixture");
  const store = pluginDependencyStore();
  const record = await store.seal(PLUGIN_ID, selection.selected, async () => bytes);
  await store.commit(PLUGIN_ID, [record]);
  return WindowsDependencyWorker.resolve(PLUGIN_ID, declaration, "probe");
}

class MxcUnavailableError extends Error {}

describe.runIf(process.platform === "win32")("sealed dependency worker", () => {
  let started: number;
  const mark = (stage: string) => console.info("Sealed worker %s at %d ms", stage, Math.round(performance.now() - started));
  const source = { resourcePath: join(process.cwd(), "resources"), isPackaged: false };
  const executable = process.execPath;
  let mxc: Awaited<ReturnType<typeof requireMxcCapability>> | MxcUnavailableError;
  let fixture: Awaited<ReturnType<typeof openMxcMachineFixture>>;
  let root: string;
  let dependency: WindowsDependencyWorker;
  let child: Awaited<ReturnType<typeof spawnMxcPluginChild>> | undefined;
  let worker: OutputOnlyWorker | undefined;
  let relay = false;
  // A timed-out beforeAll keeps running; anything it acquires after teardown is released here.
  let tornDown = false;

  beforeAll(async () => {
    started = performance.now();
    configureHostResources(source);
    // Only the test context can report a missing container API as a skip.
    try {
      mxc = await requireMxcCapability(reason => { throw new MxcUnavailableError(String(reason)); });
    } catch (error) {
      if (!(error instanceof MxcUnavailableError)) throw error;
      mxc = error;
      return;
    }
    assertSealedWorkerHomeAncestors(aveHome());
    const opened = await openMxcMachineFixture(
      "Ave-Sealed-",
      process.env.AVE_TEST_NODE_EXEC_PATH ?? executable,
      { retirementOwner: "caller" },
    );
    if (tornDown) return opened.dispose();
    fixture = opened;
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "sealed-worker-")));
    protectAveHomeFixture(aveHome());
    await initializeAveHomeFixture(aveHome());
    mark("fixture ready");
    dependency = await sealProbe(fixture.executable);
    mark("dependency sealed");
  }, 60_000);

  afterAll(async () => {
    tornDown = true;
    mark("teardown started");
    try {
      worker?.stop();
      await waitForPluginWorkersStopped(PLUGIN_ID);
      child?.link.terminate("sealed worker teardown");
      await child?.waitForExit();
    } finally {
      try {
        publishWindowsExtensionBootLauncher(undefined);
        process.execPath = executable;
        configureHostResources(source);
        __resetWindowsSandboxSubstrateForTest();
        vi.unstubAllGlobals();
        if (relay) await stopEgressRelayService();
      } finally {
        try {
          _resetAveHomePrivacyForTest();
          if (root) rmSync(root, { recursive: true, force: true });
        } finally {
          await fixture?.dispose();
          mark("teardown finished");
        }
      }
    }
  });

  it("loads a sealed sibling library inside a container and holds libraries until exit", async context => {
    if (mxc instanceof MxcUnavailableError) return context.skip(mxc.message);
    establishMxcRuntimeRoot();
    process.execPath = fixture.executable;
    configureHostResources({ resourcePath: fixture.resources, isPackaged: true });
    vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", mxcFixtureBootstrapSha256(fixture.resources));
    const identity = getHostWxcExecIdentity();
    assertHostWxcExecPin(identity);
    publishWindowsExtensionBootLauncher(identity);
    await assertMxcHolderRuntime();
    const { substrate } = planWindowsSandbox({
      shellRequested: false, workerRequested: true, mxc, extensionMxc: { state: "available" }, windowsBuild: null,
    });
    expect(substrate.extensionPlan).toMatchObject({ selectedBackend: "mxc", readiness: "ready" });
    setWindowsSandboxSubstrate(substrate);
    startEgressRelayService({ ask: async () => false });
    relay = true;
    const cwd = join(root, "generation");
    mkdirSync(cwd);
    const system = windowsSystemRoot();
    const intent = createSealedWorkerParentIntent(PLUGIN_ID, fixture.executable, cwd, {
      SYSTEMROOT: system, PATH: join(system, "System32"),
    });
    const launch = await prepareMxcPluginChildLaunch({ ...intent, pluginDataDir: join(root, "data") });
    mark("parent prepared");
    child = await spawnMxcPluginChild(launch, intent);
    mark("parent ready");
    const parent = liveMxcPluginChildHolder(PLUGIN_ID);
    if (parent?.confinement !== "windows-mxc") throw new Error("Missing confined parent");
    worker = await runWithWindowsMxcWorkerParent(parent, () => spawnWorker({
      pluginId: PLUGIN_ID, workerId: "probe", control: "output-only-v1", command: dependency.pin.image, args: ["-e", PROBE],
    }), undefined, undefined, dependency);
    mark("worker ready");
    const running = worker;
    await new Promise<void>((resolve, reject) => {
      let output = "";
      running.onStdout(chunk => {
        output += chunk;
        if (output.trim() === "loaded") resolve();
      });
      running.onExit(() => reject(new Error("Worker exited before loading the sibling library")));
    });
    const late = join(dependency.pin.root, "bin", "late.dll");
    const moved = `${late}.moved`;
    const libraries = [join(dependency.pin.root, "bin", "probe.dll"), late];
    const ffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
    const kernel = ffi.load("kernel32.dll");
    const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
    const lastError = kernel.func("uint32_t __stdcall GetLastError()");
    const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
    const checkAccess = (expected: number) => {
      for (const dll of libraries) {
        for (const access of [0x0004, 0x10000]) { // FILE_APPEND_DATA, DELETE
          const handle = open(dll, access, 7, null, 3, 0, null); // Share all, open existing without changing bytes.
          const error = handle === -1 || handle === -1n ? lastError() : 0;
          if (handle !== -1 && handle !== -1n) close(handle);
          expect(error, `${dll} access ${access}`).toBe(expected);
        }
      }
    };
    try {
      // The seal's read-only bit alone would block append access with ERROR_ACCESS_DENIED.
      for (const dll of libraries) chmodSync(dll, 0o644);
      checkAccess(32); // ERROR_SHARING_VIOLATION
      expect(() => renameSync(late, moved)).toThrow();
      worker.stop();
      await waitForPluginWorkersStopped(PLUGIN_ID);
      worker = undefined;
      checkAccess(0);
      renameSync(late, moved);
      renameSync(moved, late);
    } finally {
      for (const dll of libraries) chmodSync(dll, 0o444);
    }
  });
});
