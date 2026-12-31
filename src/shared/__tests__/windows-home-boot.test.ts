import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as service from "../../main/windows-paths/query-core.js";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";
import { isWindowsPathKindHelperUnavailable } from "../windows-paths/path-kind-errors.js";

vi.mock("../../main/windows-paths/path-kind-launcher.js", () => ({
  withWindowsPathKindHelper: (launch: (path: string) => unknown) => launch("fixture-helper"),
}));
vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawnSync: vi.fn(),
}));

// Scope the simulated host check to the protocol reader's import. The suite
// setup must keep the real native module so its tripwire can guard other calls.
vi.doMock("../windows-native-host.js", async original => ({
  ...await original<typeof import("../windows-native-host.js")>(),
  assertWindowsNativeHost: () => undefined,
}));
const { recoverWindowsConfigurationMarker, runWindowsHomeBoot } = await import("../windows-home-boot.js");
vi.doUnmock("../windows-native-host.js");

const FIXTURE_PATH = "C:\\fixture\\home";
const SITES = [
  [{ operation: "create-private-directory" }, "verified"],
  [{ operation: "recover-configuration-marker" }, "uncommitted"],
  [{ operation: "acknowledge-home-repair", name: "config" }, "acknowledged"],
  [{ operation: "upgrade-legacy-directory", elevated: false }, "upgraded"],
] as const;

function result(stdout: Buffer | string, overrides?: Partial<SpawnSyncReturns<Buffer<ArrayBuffer>>>): SpawnSyncReturns<Buffer<ArrayBuffer>> {
  return { stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), output: [], pid: 1, status: 0, signal: null, ...overrides };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it.each(["committed", "uncommitted", "lost owner", "malformed", "transport loss"])(
  "keeps only post-lock marker recovery on the selected core: %s", async outcome => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    const operation = "recover-configuration-marker";
    const frame = (code: string) => result(`${JSON.stringify({ version: 1, operation, rows: [code, "complete"] })}\r\n`);
    let owned = true;
    const current = () => { if (!owned) throw new Error("Owner lost"); };
    const recoverConfigurationMarker = vi.fn(async (_input: string, verify: () => void, _timeout: number) => {
      verify();
      if (outcome === "lost owner") owned = false;
      if (outcome === "transport loss") throw new Error("Core lost");
      return frame(outcome === "lost owner" ? "committed" : outcome).stdout;
    });
    const owner = new service.WindowsQueryCore("unused", "");
    const selected = vi.spyOn(service, "windowsQueryCore").mockReturnValue(Object.assign(owner, { recoverConfigurationMarker }));
    try {
      vi.mocked(spawnSync).mockReturnValue(frame("uncommitted"));
      expect(runWindowsHomeBoot(FIXTURE_PATH, { operation }, ["uncommitted"])).toBe("uncommitted");
      expect(recoverConfigurationMarker).not.toHaveBeenCalled();
      const pending = recoverWindowsConfigurationMarker(FIXTURE_PATH, current);
      if (outcome === "committed" || outcome === "uncommitted") await expect(pending).resolves.toBe(outcome);
      else if (outcome === "lost owner") await expect(pending).rejects.toThrow("Owner lost");
      else await expect(pending).rejects.toThrow("verified result");
      expect(recoverConfigurationMarker).toHaveBeenCalledOnce();
      expect(recoverConfigurationMarker).toHaveBeenCalledWith(JSON.stringify({
        version: 1, operation, path: Buffer.from(FIXTURE_PATH, "utf16le").toString("hex"),
      }), current, TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
      expect(spawnSync).toHaveBeenCalledOnce();
    } finally { selected.mockRestore(); }
  });

describe.each(SITES)("Windows home boot request %j", (request, success) => {
  const frame = (rows: string[]) => `${JSON.stringify({ version: 1, operation: request.operation, rows })}\r\n`;
  const invoke = () => runWindowsHomeBoot(FIXTURE_PATH, request, [success]);
  const faults = [
    ["launch", result("", { error: Object.assign(new Error("Launch failed"), { code: "ENOENT" }), status: null })],
    ["timeout", result(frame([success, "complete"]), { error: Object.assign(new Error("Timed out"), { code: "ETIMEDOUT" }) })],
    ["exit", result(frame([success, "complete"]), { status: 2 })],
    ["signal", result(frame([success, "complete"]), { signal: "SIGTERM", status: null })],
    ["UTF-8", result(Buffer.from([0xff]))],
    ["empty output", result("")],
    ["incomplete framing", result(frame([success, "complete"]).slice(0, -2))],
    ["LF framing", result(`${frame([success, "complete"]).slice(0, -2)}\n`)],
    ["missing completion", result(frame([success]))],
    ["duplicate results", result(frame([success, success, "complete"]))],
    ["out-of-order rows", result(frame(["complete", success]))],
    ["wrong operation", result(frame([success, "complete"]).replace(request.operation, "another-operation"))],
    ["unknown result", result(frame(["unknown", "complete"]))],
    ["second frame", result(frame([success, "complete"]).repeat(2))],
  ] as const;

  it("returns the completed result", () => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.mocked(spawnSync).mockReturnValue(result(frame([success, "complete"])));
    expect(invoke()).toBe(success);
  });

  it("limits how long the helper may take", () => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.mocked(spawnSync).mockReturnValue(result(frame([success, "complete"])));
    invoke();
    expect(spawnSync).toHaveBeenCalledWith("fixture-helper", ["--home-boot-v1"], expect.objectContaining({
      timeout: TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
    }));
  });

  it("surfaces a typed refusal as an answered request", () => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.mocked(spawnSync).mockReturnValue(result(frame(["reparse-point", "complete"])));
    expect(invoke).toThrow("Directory is a link or junction");
  });

  it.each(faults)("denies on %s", (_name, output) => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.mocked(spawnSync).mockReturnValue(output);
    expect.assertions(1);
    try { invoke(); }
    catch (error) { expect(isWindowsPathKindHelperUnavailable(error)).toBe(true); }
  });
});
