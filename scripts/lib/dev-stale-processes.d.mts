export interface WindowsProcessRow {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string | null;
}
export function staleDevLaunchers(processes: readonly WindowsProcessRow[], options: { selfPid: number; launcherScriptPath: string }): WindowsProcessRow[];
export function parseWindowsProcessList(text: string): WindowsProcessRow[];
export function staleDevProcesses(
  processes: readonly WindowsProcessRow[],
  options: { mainEntryPath: string; userDataDir: string; localIndexerWorkspace?: string; keepPid?: number },
): WindowsProcessRow[];
export function survivingProcesses(targets: readonly WindowsProcessRow[], processesAfter: readonly WindowsProcessRow[]): WindowsProcessRow[];
