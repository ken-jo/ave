import { type ChildProcess, execFile } from "node:child_process";
import { basename } from "node:path";
import { listWindowsProcesses } from "../../../scripts/lib/packaged-boot-timeout.mjs";

/** When the report is written, not a limit: a quit takes about a tenth of a second, and at most 5 s in the CI logs. */
const REPORT_AFTER_MS = 15_000;
const LIST_TIMEOUT_MS = 10_000;

interface ProcessRow { readonly pid: number; readonly parentPid: number; readonly name: string; readonly createdAt?: number }

function listProcesses(rootPid: number, timeoutMs: number): Promise<ProcessRow[]> {
  if (process.platform === "win32") return listWindowsProcesses(timeoutMs);
  return new Promise((resolve, reject) => {
    // The app leads its own process group, which still names its children after it ended.
    execFile("ps", ["-ax", "-o", "pid=,ppid=,pgid=,stat=,comm="], { timeout: timeoutMs }, (error, stdout) => {
      if (error) { reject(new Error("process query failed")); return; }
      resolve(stdout.split("\n").flatMap((line) => {
        const [, pid, ppid, pgid, state, command] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/u.exec(line) ?? [];
        if (!command || state?.startsWith("Z")) return [];
        return [{ pid: Number(pid), parentPid: Number(pgid) === rootPid ? rootPid : Number(ppid), name: basename(command) }];
      }));
    });
  });
}

/** Names only: a command line or a path can hold what a log must not show. */
async function aliveChildren(rootPid: number, listTimeoutMs: number): Promise<string> {
  const rows = await listProcesses(rootPid, listTimeoutMs);
  const names: string[] = [];
  const seen = new Set([rootPid]);
  for (const pid of seen) {
    const parent = rows.find((row) => row.pid === pid);
    for (const row of rows) {
      // Windows reuses ids: a process older than its "parent" belongs to an earlier one.
      if (row.parentPid !== pid || seen.has(row.pid) || (row.createdAt ?? 0) < (parent?.createdAt ?? 0)) continue;
      seen.add(row.pid);
      names.push(row.name);
    }
  }
  return names.length > 0 ? names.join(", ") : "none";
}

/** Say when the process ended and when its output pipes closed, and what is missing when that takes unusually long. */
export function reportElectronQuit(child: ChildProcess, reportAfterMs = REPORT_AFTER_MS, listTimeoutMs = LIST_TIMEOUT_MS): void {
  const started = performance.now();
  const print = (text: string) => process.stdout.write(`[electron:quit] ${text} (${Math.round(performance.now() - started)} ms)\n`);
  const hasEnded = () => child.exitCode !== null || child.signalCode !== null;
  const outcome = () => child.signalCode === null ? `code ${child.exitCode}` : `signal ${child.signalCode}`;
  if (hasEnded()) print(`process had already ended: ${outcome()}`);
  else child.once("exit", () => print(`process ended: ${outcome()}`));
  const timer = setTimeout(() => {
    // Said at once: the list takes seconds on Windows, and what is missing can change meanwhile.
    print(hasEnded() ? "process ended, output pipes still open" : "process still running, output pipes still open");
    void (child.pid === undefined ? Promise.resolve("unknown") : aliveChildren(child.pid, listTimeoutMs)).then(
      (children) => print(`children alive: ${children}`),
      (error: unknown) => print(`children not listed: ${error instanceof Error ? error.message : "process query failed"}`),
    );
  }, reportAfterMs);
  timer.unref();
  child.once("close", () => {
    clearTimeout(timer);
    print("output pipes closed");
  });
}
