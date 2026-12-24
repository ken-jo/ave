export interface WindowsProcess {
  name: string;
  pid: number;
  parentPid: number;
  commandLine: string | null;
  createdAt: number;
}
export function listWindowsProcesses(timeoutMs: number): Promise<WindowsProcess[]>;
export function describeBootTimeout(options: {
  logText: string;
  timedOutAt: number;
  rootPid: number;
  listProcesses: () => Promise<WindowsProcess[]>;
  now?: () => number;
}): Promise<string>;
