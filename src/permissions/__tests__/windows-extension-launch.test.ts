import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setExtensionStartAsker } from "../extension-start-consent.js";
import { admitWindowsExtensionStart, configureWindowsExtensionDesktop, runWithWindowsExtensionDesktopOwner, startTrustedWindowsExtension, windowsExtensionPlatformCandidate, type WindowsExtensionAdmissionInput } from "../windows-extension-launch.js";

const definition = Object.freeze({ componentId: "fixture" });
const platformCause = { kind: "unsupported-isolation-backend", code: "mxc-base-container-unavailable" } as const;
const optionalLocalStart = {
  definition,
  ownerPresent: true,
  origin: "local-desktop",
  isolation: "optional",
  component: "mcp-stdio",
  confinedAncestor: false,
  liveDeny: false,
  backend: { kind: "unsupported", cause: platformCause, current: true, helperHealthy: true },
} satisfies WindowsExtensionAdmissionInput<unknown, unknown, typeof definition>;

describe("Windows extension start admission", () => {
  it("admits exact host approval for a completed supported incompatibility code", () => {
    expect(admitWindowsExtensionStart(optionalLocalStart)).toEqual({ route: "ordinary-windows", cause: platformCause, definition });
  });

  it.each([
    { isolation: "required" }, { confinedAncestor: true }, { component: "process-kind" }, { component: "worker" },
    { origin: "remote" }, { origin: "headless" }, { origin: "scheduled" }, { origin: "unattended" },
    { ownerPresent: false }, { liveDeny: true },
    { backend: { ...optionalLocalStart.backend, current: false } },
    { backend: { ...optionalLocalStart.backend, helperHealthy: false } },
    { backend: { kind: "refused" } },
  ] as const)("refuses ordinary launch with %j", override => {
    expect(admitWindowsExtensionStart({ ...optionalLocalStart, ...override }).route).toBe("deny");
  });

  it("keeps a proven MXC plan ahead of host approval", () => {
    const plan = Object.freeze({ holder: "fixture" });
    expect(admitWindowsExtensionStart({ ...optionalLocalStart, backend: { kind: "mxc", plan } })).toEqual({ route: "mxc", plan });
  });
});


const runtime = vi.hoisted(() => {
  const account = { isCurrent: () => true };
  return {
    account, container: { isCurrent: () => true }, ready: false, spawn: vi.fn(),
    readiness: "unavailable", releaseRefused: false,
  };
});

vi.mock("../../shared/windows-path-facts.js", async (original) => ({
  ...await original<typeof import("../../shared/windows-path-facts.js")>(),
  readWindowsDacls: () => [{ exists: true, currentUserSid: "S-1-5-21-1000", elevated: false }],
}));
vi.mock("../../main/windows-job-launcher.js", () => ({ resolveWindowsJobLauncher: () => process.execPath }));
vi.mock("../sandbox-capability.js", async (original) => ({
  ...await original<typeof import("../sandbox-capability.js")>(),
  getExtensionBackendPlan: () => runtime.ready ? { selectedBackend: "mxc", readiness: "ready" }
    : { selectedBackend: "none", readiness: runtime.readiness },
  getWindowsSandboxSubstrate: () => ({ mxc: { state: "unavailable", containerBackendAbsent: true } }),
}));
vi.mock("../windows-extension-release-gate.js", async (original) => ({
  ...await original<typeof import("../windows-extension-release-gate.js")>(),
  getMxcReleaseGateState: () => runtime.releaseRefused ? { state: "unavailable", reason: "request-rejected" } : undefined,
}));
vi.mock("../windows-confinement-evidence.js", () => ({
  WINDOWS_BACKEND_EVIDENCE: { account: runtime.account, container: runtime.container },
  refreshWindowsBackendEvidence: () => Promise.resolve(new Map([
    [runtime.account, { state: "absent" }],
    [runtime.container, { state: "absent", platformIncompatibility: "mxc-base-container-unavailable" }],
  ])),
}));
vi.mock("../windows-exact-image-launch.js", () => ({
  captureWindowsLaunchPath: (path: string) => ({ path, volumeSerial: "fixture", fileId: path }),
  startWindowsExactImage: (...args: unknown[]) => runtime.spawn(...args),
}));
vi.mock("../windows-extension-trust.js", async (original) => ({
  ...await original<typeof import("../windows-extension-trust.js")>(),
  WindowsExtensionTrust: class { epoch = 0; revision() { return undefined; } },
  windowsExtensionFingerprintKey: () => Buffer.alloc(32, 7),
  prepareWindowsExtensionTrustStorage: async () => {},
}));

