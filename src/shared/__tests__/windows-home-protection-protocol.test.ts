import { win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeWindowsHomeFixtureReply, encodeWindowsHomeFixtureRequest, windowsHomeFixtureRuntime } from "../../__tests__/support/windows-home-writer.js";
import { AVE_HOME_PROTECTED_DIRECTORIES } from "../ave-home.js";

describe("native home protection fixture protocol", () => {
  const home = "D:\\scratch\\home-transaction-example";
  const paths = [home, ...AVE_HOME_PROTECTED_DIRECTORIES.map(name => win32.join(home, name))];
  const rows = [
    { path: home, rootIdentity: "0x0000000012345678:0x00000000000000000000000000000001", workspaceState: "absent", staleInheritance: "0 0 0" },
    ...paths.slice(1).map(path => ({ path, cleanupWarnings: [] })),
  ];
  const reply = (result: unknown[]) => JSON.stringify({ version: 1, operation: "protect-home", rows: result });

  it("serializes UTF-16 code units without normalizing names", () => {
    expect(encodeWindowsHomeFixtureRequest("\ud800é", 0, false)).toBe(
      '{"version":1,"operation":"protect-home","homeUtf16Le":"00d8e900","staleScanStart":0,"measure":false}',
    );
    expect(() => encodeWindowsHomeFixtureRequest(home, 0x40000000, false)).toThrow();
  });

  it("validates protection rows before they enter independent read-back", () => {
    expect(decodeWindowsHomeFixtureReply(reply(rows), paths, false)).toEqual(rows);
    expect(() => decodeWindowsHomeFixtureReply(reply(rows.slice(0, -1)), paths, false)).toThrow();
    expect(() => decodeWindowsHomeFixtureReply(reply([rows[0], rows[2], ...rows.slice(2)]), paths, false)).toThrow();
    expect(() => decodeWindowsHomeFixtureReply(reply([{ ...rows[0], rules: [] }, ...rows.slice(1)]), paths, false)).toThrow();
    const refused = { path: home, error: "Directory is a link or junction", category: "reparse-point" };
    expect(() => decodeWindowsHomeFixtureReply(reply([refused, ...rows.slice(1)]), paths, false)).toThrow();
  });

  it("rejects inconsistent stale inheritance scans before read-back", () => {
    for (const staleInheritance of ["0 0 1", "0 0 0|extra", "1 0 0", "2 1 1|only-one", "1 0 0|first|extra", "13 0 1|only-one"]) {
      expect(() => decodeWindowsHomeFixtureReply(reply([{ ...rows[0], staleInheritance }, ...rows.slice(1)]), paths, false))
        .toThrow("Inconsistent stale inheritance scan");
    }
    const staleInheritance = ["13 1 1", ...Array.from({ length: 12 }, (_, index) => String(index))].join("|");
    const truncated = [{ ...rows[0], staleInheritance }, ...rows.slice(1)];
    expect(decodeWindowsHomeFixtureReply(reply(truncated), paths, false)).toEqual(truncated);
  });

  it.runIf(process.platform === "win32")("refuses an arbitrary boundary before dispatch", () => {
    const runtime = windowsHomeFixtureRuntime("fixture helper", 0);
    expect(() => runtime.readDacls([home, ...paths.slice(1, -1), win32.join(home, "other")], true))
      .toThrow("Invalid home protection fixture paths");
  });
});
