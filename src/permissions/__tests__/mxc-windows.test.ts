import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { WIN32_POWERSHELL_UTF8_CONSOLE } from "../../shared/powershell-startup-policy.js";
import { WINDOWS_COMMAND_LINE_LIMIT, WINDOWS_COMMAND_LINE_MARGIN, windowsCommandLineLength } from "../../shared/windows-command-line.js";

import {
  MXC_BASH_UNAVAILABLE_MESSAGE,
  MxcProtectedReadCoverageError,
  buildMxcShellRequest,
  classifyMxcStartProbe,
  detectMxcPrerequisites,
  detectMxcSupport,
  isWindowsPathAtOrUnder,
  mxcRequestArgs,
  parseMxcDryRunOutput,
  parseMxcProbeOutput,
  pinnedWxcExecSha256,
  probeMxcPowerShellStart,
  probeMxcStartWithoutProxy,
  powerShellMxcCommandLine,
  rankMxcFilesystem,
  wxcExecPathFor,
  type DetectMxcSupportDeps,
  type MxcRunResult,
} from "../mxc-windows.js";
import { rankAdmittedMxcLists, rankMxcLists } from "../../__tests__/support/mxc-policy-rows.js";
import { shellPolicyModel } from "../../tools/mxc-shell-launch.js";
import { HOST_CONTAINER_ABSENCE_PROBE } from "../../__tests__/support/mxc-probe-report.js";
import * as gitDiscovery from "../mxc-git-discovery.js";
import { claimMxcWatchedRows } from "../windows-watched-rows.js";

const PROBE_BASE_CONTAINER = JSON.stringify({
  tier: "base-container",
  needsDaclAugmentation: false,
  warnings: [],
  probes: {
    ...HOST_CONTAINER_ABSENCE_PROBE.probes,
    baseContainerApiPresent: true,
    baseContainerSupportsDenyPaths: true,
    baseContainerSupportsIngressHostLoopbackAllow: true,
  },
}, null, 2);
const PROBE_NO_TIER = (apiPresent: boolean, error: unknown = apiPresent
  ? "required path support is unavailable"
  : HOST_CONTAINER_ABSENCE_PROBE.error): string => JSON.stringify({
  ...HOST_CONTAINER_ABSENCE_PROBE,
  probes: { ...HOST_CONTAINER_ABSENCE_PROBE.probes, baseContainerApiPresent: apiPresent },
  error,
});
// What the 1.1.0 launcher prints for a validated request (measured 2026-11-25): no tier line.
const DRY_RUN_PASSED = [
  "SECTION: Request simplified",
  "Script code length: 20",
  "Working directory: D:\\cc-verify\\win-mxc-2026-10-19\\m1\\rw",
  "Script timeout: 1000",
  "Container name: (assigned by the backend)",
  "Runner completed in 0ms",
  "Dry run completed. Result: validation passed",
  "",
].join("\r\n");
// The 1.0.1 launcher also named the tier it selected.
const DRY_RUN_PASSED_WITH_TIER = DRY_RUN_PASSED.replace("Runner completed", "selected isolation tier: base-container\r\nRunner completed");
const DRY_RUN_PROXY_RULE_REJECTED =
  "Request error\r\nConfiguration parse error: runtimeConfig.networkProxy requires network.egress.default='deny' with no direct allow or deny rules\r\n";
// What wxc-exec printed when Windows PowerShell 5.1 started in a container over SSH (session 0, 2026-10-19), and its exit code.
const START_DLL_INIT_FAILED =
  "The target executable exited with STATUS_DLL_INIT_FAILED (0xC0000142). This often means the sandbox is blocking Win32k system calls (UI subsystem access), which is often required to initialize.";
const DRY_RUN_NON_LOOPBACK =
  "Request error\r\nWARNING: filesystem path 'D:\\x\\missing' (in 'readwritePaths') does not exist on the host; the backend may fail at mount time\r\n" +
  "Configuration parse error: runtimeConfig.networkProxy must use localhost, 127.0.0.1, or [::1]\r\n";

describe("parseMxcProbeOutput", () => {
  it("reads the tier from the probe JSON", () => {
    expect(parseMxcProbeOutput(PROBE_BASE_CONTAINER)).toMatchObject({
      tier: "base-container", needsDaclAugmentation: false, probes: { baseContainerApiPresent: true },
    });
  });
  it("reads the error and the host fact a tier-less probe carries", () => {
    expect(parseMxcProbeOutput(PROBE_NO_TIER(false))).toEqual(HOST_CONTAINER_ABSENCE_PROBE);
    expect(parseMxcProbeOutput(PROBE_NO_TIER(true, { code: "malformed_request" }))).toBeUndefined();
  });
  it("returns undefined for output that is not JSON", () => {
    expect(parseMxcProbeOutput("Request error")).toBeUndefined();
    expect(parseMxcProbeOutput("{ not json")).toBeUndefined();
  });
});

