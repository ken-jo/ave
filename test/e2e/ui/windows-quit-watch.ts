/**
 * Temporary: remove this file, its test and its call in browser-ui-layer-fixture.ts on 2027-01-22.
 *
 * On Windows CI the application has, rarely, not ended after the overlay specs asked it to quit. This writes down what
 * it was doing then. The file goes to the output directory of the test, which CI uploads only when the job fails.
 * It holds fixed words, process names, ids, times and counts: no paths, arguments, environment or page text.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { listWindowsProcesses, type WindowsProcess } from "../../../scripts/lib/packaged-boot-timeout.mjs";
import { windowsPowerShellEnv, windowsPowerShellPath } from "../../../scripts/lib/windows-powershell-env.mjs";

/** Not a limit: a quit takes at most 5 s in the CI logs, and the looks must fit into what is left of the test's 60 s. */
const WATCH_AFTER_MS = 10_000;
const LIST_TIMEOUT_MS = 10_000;
/** Windows needs seconds to count the threads of all processes. */
const LOOKS_TIMEOUT_MS = 30_000;

interface Look {
  readonly at: number;
  readonly rows: readonly { readonly pid: number; readonly cpuMs: number; readonly wakes: number | null }[];
}

/** The module of a log line, and its message when that is a step of the quit, up to the first variable part. */
export function quitLogLine(line: string): { module: string; step?: string } | undefined {
  const [, module, message] = /^\[([a-z][a-z0-9:-]*)\] (.*)$/iu.exec(line) ?? [];
  if (!module || message === undefined) return undefined;
  if (!/^(?:shutdown|before-quit|app will quit|child process gone|managed-child)\b/u.test(message)) return { module };
  // What follows "failed" is the text of an error, which can name a path.
  const step = /^[a-z][a-z :-]*?(?:failed\b|(?=[^a-z :-]|$))/iu.exec(message)?.[0].trim();
  return step ? { module, step } : { module };
}

function kindOf({ name, commandLine }: WindowsProcess, isMain: boolean): string {
  if (isMain) return "main process";
  const type = /\s--type=(renderer|gpu-process|utility|crashpad-handler)(?=\s|$)/u.exec(commandLine ?? "")?.[1];
  const service = /\s--utility-sub-type=([\w.]+)(?=\s|$)/u.exec(commandLine ?? "")?.[1];
  // The file name of a script that the build made; other command lines are not described.
  const script = /[\\/]dist[\\/](?:[\w.-]+[\\/])*([\w.-]+\.[cm]?js)(?=["\s]|$)/u.exec(commandLine ?? "")?.[1];
  if (type) return service ? `${type} ${service}` : type;
  return script ?? (/^(?:cmd|conhost)\.exe$/iu.test(name) ? "console" : "other");
}

function processTree(rows: readonly WindowsProcess[], rootPid: number): WindowsProcess[] {
  const root = rows.find(({ pid }) => pid === rootPid);
  const tree = root ? [root] : [];
  const parents = [{ pid: rootPid, createdAt: root?.createdAt ?? 0 }];
  for (const parent of parents) {
    for (const row of rows) {
      // Windows reuses ids: a process older than its "parent" belongs to an earlier one.
      if (row.parentPid !== parent.pid || row.createdAt < parent.createdAt || tree.includes(row)) continue;
      tree.push(row);
      parents.push(row);
    }
  }
  return tree;
}

/** Two looks at the CPU time of each process and at how often its first thread was given the CPU. */
const LOOKS = (pids: readonly number[]) => `$ErrorActionPreference = 'Stop'
foreach ($look in 1..2) {
  if ($look -eq 2) { Start-Sleep -Seconds 2 }
  $threads = @(Get-CimInstance -Query "SELECT IDProcess,Name,ContextSwitchesPersec,PercentProcessorTime,Timestamp_Sys100NS FROM Win32_PerfRawData_PerfProc_Thread WHERE ${pids.map((pid) => `IDProcess=${pid}`).join(" OR ")}")
  $rows = @($threads | Group-Object IDProcess | ForEach-Object {
    $first = $_.Group | Where-Object { $_.Name -match '/0(#\\d+)?$' } | Select-Object -First 1
    @{ pid = [int]$_.Name; cpuMs = [long](($_.Group | Measure-Object PercentProcessorTime -Sum).Sum / 10000)
      wakes = $(if ($first) { [long]$first.ContextSwitchesPersec } else { $null }) } })
  $at = if ($threads) { [long]($threads[0].Timestamp_Sys100NS / 10000) } else { 0 }
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 4 -InputObject @{ at = $at; rows = $rows }))
}`;

async function takeLooks(pids: readonly number[], timeoutMs: number, onLook: (look: Look) => void): Promise<void> {
  const shell = spawn(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", LOOKS(pids)], {
    env: windowsPowerShellEnv(), stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: timeoutMs,
  });
  createInterface({ input: shell.stdout }).on("line", (line) => {
    try { onLook(JSON.parse(line) as Look); } catch { /* The end of the query says that a look is missing. */ }
  });
  await new Promise<void>((resolve, reject) => {
    shell.once("error", () => reject(new Error("the query did not start")));
    shell.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(signal ? `no answer within ${timeoutMs} ms` : `the query failed (${code})`));
    });
  });
}

