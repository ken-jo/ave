import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { win32 } from "node:path";
import { PassThrough } from "node:stream";
import { vi } from "vitest";
import { mxcRequestDigest, type MxcExtensionStartEvidence, type MxcExtensionStartRecord } from "../../permissions/mxc-extension-protocol.js";
import { mxcHolderCommand } from "../../permissions/mxc-holder-command.js";
import { mxcHeldImageIdentity } from "../../permissions/mxc-held-image-identity.js";
import { pinWindowsPaths } from "../../shared/windows-path-facts.js";
import { windowsCommandLine } from "../../shared/windows-command-line.js";

export const MXC_FIXTURE_BOOTSTRAP = "C:\\Program Files\\Ave\\resources\\windows-job\\x64\\ave-job.exe";

export const MXC_FIXTURE_IMAGE_IDENTITY = `${"0".repeat(47)}1`;

export function mxcFixtureImageIdentity(path: string): string {
  const [row] = pinWindowsPaths([path]);
  if (!row?.volumeSerial || !row.fileId || row.directory !== false) throw new Error("Expected fixture image identity");
  return mxcHeldImageIdentity(row.volumeSerial, row.fileId);
}

/** The fixture only replaces package resolution and hashing. Holder admission still checks the file identity. */
export function mxcHolderBootstrapFixture(path: () => string) {
  return {
    resolveMxcHolderBootstrap: () => ({ path: path(), sha256: "a".repeat(64) }),
    assertMxcBootstrapDigest: () => {},
  };
}

export function mxcFixtureBootstrapPath(resources: string): string {
  return win32.join(resources, "windows-job", "x64", "ave-job.exe");
}

const MXC_START_EVIDENCE: MxcExtensionStartEvidence = {
  installedPayloadVerified: true, baseContainerReady: true, exactRequestAccepted: true,
  uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true,
};
/** What a fake native start's ready frame carries for `request`: contract fields 1-5, all observed. */
export function mxcStartRecord(request: unknown): MxcExtensionStartRecord {
  return { requestDigest: mxcRequestDigest(request as ContainerRequest), evidence: MXC_START_EVIDENCE };
}

export function createMxcNativeProcess() {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let resolve!: (value: { exitCode: number; timedOut: boolean }) => void;
  let reject!: (error: Error) => void;
  const completion = new Promise<{ exitCode: number; timedOut: boolean }>((yes, no) => { resolve = yes; reject = no; });
  const accesses: string[] = [];
  const native = {
    id: 42,
    warnings: [] as string[],
    get standardInput() { accesses.push("stdin"); return stdin; },
    get standardOutput() { accesses.push("stdout"); return stdout; },
    get standardError() { accesses.push("stderr"); return stderr; },
    wait: vi.fn(() => { accesses.push("wait"); return completion; }),
    kill: vi.fn(() => { stdout.end(); stderr.end(); resolve({ exitCode: 1, timedOut: false }); }),
    dispose: vi.fn(),
  };
  return { native, accesses, resolve, reject, stdin, stdout, stderr };
}


export const MXC_FIXTURE_IMAGE_CHAIN = [
  { path: "C:\\runtime", identity: "0".repeat(48) },
  { path: "C:\\runtime\\fixture.exe", identity: MXC_FIXTURE_IMAGE_IDENTITY },
];

export function createMxcExtensionRequest(): ContainerRequest {
  return {
    command: '"C:\\Ave\\runtime.exe" "C:\\Ave\\staging\\entry.js"',
    containment: { type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } },
    workingDirectory: "C:\\Ave\\staging",
    environment: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\Ave\\staging", HOME: "C:\\Ave\\staging", TEMP: "C:\\Ave\\staging", TMP: "C:\\Ave\\staging", ELECTRON_RUN_AS_NODE: "1" },
    inheritDefaultEnvironment: false,
    filesystem: { readwritePaths: ["C:\\Ave\\staging"], readonlyPaths: ["C:\\Ave", "C:\\Windows"], deniedPaths: [], clearPolicyOnExit: true },
    network: { egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" }, runtimeConfig: { networkProxy: "http://127.0.0.1:12345" } },
    ui: { disable: false, clipboard: "none", allowInputInjection: false },
  };
}

export function createMxcHolderRequest(command = "C:\\Ave\\runtime.exe", args: readonly string[] = [], cwd = "C:\\Ave\\staging"): ContainerRequest {
  const request = createMxcExtensionRequest();
  const home = "C:\\Ave\\staging\\home";
  const temp = "C:\\Ave\\staging\\temp";
  const filesystem = request.filesystem;
  if (filesystem?.readonlyPaths === undefined) throw new Error("Expected fixture read-only paths");
  return { ...request, command: mxcHolderCommand(MXC_FIXTURE_BOOTSTRAP, MXC_FIXTURE_IMAGE_IDENTITY, windowsCommandLine(command, args)), workingDirectory: cwd,
    environment: { ...request.environment, HOME: home, LOCALAPPDATA: home, TEMP: temp, TMP: temp, TMPDIR: temp },
    filesystem: { ...filesystem, readonlyPaths: [...filesystem.readonlyPaths, MXC_FIXTURE_BOOTSTRAP] },
  };
}