describe("parseMxcDryRunOutput", () => {
  it("accepts only a validated request on the base-container tier", () => {
    expect(parseMxcDryRunOutput(0, DRY_RUN_PASSED, "", "base-container")).toEqual({ ok: true });
    expect(parseMxcDryRunOutput(0, DRY_RUN_PASSED_WITH_TIER, "", "base-container")).toEqual({ ok: true });
    expect(parseMxcDryRunOutput(0, DRY_RUN_PASSED_WITH_TIER.replace("base-container", "appcontainer"), "", "base-container")).toEqual({
      ok: false,
      detail: "selected isolation tier: appcontainer",
    });
  });
  it.each([
    [undefined, "probed isolation tier: not reported"],
    ["appcontainer-dacl", "probed isolation tier: appcontainer-dacl"],
    ["base-container-like", "probed isolation tier: base-container-like"],
  ])("refuses a validated request whose probed tier is %s", (probedTier, detail) => {
    expect(parseMxcDryRunOutput(0, DRY_RUN_PASSED, "", probedTier)).toEqual({ ok: false, detail });
    expect(parseMxcDryRunOutput(0, DRY_RUN_PASSED_WITH_TIER, "", probedTier)).toEqual({ ok: false, detail });
  });
  it("refuses exit 0 without the validation result", () => {
    expect(parseMxcDryRunOutput(0, "", "", "base-container")).toEqual({ ok: false, detail: "exit 0" });
  });
  it("keeps the parse error, not the path warnings, as the diagnostic", () => {
    expect(parseMxcDryRunOutput(1, DRY_RUN_PROXY_RULE_REJECTED, "", "base-container")).toEqual({
      ok: false,
      detail: "Configuration parse error: runtimeConfig.networkProxy requires network.egress.default='deny' with no direct allow or deny rules",
    });
    expect(parseMxcDryRunOutput(1, "", DRY_RUN_NON_LOOPBACK, "base-container")).toEqual({
      ok: false,
      detail: "Configuration parse error: runtimeConfig.networkProxy must use localhost, 127.0.0.1, or [::1]",
    });
  });
  it("rejects a non-zero exit even when the text looks successful", () => {
    expect(parseMxcDryRunOutput(2, DRY_RUN_PASSED, "", "base-container")).toMatchObject({ ok: false });
  });
});

function deps(overrides: Partial<DetectMxcSupportDeps> & { runs?: Record<string, MxcRunResult | Error> } = {}): DetectMxcSupportDeps & { calls: string[][] } {
  const calls: string[][] = [];
  const runs: Record<string, MxcRunResult | Error> = {
    "--probe": { code: 0, stdout: PROBE_BASE_CONTAINER, stderr: "" },
    "--dry-run": { code: 0, stdout: DRY_RUN_PASSED, stderr: "" },
    // The real start probe (no --dry-run): PowerShell exits 0.
    "--config-base64": { code: 0, stdout: "", stderr: "" },
    ...overrides.runs,
  };
  return {
    platform: "win32",
    arch: "x64",
    resourcePath: "C:\\Program Files\\Ave\\resources",
    windowsBuild: "10.0.26300",
    exists: () => true,
    sha256: async () => pinnedWxcExecSha256("x64")!,
    probeDirectory: "C:\\Users\\u\\AppData\\Local\\Temp\\ave-mxc-probe-x",
    systemRoot: "C:\\Windows",
    run: async (_file, args) => {
      calls.push([...args]);
      const outcome = runs[args[0]!];
      if (outcome instanceof Error) throw outcome;
      return outcome ?? { code: 1, stdout: "", stderr: "unexpected" };
    },
    ...overrides,
    calls,
  };
}