describe.runIf(process.platform === "win32")("ordinary Windows target admission", () => {
  let cwd: string;
  let command: string;
  let signal: AbortController;
  const owner = {};
  const startMxc = vi.fn(async () => "confined");
  const input = () => ({
    kind: "mcp-stdio" as const, componentId: cwd, source: "fixture", generation: "fixture",
    command, args: [], cwd, environment: {}, isolation: "optional" as const,
    assertCurrent: () => {}, signal: signal.signal,
  });
  const begin = (start = input()) => runWithWindowsExtensionDesktopOwner("local", signal.signal,
    () => startTrustedWindowsExtension(start, startMxc));
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "ordinary-windows-start-"));
    command = join(cwd, "target.exe");
    writeFileSync(command, "first image");
    configureWindowsExtensionDesktop({ secrets: async () => ({ read: () => null, write: () => {} }),
      surface: () => owner, policyEpoch: () => "first policy" });
    signal = new AbortController();
    runtime.ready = false;
    runtime.readiness = "unavailable";
    runtime.releaseRefused = false;
    runtime.spawn.mockReset();
    startMxc.mockClear();
    vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "");
  });
  afterEach(() => {
    setExtensionStartAsker(undefined);
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });
  const answer = (response: "yes" | "no", beforeAnswer = () => {}) => {
    setExtensionStartAsker({ ask: async (starts) => {
      beforeAnswer();
      return new Map(starts.map(start => [start.key, response]));
    }, notify: () => {} });
  };

  it.each(["deny", "changed image", "cancelled", "required isolation"] as const)("creates no target for %s", async reason => {
    answer(reason === "deny" ? "no" : "yes", () => {
      if (reason === "changed image") writeFileSync(command, "replacement image");
      if (reason === "cancelled") signal.abort();
    });
    if (reason === "required isolation") vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");
    await expect(begin()).rejects.toThrow();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(startMxc).not.toHaveBeenCalled();
  });

  it("retires ordinary authority when MXC becomes ready during approval", async () => {
    answer("yes", () => { runtime.ready = true; });
    await expect(begin()).resolves.toEqual({ route: "mxc", process: "confined" });
    expect(startMxc).toHaveBeenCalledOnce();
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it.each(["checking", "rejected", "refused record"])("keeps a separate %s refusal ahead of platform absence", async blocker => {
    if (blocker === "refused record") runtime.releaseRefused = true;
    else runtime.readiness = blocker;
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });
    const candidate = windowsExtensionPlatformCandidate();
    await expect(begin()).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
    expect(candidate).toBe(false);
  });

  it("refuses a release record that changes while the desktop card is open", async () => {
    answer("yes", () => { runtime.releaseRefused = true; });
    await expect(begin()).rejects.toThrow();
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it("shows reviewed arguments while masking credential options", async () => {
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });
    await expect(begin({ ...input(), args: ["serve", "--mode=read", "--api-key", "fixture-secret", "--password=another-secret"] })).rejects.toThrow();
    expect(ask).toHaveBeenCalledWith([expect.objectContaining({
      trustedWindows: expect.objectContaining({ argv: ["serve", "--mode=read", "--api-key", "[redacted]", "--password=[redacted]"] }),
    })], expect.anything());
  });

  it("blocks a duplicate and quarantines an unconfirmed job", async () => {
    answer("yes");
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void; assertResume(): void }) => {
      admission.assertCreate();
      admission.assertResume();
      const stream = new PassThrough();
      const exit = Promise.resolve({ kind: "unconfirmed" });
      return { pid: 5, stdin: stream, stdout: stream, stderr: stream, exit, stop: () => exit };
    });
    const first = begin();
    await expect(begin()).rejects.toThrow();
    await expect(first).resolves.toMatchObject({ route: "ordinary-windows" });
    await expect(begin()).rejects.toThrow();
    expect(runtime.spawn).toHaveBeenCalledOnce();
  });
});
