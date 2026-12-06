import { describe, expect, it } from "vitest";
import { devRunnerExitCode } from "../../scripts/lib/dev-relaunch-policy.mjs";
import { parseWindowsProcessList, staleDevLaunchers, staleDevProcesses, survivingProcesses } from "../../scripts/lib/dev-stale-processes.mjs";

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

describe("staleDevProcesses", () => {
  const MAIN = String.raw`D:\work\ave\dist\src\main\main.js`;
  const PROFILE = String.raw`D:\work\profiles\dev`;
  const WORKSPACE = String.raw`D:\work\ave\.local-indexer-workspace`;
  const row = (pid: number, ppid: number, name: string, commandLine: string | null) => ({ pid, ppid, name, commandLine });
  const processes = [
    row(100, 1, "electron.exe", `electron.exe ${MAIN} --user-data-dir=${PROFILE}`),
    // A helper of that main process: its tree stop takes it, so it is never a target of its own.
    row(101, 100, "electron.exe", `electron.exe --type=renderer ${MAIN} --user-data-dir=${PROFILE}`),
    row(200, 1, "electron.exe", String.raw`electron.exe D:\other\main.js --user-data-dir=${PROFILE}`),
    row(300, 1, "electron.exe", String.raw`electron.exe ${MAIN} --user-data-dir=D:\work\profiles\other`),
    row(400, 1, "python.exe", `python local_indexer_worker.py --workspace ${WORKSPACE.toLowerCase()}`),
    row(500, 1, "python.exe", String.raw`python local_indexer_worker.py --workspace D:\elsewhere`),
  ];

  it("names main processes of this checkout and profile and its indexer workers, never their helpers", () => {
    expect(staleDevProcesses(processes, { mainEntryPath: MAIN, userDataDir: PROFILE, localIndexerWorkspace: WORKSPACE })
      .map((entry) => entry.pid)).toEqual([100, 400]);
  });

  it("keeps the instance the prune keeps, and its helpers", () => {
    expect(staleDevProcesses(processes, { mainEntryPath: MAIN, userDataDir: PROFILE, keepPid: 100 })).toEqual([]);
  });

  it("reports a stop as failed only when the target itself is still running", () => {
    const [stopped, , , , running] = processes;
    if (!stopped || !running) throw new Error("fixture rows missing");
    expect(survivingProcesses([stopped, running], [running, row(100, 1, "notepad.exe", null)])).toEqual([running]);
  });
});
