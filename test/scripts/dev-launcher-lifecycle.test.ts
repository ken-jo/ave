import { describe, expect, it } from "vitest";
import { devRunnerExitCode } from "../../scripts/lib/dev-relaunch-policy.mjs";
import { parseWindowsProcessList, staleDevLaunchers } from "../../scripts/lib/dev-stale-processes.mjs";

describe("devRunnerExitCode", () => {
  it("fails the launcher when the app fails, and passes a clean quit", () => {
    expect(devRunnerExitCode(0, null)).toBe(0);
    expect(devRunnerExitCode(1, null)).toBe(1);
    expect(devRunnerExitCode(3, null)).toBe(3);
    expect(devRunnerExitCode(null, "SIGSEGV")).toBe(1);
  });
});

describe("staleDevLaunchers", () => {
  const SCRIPT = String.raw`D:\work\ave\scripts\run-electron-dev.mjs`;
  const row = (pid: number, ppid: number, name: string, commandLine: string | null) => ({ pid, ppid, name, commandLine });

  it("stops another launcher of this checkout but never this launcher or the wrapper chain that started it", () => {
    const processes = [
      row(10, 1, "bun.exe", "bun run dev"),
      // `bun run dev` runs the script through a node wrapper whose command line names it too.
      row(11, 10, "node.exe", `node "${SCRIPT}"`),
      row(12, 11, "node.exe", `"C:\node\node.exe" ${SCRIPT}`),
      row(20, 1, "node.exe", `node ${SCRIPT.toLowerCase()}`),
      row(30, 1, "node.exe", String.raw`node D:\other\ave\scripts\run-electron-dev.mjs`),
      row(40, 1, "electron.exe", `electron ${SCRIPT}`),
      row(50, 1, "node.exe", null),
    ];
    expect(staleDevLaunchers(processes, { selfPid: 12, launcherScriptPath: SCRIPT }).map((entry) => entry.pid)).toEqual([20]);
  });

  it("ends the ancestor walk on a parent cycle", () => {
    const processes = [row(5, 6, "node.exe", SCRIPT), row(6, 5, "node.exe", SCRIPT), row(7, 1, "node.exe", SCRIPT)];
    expect(staleDevLaunchers(processes, { selfPid: 5, launcherScriptPath: SCRIPT }).map((entry) => entry.pid)).toEqual([7]);
  });
});

describe("parseWindowsProcessList", () => {
  it("reads one row, several rows and no output", () => {
    const one = { ProcessId: 4, ParentProcessId: 0, Name: "node.exe", CommandLine: "node a.mjs" };
    expect(parseWindowsProcessList(JSON.stringify(one))).toEqual([{ pid: 4, ppid: 0, name: "node.exe", commandLine: "node a.mjs" }]);
    expect(parseWindowsProcessList(JSON.stringify([one, { ...one, ProcessId: 5, CommandLine: null }])).map((entry) => entry.commandLine)).toEqual(["node a.mjs", null]);
    expect(parseWindowsProcessList("  \r\n")).toEqual([]);
  });
});
