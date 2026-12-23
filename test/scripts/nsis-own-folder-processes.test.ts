import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readRepoFile } from "../../src/__tests__/test-helpers.js";

const template = readFileSync(
  resolve("node_modules/app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh"),
  "utf8",
);
const PROCESS_LIST = "Get-CimInstance -ClassName Win32_Process";
const STOP = "Stop-Process -Id $_.ProcessId $0";

/** The PowerShell arguments of one macro, with NSIS's `$$` escape resolved and `$INSTDIR` still in place. */
function powershellArguments(macro: string): string {
  const body = template.split(`!macro ${macro} `)[1]?.split("!macroend")[0] ?? "";
  const commands = [...body.matchAll(/nsExec::Exec `"\$PowerShellPath" ([^`\n]+)`/g)];
  expect(commands).toHaveLength(1);
  return commands[0][1].replaceAll("$$", "$");
}

/**
 * Run a macro's command line over a made-up process list; a stop only prints the process id. Like a CIM instance, a
 * custom object has no `Count` of its own in Windows PowerShell 5.1. Process ids count from 1; `ownId` is `$pid`.
 */
function runOverMadeUpProcesses(macro: string, installDirectory: string, paths: string[], ownId: number | "" = 99) {
  const list = paths.map((path, index) => `[pscustomobject]@{Path='${path}';ProcessId=[uint32]${index + 1}}`).join(",");
  const command = powershellArguments(macro)
    .replaceAll("$INSTDIR", () => installDirectory)
    .replaceAll("$pid", String(ownId))
    .replace(PROCESS_LIST, () => `@(${list})`)
    .replace(STOP, () => "$_.ProcessId");
  // Never query or stop a real process here, whatever the template becomes.
  if (/CimInstance|WmiObject|Get-Process|Stop-Process|taskkill/i.test(command)) throw new Error(`Refused: ${command}`);
  const result = spawnSync(
    join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [command],
    { encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true },
  );
  expect(result.stderr).toBe("");
  return { status: result.status, ids: result.stdout.split(/\s+/).filter(Boolean).map(Number) };
}

describe("installer process lookup", () => {
  it("compares with the install folder and its separator", () => {
    for (const macro of ["FIND_PROCESS", "KILL_PROCESS"]) {
      expect(powershellArguments(macro)).toContain("$_.Path.StartsWith('$INSTDIR\\', 'CurrentCultureIgnoreCase')");
    }
    expect(readRepoFile("scripts/lib/assert-windows-nsis-install-acl.ps1"))
      .toContain('$path.StartsWith("$installRoot\\", [System.StringComparison]::OrdinalIgnoreCase)');
  });

  it.skipIf(process.platform !== "win32")("selects programs inside the install folder only", () => {
    const own = ["C:\\Program Files\\Ave\\Ave.exe", "c:\\program files\\ave\\resources\\uv\\uv.exe"];
    const foreign = ["C:\\Program Files\\Avery\\x.exe", "C:\\Program Files\\Ave.exe", "D:\\Ave\\Ave.exe"];
    const install = "C:\\Program Files\\Ave";
    expect(runOverMadeUpProcesses("FIND_PROCESS", install, foreign).status).toBe(1);
    expect(runOverMadeUpProcesses("FIND_PROCESS", install, [...foreign, own[0]]).status, "one match").toBe(0);
    expect(runOverMadeUpProcesses("FIND_PROCESS", install, [...foreign, ...own]).status, "two matches").toBe(0);
    expect(runOverMadeUpProcesses("KILL_PROCESS", install, [...foreign, ...own]).ids).toEqual([4, 5]);
    // NSIS reads a drive root in $INSTDIR as "D:".
    expect(runOverMadeUpProcesses("KILL_PROCESS", "D:", [...foreign, ...own]).ids).toEqual([3]);
  });

  it("knows its own process id before the first search", () => {
    const check = readRepoFile("build/installer.nsh").split("!macro customCheckAppRunning")[1]?.split("!macroend")[0] ?? "";
    expect(check).toMatch(/^(?:(?!FIND_PROCESS|KILL_PROCESS)[\s\S])*\$\{GetProcessInfo\} 0 \$pid [\s\S]*FIND_PROCESS[\s\S]*KILL_PROCESS/u);
  });

  // An uninstaller started in place runs from the folder it searches.
  it.skipIf(process.platform !== "win32")("leaves out the process that runs the search", () => {
    const install = "C:\\Program Files\\Ave";
    const paths = [`${install}\\Uninstall Ave.exe`, `${install}\\Ave.exe`];
    expect(runOverMadeUpProcesses("FIND_PROCESS", install, paths.slice(0, 1), 1).status, "itself").toBe(1);
    expect(runOverMadeUpProcesses("FIND_PROCESS", install, paths, 1).status, "itself and another").toBe(0);
    expect(runOverMadeUpProcesses("KILL_PROCESS", install, paths, 1).ids).toEqual([2]);
    expect(runOverMadeUpProcesses("FIND_PROCESS", install, paths.slice(0, 1), "").status, "id unknown").toBe(0);
    expect(runOverMadeUpProcesses("KILL_PROCESS", install, paths, "").ids).toEqual([1, 2]);
  });
});
