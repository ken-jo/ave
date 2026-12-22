import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { expect, it, vi } from "vitest";
import { createMxcExtensionRequest } from "../../__tests__/support/mxc-supervisor.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { MxcExtensionChannel } from "../mxc-extension-channel.js";
import { MxcBaseContainmentUnavailableError } from "../mxc-extension-errors.js";
import { MxcNativeProcess } from "../mxc-native-process.js";
import { createMxcImageDaclReader } from "../mxc-supervisor-image-dacl.js";
import { holdMxcSupervisorImage, mxcBootDrive } from "../mxc-supervisor-image-hold.js";
import { serveMxcSupervisor } from "../mxc-supervisor-service.js";

it.runIf(process.platform === "win32")("launches a protected system image through the native SDK device path", async () => {
  const { default: ffi } = await import("koffi");
  const kernel = ffi.load("kernel32.dll");
  const sdk = await import("@microsoft/mxc-sdk/v1");
  const system = windowsSystemRoot();
  const image = realpathSync.native(join(system, "System32", "cmd.exe"));
  const argumentsSuffix = " /d /c echo verified-volume-image";
  const readDacl = createMxcImageDaclReader(ffi, kernel, ffi.load("advapi32.dll"));
  const command = `"${image}"${argumentsSuffix}`;
  const hold = holdMxcSupervisorImage(kernel, command, dirname(image), readDacl, mxcBootDrive(kernel));
  let root: string | undefined;
  try {
    expect(hold.command).toMatch(/^"\\\\\.\\GLOBALROOT\\Device\\HarddiskVolume\d+\\[^"]+" \/d \/c echo verified-volume-image$/u);
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-protected-sdk-")));
    // Exercise native device-path launch independently of the extension's ancestor-enumeration policy.
    const request = {
      command: hold.command,
      containment: { type: "processcontainer" as const },
      workingDirectory: root,
      environment: { SystemRoot: system, LOCALAPPDATA: root, HOME: root, TEMP: root, TMP: root, TMPDIR: root },
      inheritDefaultEnvironment: false,
      filesystem: { readwritePaths: [root], readonlyPaths: [system], deniedPaths: [], clearPolicyOnExit: true },
      timeoutMs: TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs,
    };
    const probe = sdk.probe(request);
    if (!probe.probes.baseContainerApiPresent) {
      expect(probe.tier).toBeUndefined();
      expect(probe.needsDaclAugmentation).toBeUndefined();
      expect(probe.error).toEqual(expect.any(String));

      // Send a valid extension start through the same admission code the supervisor entry point uses.
      const extensionRequest = createMxcExtensionRequest();
      const startRequest = { ...extensionRequest, ...request, command, containment: extensionRequest.containment };
      const controls = new PassThrough();
      const events = new PassThrough();
      const liveness = new PassThrough();
      const generation = "a".repeat(64);
      const key = Buffer.alloc(32, 7);
      const host = new MxcExtensionChannel(events, controls, generation, key, "host", "windows-extension");
      const supervisor = new MxcExtensionChannel(controls, events, generation, key, "supervisor", "windows-extension");
      const probeExtension = vi.fn(sdk.probe);
      const spawn = vi.fn(() => { throw new Error("Unavailable containment must refuse before native creation"); });
      const service = serveMxcSupervisor(supervisor, liveness, async () => ({
        ownerHandle: "1",
        holdExecutable: () => hold,
        inspectDependency: () => { throw new Error("Unexpected dependency"); },
        pinProcess: () => { throw new Error("No native process should exist"); },
        sdk: { probe: probeExtension, spawn },
        auditModules: () => [],
      }), () => liveness.destroy(), true);
      void service.catch(() => {});
      const frames = host.frames();
      try {
        await host.send({ type: "start", request: startRequest });
        expect((await frames.next()).value).toMatchObject({ type: "error", code: "capability-unavailable", backendLoss: "common" });
        await expect(service).rejects.toBeInstanceOf(MxcBaseContainmentUnavailableError);
        expect(probeExtension).toHaveBeenCalledExactlyOnceWith({ ...startRequest, command: hold.command });
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        controls.destroy();
        events.destroy();
        liveness.destroy();
        await frames.return(undefined);
      }
      return;
    }
    expect(probe).toMatchObject({ tier: "base-container", needsDaclAugmentation: false });
    const session = [0];
    expect(kernel.func("bool __stdcall ProcessIdToSessionId(uint32_t, _Out_ uint32_t *)")(process.pid, session)).toBe(true);
    expect(session[0], "Native containment requires an interactive session").toBeGreaterThan(0);
    const owned = new MxcNativeProcess(await sdk.spawn(request));
    try {
      let stdout = "";
      let stderr = "";
      owned.stdout.on("data", chunk => { stdout += chunk.toString(); });
      owned.stderr.on("data", chunk => { stderr += chunk.toString(); });
      const [completion] = await Promise.all([owned.completion, finished(owned.stdout), finished(owned.stderr), finished(owned.stdin.end())]);
      expect(completion).toMatchObject({ exitCode: 0, timedOut: false });
      expect(stdout).toBe("verified-volume-image\r\n");
      expect(stderr).toBe("");
    } finally { await owned.dispose(); }
  } finally {
    hold.release();
    if (root) rmSync(root, { recursive: true, force: true });
  }
}, TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs * 3);
