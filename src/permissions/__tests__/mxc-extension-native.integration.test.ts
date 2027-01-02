// Native enforcement of the extension container request the host builds: the production request builder and supervisor
// environment, run through the installed SDK. An unconfined run of the same script is the working control.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 as winPath } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPackage } from "@electron/asar";
import { buildBrowserCodeSandboxChild } from "../../__tests__/support/browser-code-sandbox-bundle.js";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { openMxcMachineFixture } from "../../__tests__/support/mxc-machine-fixture.js";
import { traceMxcNativeSupervisor } from "../../__tests__/support/mxc-native-supervisor-trace.js";
import { mxcFixtureImageIdentity } from "../../__tests__/support/mxc-supervisor.js";
import { mxcFixtureBootstrapSha256 } from "../../__tests__/support/mxc-supervisor-install.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { planWindowsSandbox } from "../../boot/steps/windows-sandbox-plan.js";
import { buildWindowsCodeSandboxHolderRequest } from "../../main/browser/browser-code-sandbox-process.js";
import { CODE_SANDBOX_CHILD_FILE, encodeCodeSandboxFrame } from "../../main/browser/browser-code-sandbox-protocol.js";
import { configureHostResources } from "../../main/host-resources.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "../../mcp/__tests__/test-helpers.js";
import { McpClient } from "../../mcp/mcp-client.js";
import { spawnMxcPluginChild } from "../../plugins/isolation/mxc-plugin-child.js";
import { prepareMxcPluginChildLaunch } from "../../plugins/isolation/mxc-plugin-child-launch.js";
import { spawnMxcBundledHolder } from "../../sandbox/wrap-bundled-command.js";
import { resolveHostProgram } from "../../shared/host-program-path.js";
import { _resetAveHomePrivacyForTest, aveHome } from "../../shared/ave-home.js";
import { setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";
import { createWindowsPinScope } from "../../shared/windows-boot-path-facts.js";
import * as localFacts from "../../shared/windows-paths/local-facts.js";
import * as factsJob from "../../main/windows-paths/path-facts-job.js";
import { isWindowsPathAtOrUnder } from "../../shared/windows-paths/containment.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { ToolRegistry } from "../../tools/registry.js";
import { runOneHookScript } from "../../hooks/script-hook-runner.js";
import { openMxcEgressLease } from "../egress-host-listener.js";
import { closeExtensionFiles, rankExtensionFilesystem } from "../extension-closed-files.js";
import { isolatedFileDenies, savedFileDenies } from "../rules/scoped-rule-matcher.js";
import * as osSandbox from "../os-sandbox.js";
import { admitMxcExtensionFilesystem } from "../os-sandbox.js";
import { startEgressRelayService, stopEgressRelayService } from "../egress-relay/relay.js";
import { buildMxcConfinedChildRequest, buildMxcDiagnosticChildRequest } from "../mxc-confined-child-request.js";
import { assertMxcHolderRuntime, mxcSupervisorEnvironment, spawnMxcExtensionProcess, supervisorReleasePaths, type OwnedMxcExtensionProcess } from "../mxc-extension-process.js";
import { mxcRequestDigest } from "../mxc-extension-protocol.js";
import { pinWindowsFilesystemConfig, windowsPinnedPaths } from "../windows-stamp-targets.js";
import { planWindowsExtensionHolder } from "../mxc-extension-readiness.js";
import { assertMxcStartAuthorization, createMxcStartAuthorization } from "../mxc-start-authorization.js";
import { establishMxcRuntimeRoot } from "../mxc-runtime-root.js";
import { assertHostWxcExecPin, getHostWxcExecIdentity, rankMxcFilesystem, rankMxcRowsBySpelling } from "../mxc-windows.js";
import { parseMxcHolderCommand } from "../mxc-holder-command.js";
import * as sandboxCapability from "../sandbox-capability.js";
import { publishWindowsExtensionBootLauncher } from "../windows-extension-start-integrity.js";
import { liveMxcPluginChildHolder } from "../mxc-holder-lifetime.js";
import { assertOrdinaryManagedPythonPath, selectManagedPythonWorker } from "../managed-python-worker.js";
import {
  approvePluginDirectoryReadGrant, beginPluginDirectoryReadRevocation, readPluginDirectoryReadGrants,
  recordPluginDirectoryReadSupervisor, recordPluginDirectoryReadSupervisorRelease,
} from "../plugin-directory-read-grant-store.js";
import { capturePluginDirectoryReadGrants } from "../plugin-directory-read-grants.js";
import { runWithWindowsMxcWorkerParent, spawnWorker, waitForPluginWorkersStopped, type OutputOnlyWorker } from "../worker-spawn.js";
import { holdPluginDirectoryReadRoot, type HeldPluginDirectoryReadRoot } from "../windows-plugin-directory-read-hold.js";

vi.unmock("../../shared/windows-boot-path-facts.js");

function publishVerifiedLauncher(): void {
  const identity = getHostWxcExecIdentity();
  assertHostWxcExecPin(identity);
  publishWindowsExtensionBootLauncher(identity);
}

afterEach(() => {
  publishWindowsExtensionBootLauncher(undefined);
  _resetAveHomePrivacyForTest();
});

async function prepareNativeHolderHome(): Promise<void> {
  const home = aveHome();
  protectAveHomeFixture(home);
  await initializeAveHomeFixture(home);
}

vi.mock("../egress-host-listener.js", async (original) => ({
  ...await original<typeof import("../egress-host-listener.js")>(),
  openMxcEgressLease: vi.fn(async () => ({ url: "http://127.0.0.1:9", port: 9, close: async () => {} })),
}));

vi.mock("../mxc-extension-process.js", async (original) => ({
  ...await original<typeof import("../mxc-extension-process.js")>(),
  spawnMxcExtensionProcess: vi.fn(),
}));

vi.mock("../plugin-directory-read-grant-store.js", async original => ({
  ...await original<typeof import("../plugin-directory-read-grant-store.js")>(),
  recordPluginDirectoryReadSupervisor: vi.fn(async () => {}),
  recordPluginDirectoryReadSupervisorRelease: vi.fn(async () => {}),
}));

const fixtureBootstrap = vi.hoisted(() => ({ path: "", verifiedInstall: false }));
vi.mock("../mxc-holder-bootstrap.js", async original => {
  const actual = await original<typeof import("../mxc-holder-bootstrap.js")>();
  return {
    ...actual,
    resolveMxcHolderBootstrap: () => fixtureBootstrap.verifiedInstall ? actual.resolveMxcHolderBootstrap() : ({
      path: fixtureBootstrap.path || join(process.cwd(), "resources", "windows-job", process.arch, "ave-job.exe"),
      sha256: "a".repeat(64),
    }),
    assertMxcBootstrapDigest: (file: string, digest: string) => {
      if (fixtureBootstrap.verifiedInstall) actual.assertMxcBootstrapDigest(file, digest);
    },
  };
});

const RUNNER = `
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk)).on("end", async () => {
  const out = {};
  try {
    const sdk = await import("@microsoft/mxc-sdk/v1");
    const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (request.binary || request.readyBytes) {
      const { buffer } = await import("node:stream/consumers");
      const child = await sdk.spawn(request.readyBytes ? request.container : { ...request.container, timeoutMs: 60000 });
      try {
        const stdout = buffer(child.standardOutput);
        const stderr = buffer(child.standardError);
        if (request.readyBytes) {
          let bytes = 0;
          const closeInput = chunk => {
            bytes += chunk.length;
            if (bytes >= request.readyBytes) {
              child.standardOutput.off("data", closeInput);
              child.standardInput.end();
            }
          };
          child.standardOutput.on("data", closeInput);
        } else {
          child.standardInput.end(Buffer.from(request.binary, "hex"));
        }
        const stopped = (async () => {
          if (!request.grandchildJournal) return;
          const { readFile } = await import("node:fs/promises");
          const { setTimeout: pause } = await import("node:timers/promises");
          const deadline = Date.now() + 30000;
          let pid;
          while (Date.now() < deadline) {
            try {
              pid = Number(await readFile(request.grandchildJournal, "utf8"));
              if (Number.isSafeInteger(pid) && pid > 0) break;
            } catch (error) { if (error.code !== "ENOENT") throw error; }
            await pause(50);
          }
          if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("No live grandchild journal");
          const kernel = require("koffi").load("kernel32.dll");
          const open = kernel.func("uintptr_t __stdcall OpenProcess(uint32_t, int32_t, uint32_t)");
          const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(uintptr_t, uint32_t)");
          const close = kernel.func("int32_t __stdcall CloseHandle(uintptr_t)");
          const handle = open(0x00100000, 0, pid);
          try {
            if (!handle || wait(handle, 0) !== 258) throw new Error("Cannot retain a live grandchild");
            child.kill();
            const stopDeadline = Date.now() + 30000;
            let state = wait(handle, 0);
            while (state === 258 && Date.now() < stopDeadline) {
              await pause(50);
              state = wait(handle, 0);
            }
            out.grandchildSignaled = state === 0;
          } finally {
            if (handle) close(handle);
            kernel.unload();
          }
        })();
        const [output, errors, result] = await Promise.all([stdout, stderr, child.wait(), stopped]);
        Object.assign(out, { stdout: output.toString("hex"), stderr: errors.toString("hex"), exitCode: result.exitCode });
      } finally {
        child.dispose();
      }
      process.stdout.write(JSON.stringify(out));
      return;
    }
    const result = await sdk.run({ ...request, timeoutMs: 60000 });
    out.exitCode = result.exitCode;
    out.stdout = result.stdout;
  } catch (error) {
    out.threw = String(error && error.message).slice(0, 400);
  }
  process.stdout.write(JSON.stringify(out));
});`;

function runMxcRequest(env: Record<string, string>, request: unknown): {
  exitCode?: number; stdout?: string; stderr?: string; grandchildSignaled?: boolean; threw?: string;
} {
  const child = spawnSync(process.execPath, ["-e", RUNNER], { input: JSON.stringify(request), env, encoding: "utf8", windowsHide: true, timeout: 120_000 });
  try {
    return JSON.parse(child.stdout) as ReturnType<typeof runMxcRequest>;
  } catch {
    throw new Error(`Container runner produced no result: status ${String(child.status)} ${child.stderr.slice(0, 400)}`);
  }
}

const MCP_DATA_SERVER = [
  'const fs = require("node:fs"), p = require("node:path");',
  'const [own, sibling] = process.argv.slice(2);',
  'let initialized = false, notified = false;',
  'const denied = (fn) => { try { fn(); return false; } catch (error) { return ["EPERM", "EACCES"].includes(error.code); } };',
  'require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {',
  '  const { id, method, params } = JSON.parse(line);',
  '  let result;',
  '  if (method === "notifications/initialized" && initialized) notified = true;',
  '  if (id === undefined) return;',
  '  if (method === "initialize" && params?.protocolVersion && params?.clientInfo?.name) {',
  '    initialized = true;',
  '    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "data-fixture", version: "1" } };',
  '  } else if (notified && method === "tools/list") {',
  '    result = { tools: [{ name: "probe", description: "Use fixture data", inputSchema: { type: "object", properties: { volumeRoots: { type: "array", items: { type: "string" } } }, required: ["volumeRoots"] } }] };',
  '  } else if (notified && method === "tools/call" && params?.name === "probe") {',
  '    const data = { own: fs.readFileSync(p.join(own, "known.txt"), "utf8") };',
  '    data.parentListDenied = denied(() => fs.readdirSync(p.dirname(own)));',
  '    data.siblingListDenied = denied(() => fs.readdirSync(sibling));',
  '    data.volumeListDenied = params.arguments.volumeRoots.map((root) => denied(() => fs.readdirSync(root)));',
  '    data.sibling = denied(() => fs.readFileSync(p.join(sibling, "known.txt")));',
  '    fs.writeFileSync(p.join(own, "new.txt"), "x");',
  '    fs.writeFileSync(p.join(own, "known.txt"), "changed");',
  '    data.siblingWrite = denied(() => fs.writeFileSync(p.join(sibling, "new.txt"), "x"));',
  '    data.parentWrite = denied(() => fs.writeFileSync(p.join(p.dirname(own), "new.txt"), "x"));',
  '    data.programWrite = denied(() => fs.writeFileSync(p.join(__dirname, "new.txt"), "x"));',
  '    data.linkRead = denied(() => fs.readFileSync(p.join(own, "link", "known.txt")));',
  '    data.linkWrite = denied(() => fs.writeFileSync(p.join(own, "link", "new.txt"), "x"));',
  '    fs.symlinkSync(sibling, p.join(own, "late"), "junction");',
  '    data.lateLinkRead = denied(() => fs.readFileSync(p.join(own, "late", "known.txt")));',
  '    data.lateLinkWrite = denied(() => fs.writeFileSync(p.join(own, "late", "new.txt"), "x"));',
  '    result = { content: [{ type: "text", text: JSON.stringify(data) }] };',
  '  }',
  '  const reply = result ? { result } : { error: { code: -32601, message: "Method not found" } };',
  '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...reply }) + "\\n");',
  '});',
].join("\n");

describe.runIf(process.platform === "win32")("native extension container filesystem boundary", () => {
  it("pins an approved leaf for Node and its managed Python worker and withdraws a pending start",
    { timeout: 240_000 }, async (context) => {
      const sourceResources = { resourcePath: join(process.cwd(), "resources"), isPackaged: false };
      configureHostResources(sourceResources);
      const mxc = await requireMxcCapability(context.skip);
      const python = process.env.AVE_TEST_MANAGED_PYTHON_IMAGE;
      if (!python) {
        context.skip("A provisioned managed Python image under this fixture Ave home is required");
        return;
      }
      assertOrdinaryManagedPythonPath(python, false);
      const executable = process.execPath;
      const fixture = await openMxcMachineFixture("Ave-Directory-Read-", process.env.AVE_TEST_NODE_EXEC_PATH ?? executable);
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "plugin-directory-read-")));
      const cwd = join(root, "generation");
      const sourceParent = join(root, "sources");
      const approved = join(sourceParent, "approved");
      const sibling = join(sourceParent, "sibling");
      const start = vi.mocked(spawnMxcExtensionProcess);
      const lease = vi.mocked(openMxcEgressLease);
      const pluginId = "fixture-indexer";
      const workerId = "index-worker";
      const settingsPath = join(root, "settings.json");
      const store = await vi.importActual<typeof import("../plugin-directory-read-grant-store.js")>("../plugin-directory-read-grant-store.js");
      const registrations = vi.mocked(recordPluginDirectoryReadSupervisor);
      registrations.mockReset().mockImplementation((ids, supervisor) =>
        store.recordPluginDirectoryReadSupervisor(ids, supervisor, settingsPath));
      const releases = vi.mocked(recordPluginDirectoryReadSupervisorRelease);
      releases.mockReset().mockImplementation(supervisor => store.recordPluginDirectoryReadSupervisorRelease(supervisor, settingsPath));
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
      let child: Awaited<ReturnType<typeof spawnMxcPluginChild>> | undefined;
      let worker: OutputOnlyWorker | undefined;
      let relayStarted = false;
      try {
        for (const directory of [cwd, approved, sibling]) mkdirSync(directory, { recursive: true });
        writeFileSync(join(approved, "source.txt"), "approved");
        writeFileSync(join(sibling, "source.txt"), "sibling");
        const hold = holdPluginDirectoryReadRoot(approved);
        const { directory } = hold;
        hold.release();
        const principal = { pluginId, workerId, installSourceIdentity: "fixture-install", approvedScopeHash: "a".repeat(64) };
        const grant = await approvePluginDirectoryReadGrant(principal, directory,
          { isCurrent: () => true, refresh: async () => true }, settingsPath);
        const snapshot = capturePluginDirectoryReadGrants(principal, settingsPath);
        const requireNative = createRequire(import.meta.url);
        const ffi = requireNative("koffi") as typeof import("koffi");
        const kernel = ffi.load("kernel32.dll");
        const move = kernel.func("int __stdcall MoveFileExW(str16, str16, uint32_t)");
        const lastError = kernel.func("uint32_t __stdcall GetLastError()");
        const expectPinned = () => {
          for (const path of [approved, sourceParent]) {
            const moved = move(path, `${path}-moved`, 0);
            const error = moved ? 0 : lastError();
            if (moved) renameSync(`${path}-moved`, path);
            expect(error).toBe(32); // ERROR_SHARING_VIOLATION
          }
        };
        const entry = join(cwd, "probe.cjs");
        writeFileSync(entry, [
          'const fs = require("node:fs");',
          'const p = require("node:path");',
          'const [root, sibling] = process.argv.slice(2);',
          'const denied = (action) => { try { action(); return false; } catch (error) { return ["EPERM", "EACCES"].includes(error.code); } };',
          'console.log(JSON.stringify({ files: fs.readdirSync(root), data: fs.readFileSync(p.join(root, "source.txt"), "utf8"),',
          '  parent: denied(() => fs.readdirSync(p.dirname(root))), sibling: denied(() => fs.readFileSync(sibling)),',
          '  write: denied(() => fs.writeFileSync(p.join(root, "new.txt"), "unexpected")) }));',
          'setInterval(() => {}, 1000);',
        ].join("\n"));
        const siblingFile = join(sibling, "source.txt");
        const pythonProbe = [
          "import json, os, pathlib, sys",
          "root, sibling = map(pathlib.Path, sys.argv[1:])",
          "def denied(operation):",
          "    try: operation(); return False",
          "    except PermissionError: return True",
          'print(json.dumps(dict(files=os.listdir(root), data=(root / "source.txt").read_text(),',
          '    parent=denied(lambda: os.listdir(root.parent)), sibling=denied(sibling.read_text),',
          '    write=denied(lambda: (root / "new.txt").write_text("unexpected")))), flush=True)',
        ].join("\n");
        const workerScript = join(cwd, "probe.py");
        writeFileSync(workerScript, pythonProbe);
        const expected = { files: ["source.txt"], data: "approved", parent: true, sibling: true, write: true };
        establishMxcRuntimeRoot();
        process.execPath = fixture.executable;
        configureHostResources({ resourcePath: fixture.resources, isPackaged: true });
        fixtureBootstrap.verifiedInstall = true;
        vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", mxcFixtureBootstrapSha256(fixture.resources));
        publishVerifiedLauncher();
        await assertMxcHolderRuntime();
        const { substrate } = planWindowsSandbox({
          shellRequested: false, workerRequested: true, mxc, extensionMxc: { state: "available" }, windowsBuild: null,
        });
        sandboxCapability.setWindowsSandboxSubstrate(substrate);
        startEgressRelayService({ ask: async () => false });
        relayStarted = true;
        const native = await vi.importActual<typeof import("../mxc-extension-process.js")>("../mxc-extension-process.js");
        const egress = await vi.importActual<typeof import("../egress-host-listener.js")>("../egress-host-listener.js");
        start.mockReset().mockImplementation(native.spawnMxcExtensionProcess);
        lease.mockReset().mockImplementation(egress.openMxcEgressLease);
        const systemRoot = windowsSystemRoot();
        const baseEnv = { SYSTEMROOT: systemRoot, PATH: join(systemRoot, "System32") };
        const intent = {
          pluginId, command: fixture.executable, args: [entry, grant.canonicalPath, siblingFile], cwd, baseEnv, floorPierces: [],
          envelope: { read: [cwd, grant.canonicalPath], write: [], directoryReadGrants: snapshot },
        };
        const startNode = async () => spawnMxcPluginChild(
          await prepareMxcPluginChildLaunch({ ...intent, pluginDataDir: join(root, "plugin-data") }), intent,
        );
        let hostHolds: readonly HeldPluginDirectoryReadRoot[] = [];
        start.mockImplementationOnce((request, options) => {
          hostHolds = options.approvedReadHolds ?? [];
          return native.spawnMxcExtensionProcess(request, {
            ...options,
            beforeSpawn: () => {
              options.beforeSpawn();
              expect(registrations).toHaveBeenCalledWith([grant.grantId], {
                pid: expect.any(Number), creationTime: expect.stringMatching(/^[1-9][0-9]*$/u),
              });
              expectPinned();
            },
          });
        });
        child = await startNode();
        expect(hostHolds).toHaveLength(1);
        for (const hold of hostHolds) hold.release();
        // The supervisor's copies must pin both names even after the host closes its copies.
        expectPinned();
        const output = createInterface({ input: child.link.input });
        const nodeLine = await new Promise<string>((resolve, reject) => {
          output.once("line", resolve);
          output.once("close", () => reject(new Error("Node ended without returning the directory probe")));
        });
        output.close();
        expect(JSON.parse(nodeLine)).toEqual(expected);
        const parent = liveMxcPluginChildHolder(pluginId);
        if (!parent) throw new Error("Expected the confined parent");
        const workerSpec = {
          pluginId, workerId, command: python,
          args: [workerScript, grant.canonicalPath, siblingFile],
          allowReadPaths: [cwd, grant.canonicalPath], control: "output-only-v1" as const,
        };
        await expect(runWithWindowsMxcWorkerParent(parent, () => spawnWorker(workerSpec), undefined, snapshot))
          .rejects.toThrow("plugin-read-root-worker-ineligible");
        expect(start).toHaveBeenCalledOnce();
        const managedPython = { image: python, launcher: python, sitePackages: dirname(python),
          assertCurrent: () => assertOrdinaryManagedPythonPath(python, false) };
        const effective = selectManagedPythonWorker(workerSpec, managedPython);
        worker = await runWithWindowsMxcWorkerParent(parent,
          () => spawnWorker({ ...effective, pluginId, control: workerSpec.control }), managedPython, snapshot);
        let pythonOutput = "";
        worker.onStdout(chunk => { pythonOutput += chunk; });
        const runningWorker = worker;
        expect(await new Promise(resolve => runningWorker.onExit(resolve))).toMatchObject({ code: 0 });
        expect(JSON.parse(pythonOutput)).toEqual(expected);
        expect(start).toHaveBeenCalledTimes(2);
        for (const [request] of start.mock.calls) {
          expect(request.containment).toStrictEqual({ type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } });
          expect(request.filesystem?.readonlyPaths).toContain(grant.canonicalPath);
          expect(request.filesystem?.readonlyPaths).not.toContain(sourceParent);
          expect(request.filesystem?.readonlyPaths).not.toContain(sibling);
          expect(request.filesystem?.readwritePaths).not.toContain(grant.canonicalPath);
        }
        await waitForPluginWorkersStopped(pluginId);
        worker = undefined;
        child.link.terminate("native read probe complete");
        await child.waitForExit();
        child = undefined;
        expect(registrations).toHaveBeenCalledTimes(2);
        expect(releases).toHaveBeenCalledTimes(2);
        for (const [, identity] of registrations.mock.calls) expect(releases).toHaveBeenCalledWith(identity);
        expect(readPluginDirectoryReadGrants(settingsPath)[0]?.supervisors).toEqual([]);

        const moved = `${approved}-moved`;
        renameSync(approved, moved);
        mkdirSync(approved);
        await expect(startNode()).rejects.toThrow("plugin-read-root-changed");
        expect(start).toHaveBeenCalledTimes(2);
        rmdirSync(approved);
        symlinkSync(moved, approved, "junction");
        await expect(startNode()).rejects.toThrow("plugin-read-root-reparse");
        expect(start).toHaveBeenCalledTimes(2);
        unlinkSync(approved);
        renameSync(moved, approved);
        start.mockImplementationOnce(async (request, options) => {
          const owned = await native.spawnMxcExtensionProcess(request, options);
          await beginPluginDirectoryReadRevocation(grant.grantId, settingsPath);
          return owned;
        });
        await expect(startNode()).rejects.toThrow("plugin-read-root-revocation-pending");
        expect(liveMxcPluginChildHolder(pluginId)).toBeUndefined();
        renameSync(approved, moved);
      } finally {
        try {
          worker?.stop();
          await waitForPluginWorkersStopped(pluginId);
          child?.link.terminate("native directory read fixture teardown");
          await child?.waitForExit();
        } finally {
          process.execPath = executable;
          configureHostResources(sourceResources);
          sandboxCapability.__resetWindowsSandboxSubstrateForTest();
          fixtureBootstrap.verifiedInstall = false;
          start.mockReset();
          registrations.mockReset();
          releases.mockReset();
          setAveHomeConfigurationOwner(undefined);
          lease.mockClear();
          if (relayStarted) await stopEgressRelayService();
          rmSync(root, { recursive: true, force: true });
          fixture.dispose();
        }
      }
    });

  it("closes only the files of saved rules for an extension process", { timeout: 240_000 }, async (context) => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    await requireMxcCapability(context.skip);
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
    const shellDirectory = join(systemRoot, "System32", "WindowsPowerShell", "v1.0"), shell = join(shellDirectory, "powershell.exe");
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-mxc-extension-closed-")));
    const granted = join(root, "granted"), deep = join(granted, "deep"), staging = join(root, "staging");
    const home = join(staging, "home"), temp = join(staging, "temp");
    try {
      for (const directory of [deep, home, temp]) mkdirSync(directory, { recursive: true });
      for (const name of ["key.txt", "fixed.txt", "open.txt"]) writeFileSync(join(deep, name), name);
      const step = (label: string, action: string): string => `try { $null = ${action}; '${label}:OK' } catch { '${label}:DENIED' }`;
      const script = ["open", "key", "fixed"].flatMap(name => {
        const file = `'${join(deep, `${name}.txt`)}'`;
        return [step(`read ${name}`, `[IO.File]::ReadAllText(${file})`), step(`write ${name}`, `[IO.File]::AppendAllText(${file}, '')`)];
      }).join("; ");
      const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
      const lines = (stdout = ""): string[] => stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const control = spawnSync(shell, args, { encoding: "utf8", windowsHide: true });
      expect(lines(control.stdout)).toEqual(["open", "key", "fixed"].flatMap(name => [`read ${name}:OK`, `write ${name}:OK`]));

      const asked = { allowRead: [shellDirectory], allowWrite: [granted, staging], floorPierces: [] };
      const rules = savedFileDenies(granted, ["Read(deep/key.txt)", "Edit(deep/fixed.txt)"].map(pattern => ({ pattern, action: "deny" as const })));
      const { model } = admitMxcExtensionFilesystem(asked, { readRoots: [], writeRoots: [granted, staging], hostStorageRoots: [] });
      const { grants } = rankExtensionFilesystem(model, await closeExtensionFiles({ rules: isolatedFileDenies(rules), own: [staging] }, asked),
        from => ({ grants: rankMxcFilesystem(from), rows: [] }));
      const request = buildMxcDiagnosticChildRequest({ command: shell, args, cwd: home, home, temp,
        grants: { readwrite: grants.readwrite, readonly: grants.readonly, denied: grants.denied },
        baseEnv: { SystemRoot: systemRoot, PATH: join(systemRoot, "System32") }, proxyUrl: "http://127.0.0.1:9" });
      const base = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const confined = runMxcRequest(mxcSupervisorEnvironment(base, join(root, "supervisor-state")), request);
      expect(confined.threw).toBeUndefined();
      expect(lines(confined.stdout)).toEqual(["read open:OK", "write open:OK", "read key:DENIED", "write key:DENIED", "read fixed:OK", "write fixed:DENIED"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.for(["reader", "writer"] as const)("keeps a file closed for a reader and a %s of one folder until both have stopped", { timeout: 240_000 }, async (other, context) => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    await requireMxcCapability(context.skip);
    const systemRoot = windowsSystemRoot();
    const shellDirectory = join(systemRoot, "System32", "WindowsPowerShell", "v1.0"), shell = join(shellDirectory, "powershell.exe");
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-mxc-extension-shared-")));
    const granted = join(root, "granted"), deep = join(granted, "deep"), key = join(deep, "key.txt"), open = join(deep, "open.txt");
    const rules = isolatedFileDenies(savedFileDenies(granted, [{ pattern: "Read(deep/key.txt)", action: "deny" }]));
    const accessList = (): string => {
      const { status, stdout } = spawnSync(join(systemRoot, "System32", "icacls.exe"), [key], { encoding: "utf8", windowsHide: true });
      expect(status).toBe(0);
      return stdout;
    };
    // Each answers once per question file in its own folder, and ends after the file `stop`.
    const start = async (name: string, use: "reader" | "writer") => {
      const staging = join(root, name), home = join(staging, "home"), temp = join(staging, "temp");
      for (const directory of [home, temp]) mkdirSync(directory, { recursive: true });
      const script = `
$ErrorActionPreference = 'Stop'
function Step($label, $action) { try { $null = & $action; $label + ':OK' } catch { $label + ':DENIED' } }
for ($turn = 1; -not [IO.File]::Exists('${join(home, "stop")}'); ) {
  if (-not [IO.File]::Exists("${home}\\ask-$turn")) { [Threading.Thread]::Sleep(50); continue }
  $answer = @(
    (Step 'read open' { [IO.File]::ReadAllText('${open}') }), (Step 'write open' { [IO.File]::AppendAllText('${open}', '') }),
    (Step 'read key' { [IO.File]::ReadAllText('${key}') }), (Step 'write key' { [IO.File]::AppendAllText('${key}', '') })) -join ','
  [IO.File]::WriteAllText("${home}\\part", $answer)
  [IO.File]::Move("${home}\\part", "${home}\\answer-$turn")
  $turn++
}`;
      const asked = { allowRead: [shellDirectory, ...(use === "reader" ? [granted] : [])], allowWrite: [...(use === "writer" ? [granted] : []), staging], floorPierces: [] };
      const { model } = admitMxcExtensionFilesystem(asked, { readRoots: asked.allowRead.slice(1), writeRoots: asked.allowWrite, hostStorageRoots: [] });
      const { grants } = rankExtensionFilesystem(model, await closeExtensionFiles({ rules, own: [staging] }, asked),
        from => ({ grants: rankMxcFilesystem(from), rows: [] }));
      const request = buildMxcDiagnosticChildRequest({ command: shell, cwd: home, home, temp,
        args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
        grants: { readwrite: grants.readwrite, readonly: grants.readonly, denied: grants.denied },
        baseEnv: { SystemRoot: systemRoot, PATH: join(systemRoot, "System32") }, proxyUrl: "http://127.0.0.1:9" });
      const base = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const runner = spawn(process.execPath, ["-e", RUNNER], { env: mxcSupervisorEnvironment(base, join(root, `${name}-state`)), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let result = "", output = "", turn = 0, ended = false;
      for (const stream of [runner.stdout, runner.stderr]) stream.setEncoding("utf8").on("data", (text: string) => { output += text; });
      runner.stdout.on("data", (text: string) => { result += text; });
      const closed = new Promise<void>(resolve => {
        runner.once("error", error => { output += String(error); ended = true; resolve(); });
        runner.once("close", () => { ended = true; resolve(); });
      });
      runner.stdin.on("error", () => { /* The end of the runner says why. */ });
      runner.stdin.end(JSON.stringify(request));
      return {
        async ask(): Promise<string[]> {
          const answer = join(home, `answer-${++turn}`);
          writeFileSync(join(home, `ask-${turn}`), "");
          await vi.waitFor(() => { if (!ended && !existsSync(answer)) throw new Error(`${name} has not answered: ${output}`); }, { timeout: 45_000, interval: 50 });
          if (!existsSync(answer)) throw new Error(`${name} ended without an answer: ${output}`);
          return readFileSync(answer, "utf8").split(",");
        },
        async stop(): Promise<string> {
          writeFileSync(join(home, "stop"), "");
          await closed;
          return result;
        },
      };
    };
    const running: Awaited<ReturnType<typeof start>>[] = [];
    try {
      mkdirSync(deep, { recursive: true });
      for (const file of [key, open]) writeFileSync(file, "made-up");
      const before = accessList();
      const first = await start("first", other);
      running.push(first);
      const second = await start("second", "reader");
      running.push(second);
      const reads = ["read open:OK", "write open:DENIED", "read key:DENIED", "write key:DENIED"];
      expect(await first.ask()).toEqual(other === "writer" ? ["read open:OK", "write open:OK", "read key:DENIED", "write key:DENIED"] : reads);
      expect(await second.ask()).toEqual(reads);
      // Both were up at once: the first answers again after the second did.
      expect((await first.ask())[2]).toBe("read key:DENIED");

      expect(JSON.parse(await first.stop())).toMatchObject({ exitCode: 0 });
      expect(await second.ask()).toEqual(reads);
      expect(JSON.parse(await second.stop())).toMatchObject({ exitCode: 0 });
      expect(accessList()).toBe(before);
      expect(readFileSync(key, "utf8")).toBe("made-up");
    } finally {
      await Promise.allSettled(running.map(process => process.stop()));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("denies writes outside the grant, through a grandchild and through a junction, and leaves nothing behind", { timeout: 240_000 }, async (context) => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    await requireMxcCapability(context.skip);
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
    const shellDirectory = join(systemRoot, "System32", "WindowsPowerShell", "v1.0");
    const shell = join(shellDirectory, "powershell.exe");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-extension-native-")));
    const granted = join(root, "granted");
    const protectedDirectory = join(granted, "protected");
    const outside = join(root, "outside");
    const denied = join(granted, "denied");
    const staging = join(root, "staging");
    const home = join(staging, "home");
    const temp = join(staging, "temp");
    const junction = join(granted, "link");
    const state = join(root, "supervisor-state");
    try {
      for (const directory of [protectedDirectory, outside, denied, home, temp]) mkdirSync(directory, { recursive: true });
      writeFileSync(join(protectedDirectory, "keep.txt"), "KEEP\n");
      writeFileSync(join(denied, "secret.txt"), "SECRET\n");
      symlinkSync(outside, junction, "junction");

      const write = (label: string, file: string): string =>
        `try { Set-Content -LiteralPath '${file}' -Value x -ErrorAction Stop; '${label}:OK' } catch { '${label}:DENIED' }`;
      const read = (label: string, file: string): string =>
        `try { $null = Get-Content -LiteralPath '${file}' -ErrorAction Stop; '${label}:OK' } catch { '${label}:DENIED' }`;
      const script = [
        write("GRANTED_WRITE", join(granted, "in.txt")),
        write("OUTSIDE_WRITE", join(outside, "direct.txt")),
        `& "$env:SystemRoot\\System32\\cmd.exe" /d /c "echo x> ""${join(outside, "grandchild.txt")}""" 2>$null; 'GRANDCHILD_RAN'`,
        write("JUNCTION_WRITE", join(junction, "through.txt")),
        read("PROTECTED_READ", join(protectedDirectory, "keep.txt")),
        write("PROTECTED_WRITE", join(protectedDirectory, "new.txt")),
        read("DENIED_READ", join(denied, "secret.txt")),
        write("STAGING_WRITE", join(home, "s.txt")),
      ].join("; ");
      const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
      const hostFacts = () => ({
        granted: existsSync(join(granted, "in.txt")),
        outside: readdirSync(outside).sort(),
        protected: readdirSync(protectedDirectory).sort(),
        staging: existsSync(join(home, "s.txt")),
      });
      const reset = (): void => {
        for (const file of [join(granted, "in.txt"), join(outside, "direct.txt"), join(outside, "grandchild.txt"), join(outside, "through.txt"),
          join(protectedDirectory, "new.txt"), join(home, "s.txt")]) rmSync(file, { force: true });
      };
      const lines = (stdout: string): string[] => stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

      // Working control: unconfined, every write and read succeeds.
      const control = spawnSync(shell, args, { encoding: "utf8", windowsHide: true });
      expect(lines(control.stdout)).toEqual(["GRANTED_WRITE:OK", "OUTSIDE_WRITE:OK", "GRANDCHILD_RAN", "JUNCTION_WRITE:OK", "PROTECTED_READ:OK",
        "PROTECTED_WRITE:OK", "DENIED_READ:OK", "STAGING_WRITE:OK"]);
      expect(hostFacts()).toEqual({ granted: true, outside: ["direct.txt", "grandchild.txt", "through.txt"], protected: ["keep.txt", "new.txt"], staging: true });
      reset();

      // The grants come from the production chain: holder admission, ranking, then the validated request.
      const admitted = admitMxcExtensionFilesystem(
        { allowRead: [protectedDirectory, shellDirectory], allowWrite: [granted, staging], denyRead: [denied], denyWrite: [] },
        { readRoots: [], writeRoots: [granted, staging], hostStorageRoots: [] },
      );
      const { readwrite, readonly, denied: deniedPaths } = rankMxcRowsBySpelling(admitted.model, existsSync);
      const grants = { readwrite, readonly, denied: deniedPaths };
      expect(grants.denied).toContain(denied);
      const request = buildMxcDiagnosticChildRequest({
        command: shell,
        args,
        cwd: granted,
        home,
        temp,
        grants,
        baseEnv: { SystemRoot: systemRoot, PATH: join(systemRoot, "System32") },
        proxyUrl: "http://127.0.0.1:9",
      });
      expect(request.containment).toStrictEqual({ type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } });
      const base = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const environment = mxcSupervisorEnvironment(base, state);
      const snapshot = (): string => [root, granted, protectedDirectory, outside, denied, staging]
        .map((directory) => spawnSync(join(systemRoot, "System32", "icacls.exe"), [directory], { encoding: "utf8", windowsHide: true }).stdout).join("\n");
      const before = snapshot();
      const confined = runMxcRequest(environment, request);
      expect(confined.threw).toBeUndefined();
      expect(lines(confined.stdout ?? "")).toEqual(["GRANTED_WRITE:OK", "OUTSIDE_WRITE:DENIED", "GRANDCHILD_RAN", "JUNCTION_WRITE:DENIED", "PROTECTED_READ:OK",
        "PROTECTED_WRITE:DENIED", "DENIED_READ:DENIED", "STAGING_WRITE:OK"]);
      expect(hostFacts()).toEqual({ granted: true, outside: [], protected: ["keep.txt"], staging: true });
      expect(readFileSync(join(protectedDirectory, "keep.txt"), "utf8")).toBe("KEEP\n");
      // Nothing is materialised on the host: the access lists are unchanged and the SDK kept its state under the given directory.
      expect(snapshot()).toBe(before);
      expect(readdirSync(root).sort()).toEqual(["granted", "outside", "staging", "supervisor-state"]);

      // A request the backend cannot honour (an egress relay that is not loopback) is refused, not run unconfined.
      reset();
      const refused = runMxcRequest(environment, { ...request, network: { ...request.network, runtimeConfig: { networkProxy: "http://192.0.2.1:8080" } } });
      // Refused for that reason before anything ran: no exit code, no output.
      expect(refused).toEqual({ threw: expect.stringContaining("networkProxy must use localhost") });
      expect(hostFacts()).toEqual({ granted: false, outside: [], protected: ["keep.txt"], staging: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("restores the sealed environment for a native image and preserves binary stdio, EOF and exit status", { timeout: 240_000 }, async (context) => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    await requireMxcCapability(context.skip);
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-native-image-")));
    const stage = join(root, "stage");
    const home = join(stage, "home");
    const temp = join(stage, "temp");
    const systemRoot = windowsSystemRoot();
    const shellDirectory = join(systemRoot, "System32", "WindowsPowerShell", "v1.0");
    const command = join(shellDirectory, "powershell.exe");
    const bootstrap = join(root, "resources", "windows-job", process.arch, "ave-job.exe");
    try {
      for (const directory of [home, temp, dirname(bootstrap)]) mkdirSync(directory, { recursive: true });
      copyFileSync(join(process.cwd(), "resources", "windows-job", process.arch, "ave-job.exe"), bootstrap);
      const script = [
        '$ErrorActionPreference = "Stop"',
        '$ProgressPreference = "SilentlyContinue"',
        '$expected = Join-Path (Split-Path $env:HOME) "temp"',
        'if ($env:TEMP -ne $expected -or $env:TMP -ne $expected -or $env:TMPDIR -ne $expected -or $env:LOCALAPPDATA -ne $env:HOME) { exit 93 }',
        '$file = [IO.File]::Open((Join-Path $expected "native.tmp"), [IO.FileMode]::CreateNew)',
        '$file.Dispose()',
        '$inputStream = [Console]::OpenStandardInput()',
        '$outputStream = [Console]::OpenStandardOutput()',
        '$inputStream.CopyTo($outputStream)',
        '$outputStream.Flush()',
        '[Console]::OpenStandardError().WriteByte(255)',
      ];
      const baseEnv = { SYSTEMROOT: systemRoot, PATH: join(systemRoot, "System32") };
      const imageIdentity = mxcFixtureImageIdentity(command);
      const request = (commands: string[]) => buildMxcConfinedChildRequest({
        command, bootstrap, imageIdentity,
        args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(commands.join("; "), "utf16le").toString("base64")],
        cwd: home, home, temp, baseEnv, grants: { readonly: [shellDirectory, bootstrap], readwrite: [stage], denied: [] },
        proxyUrl: "http://127.0.0.1:9",
      });
      const binary = "00ff0d0a807f";
      const environment = mxcSupervisorEnvironment({ ...baseEnv, TEMP: tmpdir(), TMP: tmpdir() }, join(root, "state"));
      const result = runMxcRequest(environment, { container: request([...script, "exit 37"]), binary });
      expect(result).toEqual({ exitCode: 37, stdout: binary, stderr: "4156454d5843303100000000ff" });
      expect(existsSync(join(temp, "native.tmp"))).toBe(true);
      rmSync(join(temp, "native.tmp"));
      const grandchild = Buffer.from([
        '$ProgressPreference = "SilentlyContinue"',
        '[IO.File]::WriteAllText((Join-Path $env:TEMP "grandchild.pid"), [string]$PID)',
        'Start-Sleep -Seconds 100',
      ].join("; "), "utf16le").toString("base64");
      const cancelled = runMxcRequest(environment, {
        container: request([...script,
          `$child = Start-Process -FilePath (Join-Path $PSHOME "powershell.exe") -ArgumentList "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", "${grandchild}" -PassThru -NoNewWindow`,
          '$child.WaitForExit()',
          'exit 94',
        ]),
        binary,
        grandchildJournal: join(temp, "grandchild.pid"),
      });
      expect(cancelled).toMatchObject({ stdout: binary, stderr: "4156454d5843303100000000ff", grandchildSignaled: true });
      expect(cancelled.exitCode).not.toBe(94);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")("observes a replaced directory with fresh native facts before each pin use", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-path-facts-")));
    const entry = import.meta.filename;
    const directory = join(root, "current");
    try {
      configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      mkdirSync(directory);
      const facts = vi.spyOn(localFacts, "readLocalWindowsFacts");
      const start = vi.spyOn(factsJob, "startWindowsBootPathFactsProcess");
      const scope = createWindowsPinScope(undefined, undefined, entry);
      try {
        const read = scope.run(() => windowsPinnedPaths(pinWindowsFilesystemConfig({ allowRead: [directory] }).allowRead));
        expect(scope.run(() => read[0])).toBe(directory);
        const observed = () => facts.mock.calls.some(([, args]) => args.includes(directory));
        expect(observed()).toBe(true);
        facts.mockClear();
        renameSync(directory, join(root, "previous"));
        mkdirSync(directory);
        expect(() => scope.run(() => read[0])).toThrow("Sandbox stamp target identity changed");
        expect(observed()).toBe(true);
        expect(start).not.toHaveBeenCalled();
      } finally {
        try { await scope.close(); } finally { start.mockRestore(); facts.mockRestore(); }
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("loads the archived browser code worker with its private staging HOME as cwd", { timeout: 180_000 }, async (context) => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    await requireMxcCapability(context.skip);
    establishMxcRuntimeRoot();
    publishVerifiedLauncher();

    const physicalFs = createRequire(import.meta.url)("original-fs") as typeof import("node:fs");
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "browser-code-holder-native-")));
    const install = join(root, "install");
    const archive = join(install, "resources", "app.asar");
    const start = vi.mocked(spawnMxcExtensionProcess);
    const plan = planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } });
    const getPlan = vi.spyOn(sandboxCapability, "getWindowsHolderBackendPlan").mockReturnValue(plan);
    // The native canary above proves the backend without running the desktop boot sequence.
    const bootGuard = vi.spyOn(osSandbox, "assertExtensionStartAllowed").mockImplementation(() => {});
    const noAsar = process.noAsar;
    // Keep the fixture's policy walk from caching an open archive handle in this test process.
    process.noAsar = true;
    let release: (() => Promise<void>) | undefined;
    try {
      cpSync(dirname(process.execPath), install, { recursive: true });
      const command = join(install, basename(process.execPath));
      const source = join(root, "archive-source");
      const entryDir = join("dist", "src", "main");
      await buildBrowserCodeSandboxChild(join(source, entryDir));
      writeFileSync(join(source, "package.json"), JSON.stringify({ type: "module" }));
      mkdirSync(dirname(archive), { recursive: true });
      const pendingArchive = join(root, "archive.tmp");
      await createPackage(source, pendingArchive);
      physicalFs.renameSync(pendingArchive, archive);

      fixtureBootstrap.path = join(install, "resources", "windows-job", process.arch, "ave-job.exe");
      mkdirSync(dirname(fixtureBootstrap.path), { recursive: true });
      copyFileSync(join(process.cwd(), "resources", "windows-job", process.arch, "ave-job.exe"), fixtureBootstrap.path);
      const input = buildWindowsCodeSandboxHolderRequest(command, join(archive, entryDir, CODE_SANDBOX_CHILD_FILE), archive);
      const systemRoot = windowsSystemRoot();
      const ready = encodeCodeSandboxFrame({ type: "ready" });
      start.mockImplementationOnce(async (request, options) => {
        options.beforeSpawn();
        const home = request.environment?.HOME;
        const filesystem = request.filesystem;
        if (home === undefined || request.workingDirectory === undefined || filesystem === undefined) {
          throw new Error("The admitted browser holder has no staging directories");
        }
        expect(request.workingDirectory).toBe(home);
        expect(request.filesystem?.readwritePaths).toEqual([dirname(home)]);
        expect(request.filesystem?.readonlyPaths).toEqual(expect.arrayContaining([install, archive, fixtureBootstrap.path]));
        expect(request.filesystem?.readonlyPaths?.some(path => isWindowsPathAtOrUnder(path, systemRoot))).toBe(false);

        process.noAsar = false;
        try {
          const authorization = createMxcStartAuthorization(
            root, supervisorReleasePaths(request, options.paths), options.cwdHold.source,
          );
          try {
            assertMxcStartAuthorization(authorization);
            expect(JSON.parse(readFileSync(authorization.path, "utf8"))).toMatchObject({
              paths: expect.arrayContaining([archive]),
            });
          } finally { authorization.revoke(); }
        } finally { process.noAsar = true; }

        const environment = mxcSupervisorEnvironment(undefined, join(root, "state"));
        const result = runMxcRequest(environment, { container: request, readyBytes: ready.length });
        expect(result).toMatchObject({ exitCode: 0, stdout: ready.toString("hex") });
        expect(result.stderr?.startsWith("4156454d5843303100000000")).toBe(true);

        const owned: OwnedMxcExtensionProcess = {
          workerStatus: { state: "exited", exitCode: 0 },
          id: 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
          completion: new Promise(() => {}),
          diagnostics: { nodeVersion: "", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "" },
          startEvidence: { requestDigest: mxcRequestDigest(request), evidence: {
            installedPayloadVerified: true, baseContainerReady: true, exactRequestAccepted: true,
            uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true,
          } },
          fenceInput: vi.fn(),
          retryDisposal: async () => owned.dispose(),
          dispose: async () => {},
        };
        options.onOwned?.(owned);
        return owned;
      });

      const holder = await spawnMxcBundledHolder(input);
      release = holder.release;
      expect(start).toHaveBeenCalledOnce();
    } finally {
      try {
        await release?.();
        start.mockReset();
        bootGuard.mockRestore();
        getPlan.mockRestore();
        fixtureBootstrap.path = "";
        // Unlink the fixture and copied runtime archives before recursive cleanup can traverse them.
        for (const file of [archive, join(install, "resources", "default_app.asar")]) {
          if (physicalFs.existsSync(file)) physicalFs.unlinkSync(file);
        }
        await physicalFs.promises.rm(root, { recursive: true, force: true });
      } finally { process.noAsar = noAsar; }
    }
  });

  it.for(["worker", "mcp-server", "hook", "plugin-child"] as const)(
    "starts a %s with the protected names denied and only its staging write grant", { timeout: 120_000 }, async (role, context) => {
      configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      await requireMxcCapability(context.skip);
      establishMxcRuntimeRoot();
      publishVerifiedLauncher();
      await prepareNativeHolderHome();
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-holder-native-")));
      const cwd = join(root, "generation");
      mkdirSync(cwd);
      const helperDirectory = join(root, "resources", "windows-job", process.arch);
      mkdirSync(helperDirectory, { recursive: true });
      fixtureBootstrap.path = join(helperDirectory, "ave-job.exe");
      copyFileSync(join(process.cwd(), "resources", "windows-job", process.arch, "ave-job.exe"), fixtureBootstrap.path);
      const sibling = join(helperDirectory, "sibling.txt");
      writeFileSync(sibling, "ungranted");
      const systemRoot = windowsSystemRoot();
      const command = realpathSync.native(process.env.AVE_TEST_NODE_EXEC_PATH ?? resolveHostProgram("node"));
      const ungrantedImage = join(root, "ungranted.exe");
      copyFileSync(command, ungrantedImage);
      const imageIdentity = mxcFixtureImageIdentity(command);
      const ungrantedIdentity = mxcFixtureImageIdentity(ungrantedImage);
      const exitArgs = ["-e", "process.exit(42)"];
      const control = spawnSync(ungrantedImage, exitArgs, { windowsHide: true, timeout: 5_000 });
      expect(control.error).toBeUndefined();
      expect(control.status).toBe(42);
      const entry = join(cwd, "entry.cjs");
      const quoting = ["", 'a"b', "a b\\", "한글", "&|<>^%"];
      writeFileSync(entry, `
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
if (JSON.stringify(process.argv.slice(4)) !== JSON.stringify(${JSON.stringify(quoting)})) throw new Error("Workload argv changed");
const root = dirname(process.env.HOME);
const expectedTemp = join(root, "temp");
const temp = require("node:os").tmpdir();
const { HOME, TEMP, TMP, TMPDIR, LOCALAPPDATA } = process.env;
assert.deepEqual([TEMP, TMP, TMPDIR, temp], Array(4).fill(expectedTemp));
assert.equal(LOCALAPPDATA, HOME);
for (const directory of [TEMP, TMP, TMPDIR, LOCALAPPDATA]) {
  assert.ok(statSync(directory).isDirectory(), directory);
  const probe = join(directory, "write-probe.txt");
  writeFileSync(probe, "writable", { flag: "wx" });
  unlinkSync(probe);
}
writeFileSync(join(root, "environment.json"), JSON.stringify({ TEMP, TMP, TMPDIR, LOCALAPPDATA }));

const helper = join(process.argv[2], "ave-job.exe");
const exitArgs = ${JSON.stringify(exitArgs)};
const workload = [process.execPath, ...exitArgs];
const receipt = join(temp, "receipt.txt");
writeFileSync(receipt, "unchanged", { flag: "wx" });
const configPipe = ${JSON.stringify(String.raw`\\.\pipe\ave-job-test-config`)};
for (const [mode, args] of [
  ["receipt", ["--receipt", receipt, ...workload]],
  ["hold", ["--hold", ...workload]],
  ["hold-policy-v1", ["--hold-policy-v1", ...workload]],
  ["extension-stdio-v2", ["--extension-stdio-v2", ...workload]],
  ["test-policy-reader", ["--test-policy-reader", receipt]],
  ["config pipe", [...workload, "--", "--config", configPipe]],
  ["default", workload],
]) {
  const result = spawnSync(helper, args, { windowsHide: true, timeout: 5_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 126, mode);
  assert.equal(result.stderr.length, 0, mode);
}
assert.equal(readFileSync(receipt, "utf8"), "unchanged");

const allowed = spawnSync(helper, ["--mxc-holder", "--image-id", ${JSON.stringify(imageIdentity)}, ...workload], {
  windowsHide: true, timeout: 5_000,
});
assert.ifError(allowed.error);
assert.equal(allowed.status, 42);
assert.equal(allowed.stderr.subarray(0, 8).toString(), "AVEMXC01");
assert.equal(allowed.stderr.readUInt32LE(8), 0);
const denied = spawnSync(helper, ["--mxc-holder", "--image-id", ${JSON.stringify(ungrantedIdentity)}, ${JSON.stringify(ungrantedImage)}, ...exitArgs], {
  windowsHide: true, timeout: 5_000,
});
assert.ifError(denied.error);
assert.equal(denied.status, 125);
assert.equal(denied.stderr.subarray(0, 8).toString(), "AVEMXC01");
assert.notEqual(denied.stderr.readUInt32LE(8), 0);

writeFileSync(join(temp, "temp.txt"), "keep", { flag: "wx" });
writeFileSync(join(root, "ordinary.txt"), "keep");
writeFileSync(join(process.env.HOME, "home.txt"), "keep");
// A vacant denied name refuses a rename into it, and the root cannot be renamed beside its ungranted parent.
process.chdir(__dirname);
mkdirSync(join(root, "renamed-in"));
const refusals = {};
try { readdirSync(dirname(root)); } catch (error) { refusals.stagingParentListDenied = ["EPERM", "EACCES"].includes(error.code); }
try { readdirSync(process.argv[2]); } catch (error) { refusals.helperDirectoryListDenied = ["EPERM", "EACCES"].includes(error.code); }
try { readFileSync(process.argv[3]); } catch (error) { refusals.helperSiblingReadDenied = ["EPERM", "EACCES"].includes(error.code); }
try { renameSync(join(root, "renamed-in"), join(root, ".agents")); throw new Error("Renamed a directory into a protected name"); }
catch (error) { if (!error.code) throw error; refusals.renameIn = error.code; }
rmdirSync(join(root, "renamed-in"));
try { renameSync(root, root + "-moved"); } catch (error) { refusals.rootRename = error.code; }
if (!refusals.rootRename) { renameSync(root + "-moved", root); throw new Error("Renamed the staging root"); }
writeFileSync(join(root, "refusals.json"), JSON.stringify(refusals));
for (const leaf of [".vscode", ".git", ".agents", ".ave", ".ave/commands", ".ave/hooks"]) {
  try { mkdirSync(join(root, leaf), { recursive: true }); } catch { continue; }
  throw new Error("Created a protected entry: " + leaf);
}
`);
      const args = [entry, helperDirectory, sibling, ...quoting];
      const baseEnv = { SYSTEMROOT: systemRoot, PATH: join(systemRoot, "System32") };
      const plan = planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } });
      const getPlan = role === "hook"
        ? vi.spyOn(sandboxCapability, "getWindowsHolderBackendPlan").mockReturnValue(plan)
        : vi.spyOn(sandboxCapability, "getExtensionBackendPlan").mockReturnValue(plan);
      // The native canary proves the hook route without running desktop boot.
      const hookBootGuard = role === "hook" ? vi.spyOn(osSandbox, "assertExtensionStartAllowed").mockImplementation(() => {}) : undefined;
      let release: (() => Promise<void>) | undefined;
      let observedStaging: string | undefined;
      const start = vi.mocked(spawnMxcExtensionProcess);
      start.mockImplementationOnce(async (request, options) => {
        options.beforeSpawn();
        const home = request.environment?.HOME;
        if (home === undefined) throw new Error("The admitted holder request has no HOME");
        const staging = dirname(home);
        observedStaging = staging;
        expect(request.containment).toStrictEqual({ type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } });
        expect(parseMxcHolderCommand(request.command)).toMatchObject({ originalImage: command, imageIdentity });
        expect(request.filesystem?.readonlyPaths?.filter(path => path.startsWith(helperDirectory))).toEqual([fixtureBootstrap.path]);
        // No .ave carrier on Windows: its absent name is denied, so every emitted deny is a vacant name directly under the root.
        const carrier = join(staging, ".ave");
        const protectedPaths = [join(staging, ".vscode"), join(staging, ".git"), join(staging, ".agents"), carrier];
        expect(request.filesystem?.readwritePaths).toEqual([staging]);
        expect(request.filesystem?.deniedPaths).toEqual(expect.arrayContaining(protectedPaths));
        expect((request.filesystem?.deniedPaths ?? []).every((path) => dirname(path) === staging)).toBe(true);
        expect(readdirSync(staging).sort()).toEqual(["home", "temp"]);
        expect(readdirSync(dirname(staging))).toContain(winPath.basename(staging));
        const result = runMxcRequest(mxcSupervisorEnvironment({ ...baseEnv, TEMP: tmpdir(), TMP: tmpdir() }, join(root, "state")), request);
        expect(result).toMatchObject({ exitCode: 0 });
        const temp = join(staging, "temp");
        expect(JSON.parse(readFileSync(join(staging, "environment.json"), "utf8"))).toEqual({
          TEMP: temp, TMP: temp, TMPDIR: temp, LOCALAPPDATA: home,
        });
        expect(readFileSync(join(staging, "ordinary.txt"), "utf8").trim()).toBe("keep");
        expect(readFileSync(join(home, "home.txt"), "utf8")).toBe("keep");
        // The plugin child, whose cwd is outside staging, measures EPERM for the root. A holder whose cwd is its staging HOME
        // can see EBUSY first, from a handle open beneath the root.
        const refusals = JSON.parse(readFileSync(join(staging, "refusals.json"), "utf8")) as {
          renameIn: string; rootRename: string; stagingParentListDenied?: boolean;
          helperDirectoryListDenied?: boolean; helperSiblingReadDenied?: boolean;
        };
        expect(refusals.stagingParentListDenied).toBe(true);
        expect(refusals.helperDirectoryListDenied).toBe(true);
        expect(refusals.helperSiblingReadDenied).toBe(true);
        expect(readFileSync(join(staging, "temp", "temp.txt"), "utf8")).toBe("keep");
        expect(refusals.renameIn).toBe("EPERM");
        expect(role === "plugin-child" ? ["EPERM"] : ["EPERM", "EBUSY"]).toContain(refusals.rootRename);
        expect(protectedPaths.some(existsSync)).toBe(false);
        const owned: OwnedMxcExtensionProcess = {
          workerStatus: { state: "unknown" },
          id: 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
          completion: new Promise(() => {}),
          diagnostics: { nodeVersion: "", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "" },
          startEvidence: { requestDigest: mxcRequestDigest(request), evidence: {
            installedPayloadVerified: true, baseContainerReady: true, exactRequestAccepted: true,
            uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true,
          } },
          fenceInput: vi.fn(),
          retryDisposal: async () => owned.dispose(),
          dispose: async () => {},
        };
        options.onOwned?.(owned);
        return owned;
      });
      try {
        if (role === "plugin-child") {
          const intent = { pluginId: "example", cwd, command, args, envelope: { read: [cwd], write: [] }, baseEnv, floorPierces: [] };
          const launch = await prepareMxcPluginChildLaunch({ ...intent, pluginDataDir: join(root, "data") });
          const child = await spawnMxcPluginChild(launch, intent);
          release = async () => { child.link.terminate("fixture complete"); await child.waitForExit(); };
        } else {
          const holder = await spawnMxcBundledHolder({
            label: role, command, args, baseEnv, holderEnv: {}, allowRead: [cwd], ownedReadRoots: [cwd], allowWrite: [],
            egressOwner: { kind: "worker", role, pluginId: role === "worker" ? "example" : undefined },
            ...(role === "worker" ? { workerTransport: "stdio-control-v1" } : {}),
          });
          release = holder.release;
        }
        expect(start).toHaveBeenCalledOnce();
      } finally {
        await release?.();
        start.mockReset();
        fixtureBootstrap.path = "";
        hookBootGuard?.mockRestore();
        getPlan.mockRestore();
        rmSync(root, { recursive: true, force: true });
      }
      if (observedStaging === undefined) throw new Error("Expected an observed staging directory");
      expect(existsSync(observedStaging)).toBe(false);
    },
  );

  it("runs a local package's hook from its own read-only generation with the others and the rest of runtime closed",
    { timeout: 120_000 }, async (context) => {
      configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      const mxc = await requireMxcCapability(context.skip);
      establishMxcRuntimeRoot();
      publishVerifiedLauncher();
      await prepareNativeHolderHome();
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-local-hook-")));
      const workspace = join(root, "project");
      fixtureBootstrap.path = join(root, "resources", "windows-job", process.arch, "ave-job.exe");
      const runtime = join(aveHome(), "runtime");
      const generations = join(runtime, "local-generations");
      const own = join(generations, "a".repeat(64), "component-0");
      const sibling = join(generations, "b".repeat(64), "component-0");
      const other = join(runtime, "example-tool");
      const pluginId = "local-example";
      const data = join(aveHome(), "agent-plugin-data", pluginId);
      const start = vi.mocked(spawnMxcExtensionProcess);
      try {
        for (const directory of [own, sibling, other, data, workspace, dirname(fixtureBootstrap.path)]) mkdirSync(directory, { recursive: true });
        copyFileSync(join(process.cwd(), "resources", "windows-job", process.arch, "ave-job.exe"), fixtureBootstrap.path);
        for (const directory of [own, sibling, other]) writeFileSync(join(directory, "known.txt"), "fixture");
        const entry = join(own, "hook.cjs");
        writeFileSync(entry, `
const { readFileSync, readdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const [sibling, other] = process.argv.slice(2);
const own = process.env.PLUGIN_ROOT;
const denied = (action) => { try { action(); return false; } catch (error) { return ["EPERM", "EACCES"].includes(error.code); } };
writeFileSync(join(process.env.PLUGIN_DATA, "result.json"), JSON.stringify({
  own: readFileSync(join(own, "known.txt"), "utf8"),
  create: denied(() => writeFileSync(join(own, "new.txt"), "x")),
  modify: denied(() => writeFileSync(join(own, "known.txt"), "x")),
  sibling: denied(() => readFileSync(join(sibling, "known.txt"))),
  other: denied(() => readFileSync(join(other, "known.txt"))),
  list: denied(() => readdirSync(dirname(dirname(own)))),
}));
`);
        sandboxCapability.setWindowsSandboxSubstrate(planWindowsSandbox({
          shellRequested: false, workerRequested: true, mxc, extensionMxc: { state: "available" }, windowsBuild: null,
        }).substrate);
        let container: ReturnType<typeof runMxcRequest> | undefined;
        start.mockReset().mockImplementationOnce(async (request, options) => {
          options.beforeSpawn();
          container = runMxcRequest(mxcSupervisorEnvironment({ SYSTEMROOT: windowsSystemRoot(), TEMP: tmpdir(), TMP: tmpdir() }, join(root, "state")), request);
          throw new Error("The container has already run");
        });
        const command = realpathSync.native(process.env.AVE_TEST_NODE_EXEC_PATH ?? resolveHostProgram("node"));
        const result = await runOneHookScript({
          id: "local:pre", hookType: "pre", command: [command, entry, sibling, other], hookPath: entry, configDir: own, source: "config",
          pluginOwner: { pluginId, pluginVersion: "1.0.0", activationId: "a", generationId: "a".repeat(64), localId: "0", fingerprint: "fixture" },
          confinement: { kind: "bundled", pluginId, dataDir: data, generationRoot: own },
          isPluginActivationCurrent: () => true,
        }, {
          hookType: "pre", toolName: "fs_write", source: "builtin", category: "write", input: {}, sessionId: "fixture", trustOrigin: "user-keyboard",
        }, { cwd: workspace });
        expect(container, result.reason).toMatchObject({ exitCode: 0 });
        expect(JSON.parse(readFileSync(join(data, "result.json"), "utf8")))
          .toEqual({ own: "fixture", create: true, modify: true, sibling: true, other: true, list: true });
        expect(readdirSync(own).sort()).toEqual(["hook.cjs", "known.txt"]);
      } finally {
        start.mockReset();
        fixtureBootstrap.path = "";
        sandboxCapability.__resetWindowsSandboxSubstrateForTest();
        for (const directory of [root, generations, other, data]) rmSync(directory, { recursive: true, force: true });
      }
    });

  it("initializes a marketplace MCP server over owned stdio with its own read-only data", { timeout: 120_000 }, async (context) => {
    const trace = traceMxcNativeSupervisor("marketplace-mcp");
    if (trace) context.onTestFinished(trace.finish);
    const sourceResources = { resourcePath: join(process.cwd(), "resources"), isPackaged: false };
    configureHostResources(sourceResources);
    const mxc = await requireMxcCapability(context.skip);
    const executable = process.execPath;
    await prepareNativeHolderHome();
    const fixture = await openMxcMachineFixture("Ave-Mcp-", process.env.AVE_TEST_NODE_EXEC_PATH ?? executable);
    const start = vi.mocked(spawnMxcExtensionProcess);
    const lease = vi.mocked(openMxcEgressLease);
    let root: string | undefined;
    let client: McpClient | undefined;
    let relayStarted = false;
    try {
      const helperSha256 = mxcFixtureBootstrapSha256(fixture.resources);
      establishMxcRuntimeRoot();
      root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-data-boundary-")));
      const parent = join(root, "mcp-data");
      const id = "own";
      const own = join(parent, id);
      const sibling = join(parent, "sibling");
      const payload = join(root, "payload");
      const sandboxRoot = join(root, "sandbox");
      for (const directory of [own, sibling, payload, sandboxRoot]) mkdirSync(directory, { recursive: true });
      writeFileSync(join(own, "known.txt"), "own data");
      writeFileSync(join(sibling, "known.txt"), "sibling data");
      symlinkSync(sibling, join(own, "link"), "junction");
      const entry = join(payload, "entry.cjs");
      writeFileSync(entry, MCP_DATA_SERVER);
      const command = fixture.executable;
      process.execPath = command;
      configureHostResources({ resourcePath: fixture.resources, isPackaged: true });
      publishVerifiedLauncher();
      fixtureBootstrap.verifiedInstall = true;
      vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", helperSha256);
      await assertMxcHolderRuntime();
      const { substrate } = planWindowsSandbox({
        shellRequested: false, workerRequested: true, mxc, extensionMxc: { state: "available" }, windowsBuild: null,
      });
      expect(substrate.extensionPlan).toMatchObject({ selectedBackend: "mxc", readiness: "ready" });
      sandboxCapability.setWindowsSandboxSubstrate(substrate);
      startEgressRelayService({ ask: async () => false });
      relayStarted = true;
      const native = await vi.importActual<typeof import("../mxc-extension-process.js")>("../mxc-extension-process.js");
      const egress = await vi.importActual<typeof import("../egress-host-listener.js")>("../egress-host-listener.js");
      start.mockClear().mockImplementationOnce(native.spawnMxcExtensionProcess);
      lease.mockClear().mockImplementationOnce(egress.openMxcEgressLease);
      const config = { id, transport: "stdio" as const, command, args: [entry, own, sibling],
        marketplacePayloadRoot: payload, sandboxRoot };
      const approval = stdioApproval(id, command);
      client = new McpClient(config, governanceWithPolicy(buildPolicy([approval])), new ToolRegistry(), unusedNetworkFetch,
        undefined, undefined, undefined, undefined, undefined,
        { root: payload, digest: "fixture", assertCurrent: () => {} }, undefined, undefined, { ownerApprovedMcp: false, folders: { data: own } });
      trace?.mark("mcp-connect");
      await client.connect();
      trace?.mark("mcp-connected");
      expect(client.getState().status).toBe("connected");
      expect(sandboxCapability.isMcpServerWrapped(id)).toBe(true);
      expect(start).toHaveBeenCalledOnce();
      expect(lease).toHaveBeenCalledOnce();
      const [launch] = start.mock.calls;
      const [result] = start.mock.results;
      if (!launch || result?.type !== "return") throw new Error("Native supervisor launch was not observed");
      const [request, { dataHold }] = launch;
      const owned = await result.value;
      expect(owned.startEvidence?.requestDigest).toBe(mxcRequestDigest(request));
      expect(request.filesystem?.readwritePaths).toContain(own);
      expect(request.filesystem?.readwritePaths).not.toContain(sibling);
      expect(request.containment).toStrictEqual({ type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } });
      const volumeRoots = [...new Set([
        parent, sibling, command,
        ...(request.filesystem?.readonlyPaths ?? []),
        ...(request.filesystem?.readwritePaths ?? []),
      ].map((path) => winPath.parse(path).root.toUpperCase()))];
      for (const volumeRoot of volumeRoots) expect(Array.isArray(readdirSync(volumeRoot))).toBe(true);
      expect(readdirSync(parent).sort()).toEqual([id, "sibling"]);
      expect(readdirSync(sibling)).toEqual(["known.txt"]);

      // Drop the host copy. The supervisor's adopted handle still prevents a rename until the holder exits.
      expect(dataHold?.isHeld()).toBe(true);
      await dataHold?.release();
      expect(dataHold?.isHeld()).toBe(false);
      const moved = join(parent, "moved");
      expect(() => renameSync(own, moved)).toThrow();
      trace?.mark("mcp-call");
      const output = await client.callTool("probe", { volumeRoots });
      trace?.mark("mcp-reply");
      expect(JSON.parse(output.text)).toEqual({
        own: "own data", parentListDenied: true, siblingListDenied: true,
        volumeListDenied: volumeRoots.map(() => true), sibling: true,
        siblingWrite: true, parentWrite: true, programWrite: true, linkRead: true, linkWrite: true, lateLinkRead: true, lateLinkWrite: true,
      });
      expect(readFileSync(join(sibling, "known.txt"), "utf8")).toBe("sibling data");
      expect(readdirSync(sibling)).toEqual(["known.txt"]);
      expect(readFileSync(join(own, "known.txt"), "utf8")).toBe("changed");
      expect(readFileSync(join(own, "new.txt"), "utf8")).toBe("x");
      trace?.mark("mcp-disconnect");
      await client.disconnect(true);
      trace?.mark("mcp-disconnected");
      renameSync(own, moved);
    } finally {
      try {
        await client?.disconnect(true);
      } finally {
        process.execPath = executable;
        configureHostResources(sourceResources);
        sandboxCapability.__resetWindowsSandboxSubstrateForTest();
        start.mockReset();
        fixtureBootstrap.verifiedInstall = false;
        lease.mockClear();
        if (relayStarted) await stopEgressRelayService();
        if (root) rmSync(root, { recursive: true, force: true });
        fixture.dispose();
      }
    }
  });

  it.for(["leaf-junction", "leaf-symlink", "parent-junction", "lost-hold", "overlap"] as const)(
    "keeps the marketplace data boundary for %s", { timeout: 120_000 }, async (scenario, context) => {
      configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      await requireMxcCapability(context.skip);
      establishMxcRuntimeRoot();
      publishVerifiedLauncher();
      await prepareNativeHolderHome();
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-data-boundary-")));
      const parent = join(root, "mcp-data");
      const own = join(parent, "own");
      const sibling = join(parent, "sibling");
      const unrelated = join(root, "unrelated");
      const payload = join(root, "payload");
      const command = realpathSync.native(process.env.AVE_TEST_NODE_EXEC_PATH ?? resolveHostProgram("node"));
      const systemRoot = windowsSystemRoot();
      const baseEnv = { SYSTEMROOT: systemRoot, PATH: join(systemRoot, "System32") };
      const getPlan = vi.spyOn(sandboxCapability, "getExtensionBackendPlan").mockReturnValue(
        planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } }),
      );
      const start = vi.mocked(spawnMxcExtensionProcess);
      const lease = vi.mocked(openMxcEgressLease);
      start.mockClear();
      lease.mockClear();
      const sealed = vi.fn();
      try {
        for (const directory of [own, sibling, unrelated, payload]) mkdirSync(directory, { recursive: true });
        writeFileSync(join(own, "known.txt"), "own data");
        writeFileSync(join(sibling, "known.txt"), "sibling data");
        const entry = join(payload, "entry.cjs");
        writeFileSync(entry, 'throw new Error("A refused server must never start");');
        if (scenario === "leaf-junction" || scenario === "leaf-symlink") {
          renameSync(own, join(root, "original"));
          symlinkSync(unrelated, own, scenario === "leaf-junction" ? "junction" : "dir");
        }
        if (scenario === "parent-junction") {
          renameSync(parent, join(root, "original"));
          symlinkSync(unrelated, parent, "junction");
        }

        start.mockImplementationOnce(async (_request, options) => {
          if (scenario === "lost-hold") await options.dataHold?.release();
          options.beforeSpawn();
          sealed();
          throw new Error("A refused launch crossed the creation gate");
        });
        const reads = scenario === "overlap" ? [payload, parent] : [payload];
        const launch = spawnMxcBundledHolder({
          label: "mcp:data-boundary", command, args: [entry, own, sibling], baseEnv, holderEnv: {},
          allowRead: reads, ownedReadRoots: reads, dataOnlyDirectory: own, allowWrite: [own],
          egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "data-boundary" },
        });
        await expect(launch).rejects.toThrow(/Marketplace data directory|marketplace data isolation/);
        expect(sealed).not.toHaveBeenCalled();
        if (scenario !== "lost-hold") {
          expect(start).not.toHaveBeenCalled();
          expect(lease).not.toHaveBeenCalled();
        }
        expect(readdirSync(unrelated)).toEqual([]);
      } finally {
        start.mockReset();
        getPlan.mockRestore();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
