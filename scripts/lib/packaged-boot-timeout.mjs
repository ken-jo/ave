import { execFile } from "node:child_process";
import { windowsPowerShellEnv, windowsPowerShellPath } from "./windows-powershell-env.mjs";

const PLAIN_SWITCH = /^--?[a-z][a-z0-9-]*$/iu;
// Chromium's own process kinds; without them every helper reads as the bare app name.
const PROCESS_KIND = /^--type=(?:renderer|gpu-process|utility|crashpad-handler)$/u;

function firstSwitch(name, commandLine) {
  let rest;
  if (commandLine.startsWith('"')) {
    const end = commandLine.indexOf('"', 1);
    if (end === -1) return "";
    rest = commandLine.slice(end + 1);
  } else {
    // An unquoted image path may hold spaces: only the image name marks its end.
    const stem = name.replace(/\.exe$/iu, "").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const image = new RegExp(`^(?:|.*?[\\\\/])${stem}(?:\\.exe)?(?=\\s|$)`, "iu").exec(commandLine);
    if (!image) return "";
    rest = commandLine.slice(image[0].length);
  }
  const argument = rest.trim().split(/\s/u, 1)[0];
  return PLAIN_SWITCH.test(argument) || PROCESS_KIND.test(argument) ? argument : "";
}

function descendants(processes, rootPid) {
  const root = processes.find(({ pid }) => pid === rootPid);
  const found = [];
  const queue = root ? [root] : [];
  const seen = new Set([rootPid]);
  for (const parent of queue) {
    for (const child of processes) {
      // Windows reuses ids: a process older than its "parent" belongs to an earlier one.
      if (child.parentPid !== parent.pid || seen.has(child.pid) || child.createdAt < parent.createdAt) continue;
      seen.add(child.pid);
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

function lastLogLine(logText, timedOutAt) {
  const line = logText.split(/\r?\n/u).filter((entry) => entry.trim()).at(-1);
  if (line === undefined) return "no log line";
  let time;
  try {
    time = JSON.parse(line)?.time;
  } catch { /* A line cut short has no time to read. */ }
  const age = Number.isFinite(time) ? `${timedOutAt - time} ms before the time-out` : "at an unknown time";
  return `last log line ${age}: ${line}`;
}

function formatBootTimeout({ logText, timedOutAt, rootPid, processes, listedAt, listingError }) {
  const lines = [lastLogLine(logText, timedOutAt)];
  if (listingError !== undefined) {
    lines.push(`child processes not listed: ${listingError}`);
  } else if (!processes.some(({ pid }) => pid === rootPid)) {
    lines.push("child processes not listed: the app process is gone");
  } else {
    const children = descendants(processes, rootPid);
    lines.push(children.length === 0 ? "no child processes" : "child processes (name, first switch, age):");
    for (const { name, commandLine, createdAt } of children) {
      const age = `${Math.max(0, (listedAt - createdAt) / 1000).toFixed(1)} s`;
      lines.push(`  ${[name, firstSwitch(name, commandLine ?? ""), age].filter(Boolean).join(" ")}`);
    }
  }
  return lines.join("\n");
}

const LIST_PROCESSES = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$rows = @(Get-CimInstance Win32_Process -Property Name,ProcessId,ParentProcessId,CommandLine,CreationDate |
  Where-Object { $_.CreationDate } | ForEach-Object { @{
    name = $_.Name; pid = $_.ProcessId; parentPid = $_.ParentProcessId; commandLine = $_.CommandLine
    createdAt = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()
  } })
ConvertTo-Json -Compress -InputObject $rows`;

export function listWindowsProcesses(timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      windowsPowerShellPath(),
      ["-NoProfile", "-NonInteractive", "-Command", LIST_PROCESSES],
      { env: windowsPowerShellEnv(), timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        // The message of execFile repeats the whole script.
        if (error) return reject(new Error(error.killed ? `no answer within ${timeoutMs} ms` : `process query failed (${error.code})`));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error("process query gave no readable list"));
        }
      },
    );
  });
}

/** Say what a timed-out start was waiting for. Never throws: the time-out itself is the failure to report. */
export async function describeBootTimeout({ logText, timedOutAt, rootPid, listProcesses, now = Date.now }) {
  let listed;
  try {
    listed = { processes: await listProcesses(), listedAt: now() };
  } catch (error) {
    listed = { listingError: error instanceof Error ? error.message : String(error) };
  }
  try {
    return formatBootTimeout({ logText, timedOutAt, rootPid, ...listed });
  } catch (error) {
    return `time-out report failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
