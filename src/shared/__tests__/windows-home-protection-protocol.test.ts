import * as childProcess from "node:child_process";
import { resolve, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as launcher from "../../main/windows-paths/path-kind-launcher.js";
import * as nativeHost from "../windows-native-host.js";
import * as pathFacts from "../windows-path-facts.js";
import { decodeWindowsHomeProtectionReply, encodeWindowsHomeProtectionRequest } from "../windows-home-protection.js";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";
import { AVE_HOME_PROTECTED_DIRECTORIES, ensureAveHomePrivate, isAveHomePrivacyApprovable, readWindowsDirectoryDacls } from "../ave-home.js";

vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", { spy: true });

afterEach(() => vi.restoreAllMocks());

describe.runIf(process.platform === "win32")("home protection system root", () => {
  it.each([true, false])("refuses a blank SystemRoot before writing (bootRepair=%s)", bootRepair => {
    const home = resolve("fixture-home");
    const paths = [home, ...AVE_HOME_PROTECTED_DIRECTORIES.map(name => resolve(home, name))];
    const refusals = paths.map(path => ({ path, error: "Unexpected writer call" }));
    const bootWriter = vi.fn(() => refusals);
    const directoryWriter = vi.mocked(childProcess.execFileSync).mockReturnValueOnce(JSON.stringify(refusals));
    vi.spyOn(nativeHost, "runWindowsNative").mockImplementation(operation => operation());
    vi.spyOn(pathFacts, "readWindowsDacls").mockReturnValueOnce([{
      canonical: home, exists: false, directory: false, attributes: 0, reparseTag: 0, reparseTarget: null, ancestors: [],
      volumeSerial: null, fileId: null, volumeSerialNumber: null, fileIndex: null, changeTime: null,
      currentUserSid: "S-1-5-21-1", elevated: false, dacl: null,
    }]);
    vi.stubEnv("SystemRoot", " \t ");
    vi.stubEnv("windir", "C:\\Windows");
    try {
      expect(readWindowsDirectoryDacls(paths, true, undefined, bootRepair, undefined, bootWriter)).toEqual(
        paths.map(path => ({ path, category: "system-root-missing", error: "Windows system root is missing" })),
      );
      expect(bootWriter).not.toHaveBeenCalled();
      expect(directoryWriter).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      directoryWriter.mockReset();
    }
  });
});

describe("native home protection protocol", () => {
  const home = "D:\\scratch\\home-transaction-example";
  const paths = [home, ...AVE_HOME_PROTECTED_DIRECTORIES.map(name => win32.join(home, name))];
  const rows = [
    { path: home, rootIdentity: "0x0000000012345678:0x00000000000000000000000000000001", workspaceState: "absent", staleInheritance: "0 0 0" },
    ...paths.slice(1).map(path => ({ path, cleanupWarnings: [] })),
  ];
  const reply = (result: unknown[]) => JSON.stringify({ version: 1, operation: "protect-home", rows: result });

  it("serializes UTF-16 code units without normalizing names", () => {
    expect(encodeWindowsHomeProtectionRequest("\ud800챕", 0, false)).toBe(
      '{"version":1,"operation":"protect-home","homeUtf16Le":"00d855cc","staleScanStart":0,"measure":false}',
    );
    expect(() => encodeWindowsHomeProtectionRequest(home, 0x40000000, false)).toThrow();
  });

  it("validates protection rows before they enter independent read-back", () => {
    expect(decodeWindowsHomeProtectionReply(reply(rows), paths, false).rows).toEqual(rows);
    expect(() => decodeWindowsHomeProtectionReply(reply(rows.slice(0, -1)), paths, false)).toThrow();
    expect(() => decodeWindowsHomeProtectionReply(reply([rows[0], rows[2], ...rows.slice(2)]), paths, false)).toThrow();
    expect(() => decodeWindowsHomeProtectionReply(reply([{ ...rows[0], rules: [] }, ...rows.slice(1)]), paths, false)).toThrow();
    const refused = { path: home, error: "Directory is a link or junction", category: "reparse-point" };
    expect(() => decodeWindowsHomeProtectionReply(reply([refused, ...rows.slice(1)]), paths, false)).toThrow();
  });

  it("rejects inconsistent stale inheritance scans before read-back", () => {
    for (const staleInheritance of ["0 0 1", "0 0 0|extra", "1 0 0", "2 1 1|only-one", "1 0 0|first|extra", "13 0 1|only-one"]) {
      expect(() => decodeWindowsHomeProtectionReply(reply([{ ...rows[0], staleInheritance }, ...rows.slice(1)]), paths, false))
        .toThrow("Inconsistent stale inheritance scan");
    }
    const staleInheritance = ["13 1 1", ...Array.from({ length: 12 }, (_, index) => String(index))].join("|");
    const truncated = [{ ...rows[0], staleInheritance }, ...rows.slice(1)];
    expect(decodeWindowsHomeProtectionReply(reply(truncated), paths, false).rows).toEqual(truncated);
  });

  it.runIf(process.platform === "win32")("refuses an arbitrary boundary before dispatch", () => {
    expect(() => readWindowsDirectoryDacls([home, ...paths.slice(1, -1), win32.join(home, "other")], true, undefined, true))
      .toThrow("Invalid Windows home protection paths");
  });
});


describe.runIf(process.platform === "win32")("boot home protection transport", () => {
  const home = resolve("fixture-home");
  const paths = [home, ...AVE_HOME_PROTECTED_DIRECTORIES.map(name => resolve(home, name))];
  const rows = [
    { path: home, rootIdentity: "0x0000000012345678:0x00000000000000000000000000000001", workspaceState: "absent", staleInheritance: "0 0 0" },
    ...paths.slice(1).map(path => ({ path, cleanupWarnings: [] })),
  ];
  const reply = (result: unknown[]) => JSON.stringify({ version: 1, operation: "protect-home", rows: result });
  const refused = [{ path: home, error: "Directory was refused", category: "future-code" },
    ...paths.slice(1).map(path => ({ path, error: "An enclosing directory was refused" }))];

  it("terminates the child when the synchronous spawn times out", async () => {
    const { spawnSync } = await vi.importActual<typeof childProcess>("node:child_process");
    vi.spyOn(nativeHost, "runWindowsNative").mockImplementation(operation => operation());
    vi.spyOn(launcher, "withWindowsPathKindHelper").mockImplementation(launch => launch("node"));
    // Shorten only the fixture deadline. The child exits on its own if the timeout fails.
    const fixture = 'require("node:fs").writeSync(1, "started"); setTimeout(() => { require("node:fs").writeSync(1, "fallback"); process.exit(0); }, 3500);';
    const spawn = vi.mocked(childProcess.spawnSync).mockImplementationOnce((file, _args, options) =>
      spawnSync(file, ["-e", fixture], { ...options, encoding: "utf8", timeout: 1200 }));

    try {
      expect(ensureAveHomePrivate(home)).toMatchObject({ enforcement: "none", category: "helper-unavailable" });
      expect(spawn).toHaveBeenCalledOnce();
      const result = spawn.mock.results[0]?.value;
      expect(result).toMatchObject({ error: { code: "ETIMEDOUT" }, stdout: "started" });
      expect(result.pid).toBeGreaterThan(0);
      expect(() => process.kill(result.pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      spawn.mockClear();
    }
  });

  it.each([
    { kind: "missing helper", pinError: "ENOENT" },
    { kind: "unlaunchable helper", spawnError: "EACCES" },
    { kind: "pin mismatch", pinError: "digest-mismatch" },
    { kind: "executable identity mismatch", pinError: "identity-mismatch" },
    { kind: "no protocol handshake", output: "" },
    { kind: "timeout", spawnError: "ETIMEDOUT" },
    { kind: "broken pipe", spawnError: "EPIPE" },
    { kind: "malformed JSON", output: "no JSON" },
    { kind: "invalid UTF-8", output: Buffer.from([0xff]) },
    { kind: "partial JSON", output: reply(rows).slice(0, -1) },
    { kind: "incomplete rows", output: reply(rows.slice(0, -1)) },
    { kind: "mismatched reply version", output: reply(rows).replace('"version":1', '"version":2') },
    { kind: "mismatched reply path", output: reply([{ ...rows[0], path: "different" }, ...rows.slice(1)]) },
    { kind: "unexpected envelope field", output: reply(rows).replace('"version":1', '"version":1,"unexpected":true') },
    { kind: "unexpected row field", output: reply([{ ...rows[0], rules: [] }, ...rows.slice(1)]) },
    { kind: "duplicate key", output: reply(rows).replace('"version":1', '"version":1,"version":1') },
    { kind: "unknown category code", output: reply(refused) },
    { kind: "failed process with a complete reply", output: reply(rows), status: 86 },
  ])("refuses $kind without read-back or replay", ({ pinError, spawnError, output, status }) => {
    vi.spyOn(nativeHost, "runWindowsNative").mockImplementation(operation => operation());
    vi.spyOn(pathFacts, "readWindowsDacls").mockImplementation(() => { throw new Error("Unexpected read-back"); });
    const pin = vi.spyOn(launcher, "withWindowsPathKindHelper").mockImplementation(launch => {
      if (pinError) throw Object.assign(new Error(pinError), { code: pinError });
      return launch("ave-path-kind.exe");
    });
    const spawn = vi.mocked(childProcess.spawnSync).mockReturnValueOnce({
      pid: 1, status: status ?? (spawnError ? null : 0), signal: spawnError === "ETIMEDOUT" ? "SIGTERM" : null,
      error: spawnError ? Object.assign(new Error(spawnError), { code: spawnError }) : undefined,
      output: [], stdout: typeof output === "string" ? Buffer.from(output) : output ?? Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });
    vi.stubEnv("SystemRoot", process.env.SystemRoot ?? "C:/Windows");
    try {
      const result = ensureAveHomePrivate(home);
      expect(result).toMatchObject({ enforcement: "none", category: "helper-unavailable" });
      expect(result.enforcement === "none" && isAveHomePrivacyApprovable(result.category)).toBe(false);
      expect(pin).toHaveBeenCalledOnce();
      expect(spawn).toHaveBeenCalledTimes(pinError ? 0 : 1);
      if (!pinError) expect(spawn).toHaveBeenCalledWith("ave-path-kind.exe", ["--protect-home-v1"], expect.objectContaining({
        timeout: TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
      }));
      expect(pathFacts.readWindowsDacls).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      spawn.mockClear();
    }
  });
});
