/**
 * Pick the stale development launchers to stop: node processes running this checkout's launcher script that are neither
 * this launcher nor one of its ancestors. A `bun run dev` start leaves a node wrapper whose command line names the same
 * script above the launcher, and stopping that tree would stop the launcher itself.
 */
export function staleDevLaunchers(processes, { selfPid, launcherScriptPath }) {
  const parentOf = new Map(processes.map((entry) => [entry.pid, entry.ppid]));
  const own = new Set();
  for (let pid = selfPid; pid && !own.has(pid); pid = parentOf.get(pid)) own.add(pid);
  const script = launcherScriptPath.toLowerCase();
  return processes.filter((entry) => !own.has(entry.pid)
    && entry.name.toLowerCase() === "node.exe"
    && (entry.commandLine ?? "").toLowerCase().includes(script));
}

/** Read the `ConvertTo-Json` list of Win32_Process rows (one row is printed as an object, none as nothing). */
export function parseWindowsProcessList(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return (Array.isArray(parsed) ? parsed : [parsed]).map((row) => ({
    pid: Number(row.ProcessId),
    ppid: Number(row.ParentProcessId),
    name: String(row.Name ?? ""),
    commandLine: typeof row.CommandLine === "string" ? row.CommandLine : null,
  }));
}

/**
 * Pick this checkout's leftover dev processes: Electron main processes running its main entry with this profile, other than
 * `keepPid`, and local-indexer workers of its workspace. Electron's `--type=` helpers are left out: stopping a main
 * process stops its tree, and a helper that exits with it is not a failure.
 */
export function staleDevProcesses(processes, { mainEntryPath, userDataDir, localIndexerWorkspace, keepPid }) {
  const main = mainEntryPath.toLowerCase();
  const profile = userDataDir.toLowerCase();
  const workspace = localIndexerWorkspace?.toLowerCase();
  return processes.filter((entry) => {
    const commandLine = (entry.commandLine ?? "").toLowerCase();
    if (entry.pid === keepPid) return false;
    if (entry.name.toLowerCase() === "electron.exe") {
      return commandLine.includes(main) && commandLine.includes(profile) && !commandLine.includes("--type=");
    }
    return workspace !== undefined && commandLine.includes("local_indexer_worker.py") && commandLine.includes(workspace);
  });
}

/** The targets still running after a stop: same PID and name in the later listing. */
export function survivingProcesses(targets, processesAfter) {
  const running = new Set(processesAfter.map((entry) => `${entry.pid}:${entry.name.toLowerCase()}`));
  return targets.filter((entry) => running.has(`${entry.pid}:${entry.name.toLowerCase()}`));
}
