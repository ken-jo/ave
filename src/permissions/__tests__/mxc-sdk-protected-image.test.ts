import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { expect, it } from "vitest";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { MxcNativeProcess } from "../mxc-native-process.js";
import { createMxcImageDaclReader } from "../mxc-supervisor-image-dacl.js";
import { holdMxcSupervisorImage, mxcBootDrive } from "../mxc-supervisor-image-hold.js";

it.runIf(process.platform === "win32")("launches a protected system image through the native SDK device path", async () => {
  const { default: ffi } = await import("koffi");
  const kernel = ffi.load("kernel32.dll");
  const session = [0];
  expect(kernel.func("bool __stdcall ProcessIdToSessionId(uint32_t, _Out_ uint32_t *)")(process.pid, session)).toBe(true);
  expect(session[0], "Native containment requires an interactive session").toBeGreaterThan(0);
  const sdk = await import("@microsoft/mxc-sdk/v1");
  const system = windowsSystemRoot();
  const image = realpathSync.native(join(system, "System32", "cmd.exe"));
  const argumentsSuffix = " /d /c echo verified-volume-image";
  const readDacl = createMxcImageDaclReader(ffi, kernel, ffi.load("advapi32.dll"));
  const hold = holdMxcSupervisorImage(kernel, `"${image}"${argumentsSuffix}`, dirname(image), readDacl, mxcBootDrive(kernel));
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
    if (probe.probes.baseContainerApiPresent) {
      expect.soft(probe).toMatchObject({ tier: "base-container", needsDaclAugmentation: false });
    } else {
      expect.soft(probe.tier).toBeUndefined();
      expect.soft(probe.needsDaclAugmentation).toBeUndefined();
      expect.soft(probe.error).toEqual(expect.any(String));
    }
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
