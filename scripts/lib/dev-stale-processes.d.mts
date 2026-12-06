export interface WindowsProcessRow {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string | null;
}
export function staleDevLaunchers(processes: readonly WindowsProcessRow[], options: { selfPid: number; launcherScriptPath: string }): WindowsProcessRow[];
export function parseWindowsProcessList(text: string): WindowsProcessRow[];