describe("detectMxcSupport", () => {
  it("is available when the launcher is the pinned build, the request validates and PowerShell starts", async () => {
    const d = deps();
    await expect(detectMxcSupport(d)).resolves.toEqual({ state: "available", windowsBuild: "10.0.26300" });
    expect(d.calls.map((c) => c[0])).toEqual(["--probe", "--dry-run", "--config-base64"]);
    for (const args of d.calls) {
      expect(args).toContain("--config-base64");
      expect(windowsCommandLineLength(wxcExecPathFor(d.resourcePath, d.arch)!, args) + WINDOWS_COMMAND_LINE_MARGIN)
        .toBeLessThan(WINDOWS_COMMAND_LINE_LIMIT);
    }
    // The probe and the dry run judge the same proxy-mode request Ave launches.
    expect(d.calls[0]?.slice(1)).toEqual(d.calls[1]?.slice(1));
    const encoded = d.calls[1]![d.calls[1]!.indexOf("--config-base64") + 1]!;
    const request = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    expect(request).not.toHaveProperty("fallback");
    expect(request.runtimeConfig.networkProxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(request.network).toEqual({ egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" } });
    // The start probe is a real container of the same shape running System32 PowerShell 5.1.
    const start = JSON.parse(Buffer.from(d.calls[2]![1]!, "base64").toString("utf8"));
    expect(start.process.commandLine).toMatch(/^"C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe" .* -EncodedCommand /);
    expect(start.process.inheritDefaultEnv).toBe(false);
    expect(start.runtimeConfig.networkProxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(start.network).toEqual(request.network);
    expect(start.filesystem.readwritePaths).toEqual(["C:\\Users\\u\\AppData\\Local\\Temp\\ave-mxc-probe-x"]);
  });

  it("splits into a boot-path half without the container start and a start half", async () => {
    const boot = deps();
    await expect(detectMxcPrerequisites(boot)).resolves.toEqual({ state: "available", windowsBuild: "10.0.26300" });
    expect(boot.calls.map((c) => c[0])).toEqual(["--probe", "--dry-run"]);
    const later = deps({ runs: { "--config-base64": { code: 0xc0000142, stdout: "", stderr: START_DLL_INIT_FAILED } } });
    await expect(probeMxcPowerShellStart(later)).resolves.toMatchObject({ state: "unavailable", reason: "unverified-session" });
    expect(later.calls.map((c) => c[0])).toEqual(["--config-base64"]);
  });

  it("refuses a launcher that is not the pinned build before running it", async () => {
    const d = deps({ sha256: async () => "0".repeat(64) });
    await expect(detectMxcSupport(d)).resolves.toMatchObject({ state: "unavailable", reason: "launcher-mismatch" });
    expect(d.calls).toEqual([]);
  });

  it("does not claim MXC when PowerShell cannot initialize in this session", async () => {
    const d = deps({ runs: { "--config-base64": { code: 0xc0000142, stdout: "", stderr: START_DLL_INIT_FAILED } } });
    await expect(detectMxcSupport(d)).resolves.toMatchObject({ state: "unavailable", reason: "unverified-session" });
  });

  it.each([
    [{ platform: "darwin" as const }, "not-windows"],
    [{ arch: "ia32" }, "unsupported-arch"],
    [{ exists: () => false }, "binary-missing"],
    [{ runs: { "--probe": { code: 1, stdout: "", stderr: "boom" } } }, "probe-failed"],
    [{ runs: { "--probe": new Error("spawn EACCES") } }, "probe-failed"],
    [{ runs: { "--probe": { code: 1, stdout: PROBE_BASE_CONTAINER, stderr: "" } } }, "probe-failed"],
    [{ runs: { "--probe": { code: 0, stdout: PROBE_BASE_CONTAINER.replace("base-container", "appcontainer-dacl"), stderr: "" } } }, "probe-failed"],
    [{ runs: { "--probe": { code: 0, stdout: PROBE_BASE_CONTAINER.replace("base-container", "future-container"), stderr: "" } } }, "probe-failed"],
    [{ runs: { "--probe": { code: 0, stdout: PROBE_BASE_CONTAINER.replace('"tier": "base-container",', ""), stderr: "" } } }, "probe-failed"],
    [{ runs: { "--probe": { code: 0, stdout: PROBE_BASE_CONTAINER.replace('"needsDaclAugmentation": false', '"needsDaclAugmentation": true'), stderr: "" } } }, "probe-failed"],
    [{ runs: { "--probe": { code: 0, stdout: PROBE_BASE_CONTAINER.replace('"needsDaclAugmentation": false,', ""), stderr: "" } } }, "probe-failed"],
    [{ runs: { "--probe": { code: 0, stdout: PROBE_NO_TIER(false), stderr: "" } } }, "container-unavailable"],
    [{ runs: { "--probe": { code: 1, stdout: "", stderr: DRY_RUN_NON_LOOPBACK } } }, "request-rejected"],
    [{ runs: { "--dry-run": { code: 0, stdout: "", stderr: "" } } }, "request-rejected"],
    [{ runs: { "--dry-run": { code: 0, stdout: DRY_RUN_PASSED_WITH_TIER.replace("base-container", "appcontainer"), stderr: "" } } }, "request-rejected"],
    [{ runs: { "--dry-run": { code: 1, stdout: DRY_RUN_PROXY_RULE_REJECTED, stderr: "" } } }, "request-rejected"],
    [{ runs: { "--config-base64": { code: 1, stdout: "", stderr: "Access is denied." } } }, "powershell-start-failed"],
    [{ runs: { "--config-base64": new Error("spawn timeout") } }, "powershell-start-failed"],
    [{ sha256: async () => { throw new Error("EACCES"); } }, "probe-failed"],
  ])("reports %o as %s, never as available", async (override, reason) => {
    await expect(detectMxcSupport(deps(override))).resolves.toMatchObject({ state: "unavailable", reason });
  });

  it.each([[0, false], [1, false], [2, false], [0, true]] as const)("reports an unserved request with the probe's error and container API fact (exit %i, API %s)", async (code, apiPresent) => {
    const d = deps({ runs: { "--probe": { code, stdout: PROBE_NO_TIER(apiPresent), stderr: "" } } });
    await expect(detectMxcPrerequisites(d)).resolves.toStrictEqual({
      state: "unavailable", reason: "container-unavailable", windowsBuild: "10.0.26300",
      detail: `${apiPresent ? "required path support is unavailable" : HOST_CONTAINER_ABSENCE_PROBE.error} (container API ${String(apiPresent)})`,
      baseContainerApiPresent: apiPresent,
      ...((code === 0 || code === 1) && !apiPresent ? {
        containerBackendAbsent: true,
        platformIncompatibility: "mxc-base-container-unavailable",
      } : {}),
    });
    expect(d.calls.map((c) => c[0])).toEqual(["--probe"]);
  });

  it.each([
    ["unknown API fact", JSON.stringify({ error: "unserved", probes: {} }), ""],
    ["malformed tier", JSON.stringify({ tier: null, error: "unserved", probes: { baseContainerApiPresent: false } }), ""],
    ["contradictory host facts", PROBE_NO_TIER(false).replace('"baseContainerSupportsDenyPaths":false', '"baseContainerSupportsDenyPaths":true'), ""],
    ["contradictory request result", JSON.stringify({ needsDaclAugmentation: true, error: "unserved", probes: { baseContainerApiPresent: false } }), ""],
    ["stderr error", PROBE_NO_TIER(false), "probe could not complete"],
    ["empty error", PROBE_NO_TIER(false, ""), ""],
  ])("does not attest container absence with %s", async (_name, stdout, stderr) => {
    const d = deps({ runs: { "--probe": { code: 0, stdout, stderr } } });
    await expect(detectMxcPrerequisites(d)).resolves.not.toHaveProperty("containerBackendAbsent");
  });

  it.each([
    ["a duplicate API fact", '"baseContainerApiPresent":false', '"baseContainerApiPresent":true,"baseContainerApiPresent":false'],
    ["a duplicate nested capability", '"canBlockClipboardRead":false', '"canBlockClipboardRead":true,"canBlockClipboardRead":false'],
    ["an escaped duplicate member", '"canBlockClipboardRead":false', '"canBlockClipboard\\u0052ead":true,"canBlockClipboardRead":false'],
    ["a duplicate top-level member", '"warnings":[]', '"warnings":["conflict"],"warnings":[]'],
  ])("rejects raw probe JSON with %s before using its host facts", async (_label, member, duplicate) => {
    const stdout = PROBE_NO_TIER(false).replace(member, duplicate);
    const d = deps({ runs: { "--probe": { code: 0, stdout, stderr: "" } } });
    await expect(detectMxcPrerequisites(d)).resolves.toStrictEqual({
      state: "unavailable", reason: "probe-failed", windowsBuild: "10.0.26300", detail: "--probe exit 0",
    });
    expect(d.calls.map((c) => c[0])).toEqual(["--probe"]);
  });

  it.each([
    ["no error string", PROBE_NO_TIER(false, { code: "malformed_request" })],
    ["no host facts or error string", JSON.stringify({ error: { code: "malformed_request", message: "failed to load probe config" } })],
    ["a legacy tier name", PROBE_BASE_CONTAINER.replace("base-container", "appcontainer-dacl").replace('"baseContainerApiPresent": true', '"baseContainerApiPresent": false')],
    ["a container that needs DACL changes", PROBE_BASE_CONTAINER.replace('"needsDaclAugmentation": false', '"needsDaclAugmentation": true')],
  ])("reads a probe with %s as an unrecognised answer, with no host fact to excuse it", async (_name, stdout) => {
    const d = deps({ runs: { "--probe": { code: 0, stdout, stderr: "" } } });
    const result = await detectMxcPrerequisites(d);
    expect(result).toMatchObject({ state: "unavailable", reason: "probe-failed" });
    expect(result).not.toHaveProperty("baseContainerApiPresent");
    expect(d.calls.map((c) => c[0])).toEqual(["--probe"]);
  });
});

describe("probeMxcPowerShellStart off Windows", () => {
  it.each([
    { outcome: { code: 1, stdout: "\n  first output line \r\nsecond line", stderr: "stderr line" }, reason: "powershell-start-failed", detail: "first output line" },
    { outcome: { code: 7, stdout: " ", stderr: "\r\n" }, reason: "powershell-start-failed", detail: "exit 7" },
    { outcome: { code: 1, stdout: "first output line", stderr: "prefix_STATUS_DLL_INIT_FAILED_suffix" }, reason: "unverified-session", detail: "first output line" },
    { outcome: new Error("launcher denied the request"), reason: "powershell-start-failed", detail: "launcher denied the request" },
  ])("preserves the plain probe result ($reason, $detail)", async ({ outcome, reason, detail }) => {
    const d = deps({ platform: "darwin", runs: { "--config-base64": outcome } });
    await expect(probeMxcPowerShellStart(d)).resolves.toEqual({
      state: "unavailable",
      windowsBuild: d.windowsBuild,
      reason,
      detail,
    });
  });

  it("propagates a plain start request construction failure", async () => {
    const d = deps({ platform: "darwin", systemRoot: "" });
    await expect(probeMxcPowerShellStart(d)).rejects.toThrow("Windows system root is missing or is not an absolute local path");
    expect(d.calls).toEqual([]);
  });
});

it("reports an allowlisted detail for a plain start request construction failure on Windows", async () => {
  const d = deps({ platform: "win32", systemRoot: "" });
  await expect(probeMxcPowerShellStart(d)).resolves.toEqual({
    state: "unavailable", windowsBuild: d.windowsBuild, reason: "powershell-start-failed", detail: "launch-rejected",
  });
  expect(d.calls).toEqual([]);
});

describe("classifyMxcStartProbe", () => {
  it("treats exit 0 as a start and a UI-subsystem init failure as an unverified session", () => {
    expect(classifyMxcStartProbe(0, "", "")).toEqual({ ok: true });
    expect(classifyMxcStartProbe(3221225794, "", "")).toMatchObject({ ok: false, reason: "unverified-session" });
    expect(classifyMxcStartProbe(3221225794 | 0, "", "")).toMatchObject({ ok: false, reason: "unverified-session" });
    expect(classifyMxcStartProbe(-1, START_DLL_INIT_FAILED, "")).toMatchObject({ ok: false, reason: "unverified-session" });
    expect(classifyMxcStartProbe(1, "", "Access is denied.")).toEqual({ ok: false, reason: "powershell-start-failed", detail: "nonzero-exit" });
    expect(classifyMxcStartProbe(1, "", "prefix_STATUS_DLL_INIT_FAILED_suffix")).toEqual({ ok: false, reason: "powershell-start-failed", detail: "nonzero-exit" });
    expect(classifyMxcStartProbe(1, "Launcher output", "BaseContainer job-object setup failed (5)")).toEqual({
      ok: false, reason: "powershell-start-failed", detail: "base-container-start-failed",
    });
  });
});

describe("pinnedWxcExecSha256", () => {
  it("pins the two shipped architectures and nothing else", () => {
    expect(pinnedWxcExecSha256("x64")).toMatch(/^[0-9a-f]{64}$/);
    expect(pinnedWxcExecSha256("arm64")).toMatch(/^[0-9a-f]{64}$/);
    expect(pinnedWxcExecSha256("ia32")).toBeUndefined();
  });
});

describe("wxcExecPathFor", () => {
  it("resolves the per-arch binary under resources/mxc", () => {
    expect(wxcExecPathFor("C:\\R", "x64")).toBe("C:\\R\\mxc\\x64\\wxc-exec.exe");
    expect(wxcExecPathFor("C:\\R", "arm64")).toBe("C:\\R\\mxc\\arm64\\wxc-exec.exe");
    expect(wxcExecPathFor("C:\\R", "ia32")).toBeUndefined();
  });
});

describe("isWindowsPathAtOrUnder", () => {
  it("compares case-insensitively on component boundaries", () => {
    expect(isWindowsPathAtOrUnder("C:\\Work\\Repo\\src", "c:\\work\\repo")).toBe(true);
    expect(isWindowsPathAtOrUnder("C:\\Work\\Repo", "C:\\Work\\Repo\\")).toBe(true);
    expect(isWindowsPathAtOrUnder("C:\\Work\\Repository", "C:\\Work\\Repo")).toBe(false);
    expect(isWindowsPathAtOrUnder("D:\\x", "C:\\")).toBe(false);
    expect(isWindowsPathAtOrUnder("C:\\x", "C:\\")).toBe(true);
  });
});

describe("rankMxcFilesystem", () => {
  beforeEach(() => setLocale("en"));
  it.runIf(process.platform === "win32")("ranks the local marker and denies the ancestor with or without read scanning", () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "ave-scan-discovery-")));
    const supported = vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    try {
      const project = join(parent, "project");
      const marker = join(project, ".git");
      const ancestor = join(parent, ".git");
      const protectedFile = join(project, ".env");
      mkdirSync(project);
      writeFileSync(protectedFile, "fixture");
      const model = shellPolicyModel({
        allowWrite: [project, parent], allowRead: [], denyRead: [], denyWrite: [marker], protectedFloor: [],
      });
      const scope = { project, cwd: project, vacantWriteDenies: [marker], independentWriteDenies: [] };
      const scan = { deadline: Number.POSITIVE_INFINITY, requiredPaths: [project] };
      const ordinary = rankMxcFilesystem(model, undefined, scope);
      const scanned = rankMxcFilesystem(model, undefined, scope, scan);
      expect(scanned.readwrite).toContain(project);
      expect(scanned.readonly).toContain(marker);
      expect(scanned.readonly).not.toContain(ancestor);
      expect(scanned.denied).toContain(ancestor);
      expect(scanned.watched).toHaveLength(2);
      expect(scanned.watched).toEqual(ordinary.watched);
      expect(scanned.denied).toContain(protectedFile);

      mkdirSync(ancestor);
      const existing = rankMxcFilesystem(model, undefined, scope, scan);
      expect(existing.denied).toContain(ancestor);
      expect(existing.watched?.some(row => row.path === ancestor)).toBe(false);
    } finally {
      supported.mockRestore();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("completes a protected read scan beside an absent config.worktree", () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const project = realpathSync(mkdtempSync(join(tmpdir(), "ave-scan-held-")));
    const supported = vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    try {
      // Outside a folder named .git, which the scan denies as a whole.
      const store = join(project, "store");
      const file = join(store, "config.worktree");
      mkdirSync(store);
      const model = shellPolicyModel({ allowWrite: [project], allowRead: [], denyRead: [], denyWrite: [file], ownWorktreeConfigs: [file], protectedFloor: [] });
      const scan = { deadline: Number.POSITIVE_INFINITY };
      const scanned = rankMxcFilesystem(model, undefined, scan);
      expect(scanned).toEqual(rankMxcFilesystem(model));
      expect(scanned.readonly).toEqual([file]);
      // The name appears after the scan: the watch refuses the start.
      const rows = scanned.watched ?? [];
      expect(rows.map(row => row.path)).toEqual([file]);
      writeFileSync(file, "fixture");
      expect(() => claimMxcWatchedRows(rows, { commandId: "scan-held" }).start()).toThrow(file);
      rmSync(file);
      const marker = join(project, ".git");
      mkdirSync(marker);
      const local = shellPolicyModel({ allowWrite: [project], allowRead: [], denyRead: [], denyWrite: [join(marker, "config.worktree")],
        ownWorktreeConfigs: [join(marker, "config.worktree")], protectedFloor: [] });
      expect(rankMxcFilesystem(local, undefined, scan)).toEqual({ readwrite: [project], readonly: [], denied: [marker] });
    } finally {
      supported.mockRestore();
      rmSync(project, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("watches a vacant enclosing marker beneath a protected ancestor", () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-scan-denied-discovery-")));
    const supported = vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    try {
      const parent = join(directory, ".vscode");
      const project = join(parent, "project");
      const ancestor = join(parent, ".git");
      mkdirSync(project, { recursive: true });
      const model = shellPolicyModel({ allowWrite: [directory, project], allowRead: [], denyRead: [], denyWrite: [], protectedFloor: [] });
      const scope = { project, cwd: project, vacantWriteDenies: [], independentWriteDenies: [] };
      const scan = { deadline: Number.POSITIVE_INFINITY };
      const ordinary = rankMxcFilesystem(model, undefined, scope);
      const scanned = rankMxcFilesystem(model, undefined, scope, scan);
      expect(scanned.readwrite).toEqual([directory]);
      expect(scanned.denied).toContain(parent);
      expect(scanned.readonly).not.toContain(ancestor);
      expect(scanned.watched).toContainEqual(expect.objectContaining({ path: ancestor, anchor: parent }));
      expect(scanned.watched).toEqual(ordinary.watched);
      expect(() => rankMxcFilesystem(model, undefined, scope, { ...scan, requiredPaths: [project] }))
        .toThrow("Protected read deny covers a required launch path");
    } finally {
      supported.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("refuses when a protected read deny covers a required home grant", () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-required-home-")));
    try {
      const home = join(directory, ".ave", "issued-home");
      mkdirSync(home, { recursive: true });
      const model = shellPolicyModel({
        allowWrite: [home], allowRead: [], denyRead: [], denyWrite: [], protectedFloor: [],
      });
      expect(rankMxcFilesystem(model).readwrite).toEqual([home]);
      expect(() => rankMxcFilesystem(model, undefined, {
        deadline: Number.POSITIVE_INFINITY, requiredPaths: [home],
      })).toThrow(MxcProtectedReadCoverageError);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("refuses when a protected read deny covers an ancestor of the required cwd", () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-required-cwd-")));
    try {
      const project = join(directory, "project");
      const cwd = join(project, ".ssh", "sub");
      mkdirSync(cwd, { recursive: true });
      const model = shellPolicyModel({
        allowWrite: [], allowRead: [project], denyRead: [], denyWrite: [], protectedFloor: [],
      });
      expect(rankMxcFilesystem(model).readonly).toEqual([project]);
      const scan = { deadline: Number.POSITIVE_INFINITY };
      expect(rankMxcFilesystem(model, undefined, scan).denied).toContain(join(project, ".ssh"));
      expect(() => rankMxcFilesystem(model, undefined, {
        ...scan, requiredPaths: [cwd],
      })).toThrow(MxcProtectedReadCoverageError);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("keeps a required cwd grant in the managed workspace", () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-required-workspace-")));
    try {
      const home = join(directory, ".ave");
      const cwd = join(home, "workspace", "project");
      mkdirSync(cwd, { recursive: true });
      vi.stubEnv("AVE_HOME", home);
      const model = shellPolicyModel({
        allowWrite: [], allowRead: [cwd], denyRead: [], denyWrite: [], protectedFloor: [],
      });
      expect(rankMxcFilesystem(model, undefined, {
        deadline: Number.POSITIVE_INFINITY, requiredPaths: [cwd],
      }).readonly).toEqual([cwd]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const home = "C:\\Users\\u";
  const repo = "C:\\Users\\u\\src\\repo";
  const sandboxHome = "C:\\Users\\u\\AppData\\Roaming\\Ave\\sandbox-homes\\h1";
  const exists = (path: string): boolean => !path.toLowerCase().includes("missing");

  it("maps grants, keeps a credential path inside the workspace denied, and omits ancestor denies", () => {
    const grants = rankMxcLists({
      allowWrite: [repo, sandboxHome],
      allowRead: [repo, "C:\\Program Files\\Git"],
      denyRead: [home, "C:\\Users\\u\\AppData\\Roaming\\Ave\\sandbox-homes", `${repo}\\.env`],
      denyWrite: [`${repo}\\.git\\hooks`, `${repo}\\.missing-rc`],
      protectedFloor: ["C:\\Users\\u\\.ssh", `${repo}\\.aws`],
    }, exists);
    expect(grants.readwrite).toEqual([repo, sandboxHome]);
    // The read grant equal to a write grant is not repeated as read-only.
    expect(grants.readonly).toEqual(["C:\\Program Files\\Git", `${repo}\\.git\\hooks`]);
    // HOME and the sandbox-homes root are ancestors of grants: omitted.
    expect(grants.denied).toEqual([`${repo}\\.missing-rc`, `${repo}\\.env`, `${repo}\\.aws`]);
  });

  it("drops a grant beneath the protected floor and demotes a write grant beneath a write deny", () => {
    const grants = rankMxcLists({
      allowWrite: ["C:\\Users\\u\\.ssh\\work", "C:\\Users\\u\\.config\\fish"],
      allowRead: ["C:\\Users\\u\\.ssh"],
      denyRead: [],
      denyWrite: ["C:\\Users\\u\\.config"],
      protectedFloor: ["C:\\Users\\u\\.ssh"],
    }, exists);
    expect(grants).toEqual({ readwrite: [], readonly: ["C:\\Users\\u\\.config\\fish"], denied: [] });
  });

  it.runIf(process.platform === "win32")("keeps an admitted read pierce with its nested denies", () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const userData = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-read-pierce-")));
    try {
      const protectedRoot = join(userData, "protected");
      const certs = join(protectedRoot, "certs");
      const nestedDeny = join(certs, "private");
      const deeperGrant = join(nestedDeny, "deeper");
      const mask = join(userData, "namespace");
      const owned = join(mask, "owned");
      mkdirSync(deeperGrant, { recursive: true });
      mkdirSync(owned, { recursive: true });
      const policy = {
        allowWrite: [userData],
        allowRead: [certs, deeperGrant, owned],
        denyRead: [mask],
        denyWrite: [],
        protectedFloor: [protectedRoot, certs, nestedDeny],
        floorPierces: [certs],
      };
      const grants = rankAdmittedMxcLists(policy);
      expect(grants.readonly.toSorted()).toEqual([certs, owned].toSorted());
      expect(grants.denied.toSorted()).toEqual([protectedRoot, nestedDeny, mask].toSorted());
      // The user's own deny of the pierced path wins: the launch is refused and names that rule.
      expect(() => rankAdmittedMxcLists({ ...policy, userDenyRead: [certs] })).toThrow(`Your read deny ${certs} covers ${certs}`);
      expect(() => rankAdmittedMxcLists({ ...policy, userDenyRead: [protectedRoot] })).toThrow(`Your read deny ${protectedRoot} covers ${certs}`);
      expect(() => rankAdmittedMxcLists({ ...policy, userDenyRead: [join(protectedRoot, "cert*")] }))
        .toThrow(`Your read deny ${join(protectedRoot, "cert*")} covers ${certs}`);
      // A pattern over the pierce's whole contents covers it; one naming some files beneath keeps the pierce and denies its matches.
      expect(() => rankAdmittedMxcLists({ ...policy, userDenyRead: [join(certs, "**")] }))
        .toThrow(`Your read deny ${join(certs, "**")} covers ${certs}`);
      const key = join(certs, "a.key");
      writeFileSync(key, "");
      const keys = rankAdmittedMxcLists({ ...policy, userDenyRead: [join(certs, "*.key")] });
      expect(keys.readonly.toSorted()).toEqual([certs, owned].toSorted());
      expect(keys.denied).toContain(key);
      // A user deny beneath the pierce stays a deny, and one elsewhere drops the grant beneath it.
      const beneath = rankAdmittedMxcLists({ ...policy, userDenyRead: [nestedDeny, mask] });
      expect(beneath.readonly).toEqual([certs]);
      expect(beneath.denied.toSorted()).toEqual([protectedRoot, nestedDeny, mask].toSorted());
    } finally {
      rmSync(userData, { recursive: true, force: true });
    }
  });

  it("denies a write-floor row whose nearest rule is a read deny instead of granting it read-only beneath that deny", () => {
    // An Ave home relocated inside the writable project: its root is read-denied, and the write floor names rows inside it. A read-only
    // grant on such a row would be more specific than the home's deny and re-open it, so the row is denied with the home instead.
    const project = "C:\\Users\\u\\work";
    const aveHomeRoot = `${project}\\ave`;
    const hooks = `${project}\\.git\\hooks`;
    const grants = rankMxcLists({
      allowWrite: [project],
      allowRead: [project],
      denyRead: [`${aveHomeRoot}\\`, `${aveHomeRoot}\\secrets\\`, `${aveHomeRoot}\\browser-downloads\\`],
      denyWrite: [`${aveHomeRoot}\\secrets\\`, `${aveHomeRoot}\\browser-downloads\\`, hooks],
      protectedFloor: [`${aveHomeRoot}\\secrets\\`, `${aveHomeRoot}\\browser-downloads\\`],
    }, exists);
    expect(grants.readwrite).toEqual([project]);
    // A write-floor row the project may still read stays read-only.
    expect(grants.readonly).toEqual([hooks]);
    expect(grants.denied).toEqual([aveHomeRoot]);
  });

  it("keeps a write-floor row read-only where a grant more specific than the covering read deny re-opens it", () => {
    const project = "C:\\Users\\u\\work";
    const aveHomeRoot = `${project}\\ave`;
    const own = `${aveHomeRoot}\\workspace\\repo`;
    const grants = rankMxcLists({
      allowWrite: [project, own],
      allowRead: [],
      denyRead: [`${aveHomeRoot}\\`],
      denyWrite: [`${own}\\.git\\hooks`],
      protectedFloor: [],
    }, exists);
    expect(grants.readonly).toEqual([`${own}\\.git\\hooks`]);
    expect(grants.denied).toEqual([aveHomeRoot]);
  });

  it("drops grants that do not exist and de-duplicates case variants", () => {
    const grants = rankMxcLists({
      allowWrite: [repo, repo.toUpperCase(), "C:\\missing-dir"],
      allowRead: [],
      denyRead: [],
      denyWrite: [],
      protectedFloor: [],
    }, exists);
    expect(grants.readwrite).toEqual([repo]);
  });
});

describe("probeMxcStartWithoutProxy", () => {
  it("starts PowerShell once, in a container that asks for no network", async () => {
    const d = deps();
    await expect(probeMxcStartWithoutProxy(d)).resolves.toEqual({ state: "available", windowsBuild: "10.0.26300" });
    expect(d.calls.map(args => args[0])).toEqual(["--config-base64"]);
    const request = JSON.parse(Buffer.from(d.calls[0]?.[1] ?? "", "base64").toString("utf8"));
    expect(request.network).toEqual({ egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } });
    expect(Object.keys(request)).not.toContain("runtimeConfig");
  });

  it("reports the launcher's refusal as the shell's own start check does", async () => {
    const d = deps({ runs: { "--config-base64": { code: 0xc0000142, stdout: "", stderr: START_DLL_INIT_FAILED } } });
    await expect(probeMxcStartWithoutProxy(d)).resolves.toMatchObject({ state: "unavailable", reason: "unverified-session" });
  });
});

describe("buildMxcShellRequest", () => {
  const base = {
    commandLine: "cmd.exe /d /c echo hi",
    cwd: "C:\\work\\repo",
    grants: { readwrite: ["C:\\work\\repo"], readonly: [], denied: ["C:\\work\\repo\\.env"] },
    env: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", PATH: "C:\\Windows\\System32", HTTP_PROXY: "http://evil:1", no_proxy: "*" },
    proxyUrl: "http://127.0.0.1:5882",
    timeoutMs: 120_000,
  };

  it("pins every security-relevant field", () => {
    const request = buildMxcShellRequest(base);
    expect(`${JSON.stringify(request, null, 2)}\n`)
      .toBe(readFileSync(new URL("./fixtures/windows-shell-request.json", import.meta.url), "utf8"));
    expect(request).toEqual({
      version: "1.0.0",
      containment: "processcontainer",
      process: {
        commandLine: "cmd.exe /d /c echo hi",
        cwd: "C:\\work\\repo",
        env: ["SYSTEMROOT=C:\\Windows", "LOCALAPPDATA=C:\\Users\\u\\AppData\\Local", "PATH=C:\\Windows\\System32"],
        inheritDefaultEnv: false,
        timeout: 120_000,
      },
      filesystem: { readwritePaths: ["C:\\work\\repo"], readonlyPaths: [], deniedPaths: ["C:\\work\\repo\\.env"] },
      network: { egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" } },
      runtimeConfig: { networkProxy: "http://127.0.0.1:5882" },
      ui: { disable: false, clipboard: "none", injection: false },
    });
  });

  it("asks for no network at all without a proxy and changes nothing else", () => {
    const { runtimeConfig, network, ...rest } = buildMxcShellRequest(base);
    expect({ runtimeConfig, network }).toMatchObject({ runtimeConfig: { networkProxy: base.proxyUrl } });
    expect(buildMxcShellRequest({ ...base, proxyUrl: undefined })).toEqual({
      ...rest, network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
    });
  });

  it("refuses a proxy that is not this host's loopback, a cwd outside the grants, and an env MXC would reject", () => {
    expect(() => buildMxcShellRequest({ ...base, proxyUrl: "http://10.0.0.1:8080" })).toThrow(/127\.0\.0\.1/);
    expect(() => buildMxcShellRequest({ ...base, proxyUrl: "http://user:pw@127.0.0.1:1" })).toThrow();
    expect(() => buildMxcShellRequest({ ...base, cwd: "C:\\elsewhere" })).toThrow(/working directory/);
    expect(() => buildMxcShellRequest({ ...base, env: { SYSTEMROOT: "C:\\Windows" } })).toThrow(/LOCALAPPDATA/);
  });

  it("round-trips through the base64 argument", () => {
    const request = buildMxcShellRequest(base);
    const [flag, value] = mxcRequestArgs(request, "C:\\Ave\\wxc-exec.exe");
    expect(flag).toBe("--config-base64");
    expect(JSON.parse(Buffer.from(value!, "base64").toString("utf8"))).toEqual(request);
  });
});

describe("powerShellMxcCommandLine", () => {
  it.each([
    ["C:\\example\\alice's [work]", "C:\\example\\alice's [work]"],
    ["C:/example/alice's [work]", "C:\\example\\alice's [work]"],
    ["/tmp/ave-test/alice's [work]", "\\tmp\\ave-test\\alice's [work]"],
  ])("runs System32 Windows PowerShell with the command and cwd %s encoded", (cwd, windowsCwd) => {
    const command = "Write-Output \"a b\"; echo 'x'";
    const line = powerShellMxcCommandLine("C:\\Windows", command, cwd);
    expect(line.startsWith('"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -EncodedCommand ')).toBe(true);
    const encoded = line.split(" ").at(-1)!;
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    const encodedCwd = Buffer.from(windowsCwd, "utf16le").toString("base64");
    expect(script).toContain(`[System.Convert]::FromBase64String('${encodedCwd}')`);
    expect(script.endsWith(`\n${command}`)).toBe(true);
    expect(script.startsWith(WIN32_POWERSHELL_UTF8_CONSOLE)).toBe(true);
    expect(line).not.toContain("pwsh");
  });
});

describe("MXC_BASH_UNAVAILABLE_MESSAGE", () => {
  it("directs an incompatible container request to the isolated shell", () => {
    expect(MXC_BASH_UNAVAILABLE_MESSAGE).toContain("PowerShell tool");
    expect(MXC_BASH_UNAVAILABLE_MESSAGE).not.toContain("executionMode");
  });
});