/** Call right before the quit is asked for. Writes `file` only when the process is still there after `afterMs`. */
export function watchWindowsQuit(processOf: () => ChildProcess, file: string,
  { afterMs = WATCH_AFTER_MS, listTimeoutMs = LIST_TIMEOUT_MS, looksTimeoutMs = LOOKS_TIMEOUT_MS } = {}): void {
  if (process.platform !== "win32") return;
  let child: ChildProcess;
  // An application that has already closed no longer gives its process, and has nothing left to watch.
  try { child = processOf(); } catch { return; }
  const rootPid = child.pid;
  if (rootPid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const steps: string[] = [];
  let others = 0;
  let lastOther = "";
  let written = false;
  const write = (...lines: string[]) => {
    try {
      if (!written) mkdirSync(dirname(file), { recursive: true });
      written = true;
      appendFileSync(file, `${lines.join("\n")}\n`);
    } catch { /* The watch never decides a test. */ }
  };
  const onLine = (line: string) => {
    const found = quitLogLine(line);
    if (!found) return;
    const text = `  after ${elapsed()} ms [${found.module}]`;
    if (found.step) {
      steps.push(`${text} ${found.step}`);
      if (written) write(`a further log line:${steps.at(-1)}`);
    } else {
      others += 1;
      lastOther = text;
    }
  };
  for (const stream of [child.stdout, child.stderr]) {
    let rest = "";
    stream?.on("data", (chunk: Buffer) => {
      const lines = (rest + chunk.toString()).split(/\r?\n/u);
      rest = lines.pop() ?? "";
      lines.forEach(onLine);
    });
  }

  const report = async () => {
    const state = child.exitCode === null && child.signalCode === null ? "still running" : "ended, output pipes still open";
    write(`${elapsed()} ms after the quit was asked for: started process ${state}`,
      "log lines of the application since then, steps of the quit:", ...(steps.length > 0 ? steps : ["  none"]),
      `other log lines: ${others}${others > 0 ? `, the last one${lastOther}` : ""}`);
    const listed = await listWindowsProcesses(listTimeoutMs);
    const listedAt = Date.now();
    const tree = processTree(listed, rootPid);
    const root = tree.find(({ pid }) => pid === rootPid);
    // The automation starts the application through a command shell, which can have a console host of its own.
    const main = root && root.name.toLowerCase() !== "cmd.exe"
      ? root
      : tree.find((row) => row.parentPid === rootPid && row.name.toLowerCase() !== "conhost.exe" && !/\s--type=/u.test(row.commandLine ?? ""));
    const label = (row: WindowsProcess) => `${row.pid} ${row.name} (${kindOf(row, row === main)})`;
    write(`${elapsed()} ms: processes of the application that are left: ${tree.length}`,
      ...tree.map((row) => `  ${label(row)}, parent ${row.parentPid}, age ${((listedAt - row.createdAt) / 1000).toFixed(1)} s`),
      main
        ? `children the main process still has: ${tree.filter(({ parentPid }) => parentPid === main.pid).map(label).join(", ") || "none"}`
        : "the main process is gone");
    if (tree.length === 0) return;
    let before: Look | undefined;
    await takeLooks(tree.map(({ pid }) => pid), looksTimeoutMs, (look) => {
      if (!before) {
        before = look;
        write(`${elapsed()} ms: first look at CPU time and wake-ups taken`);
        return;
      }
      const first = before;
      write(`${elapsed()} ms: second look, ${look.at - first.at} ms after the first.`,
        "A first thread that never woke up stood still: it was blocked, or it had nothing at all to do.",
        ...tree.map((row) => {
          const [a, b] = [first, look].map(({ rows }) => rows.find(({ pid }) => pid === row.pid));
          if (!a || !b) return `  ${label(row)}: ended meanwhile`;
          const wakes = a.wakes === null || b.wakes === null ? "unknown" : `${b.wakes - a.wakes} times`;
          return `  ${label(row)}: used ${b.cpuMs - a.cpuMs} ms CPU, first thread woke up ${wakes}`;
        }));
    });
  };
  const timer = setTimeout(() => {
    void report().catch((error: unknown) => {
      // Never the text of an unknown error: it can name a path.
      const known = error instanceof Error && /^(?:no answer within \d+ ms|the query [a-z ]+(?:\(-?\d+\))?|process query [a-z ]+(?:\(\w+\))?)$/u.test(error.message);
      write(`${elapsed()} ms: not finished: ${known ? error.message : "unexpected error"}`);
    });
  }, afterMs);
  timer.unref();
  child.once("close", () => {
    clearTimeout(timer);
    if (written) write(`${elapsed()} ms: the process ended after all, output pipes closed`);
  });
}
