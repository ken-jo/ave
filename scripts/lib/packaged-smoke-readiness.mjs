import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const LOG_FILE_NAME = /^ave-\d{4}-\d{2}-\d{2}(?:\.\d+)?\.log$/;
const BOOT_READY = /\bboot: ready \(\d+ tools, \d+ plugins, \d+ mcp\)/;

export function snapshotProductionLogs(homeDir) {
  const logsDir = join(homeDir, "logs");
  if (!existsSync(logsDir)) return new Map();
  return new Map(readdirSync(logsDir)
    .filter((name) => LOG_FILE_NAME.test(name))
    .map((name) => [name, statSync(join(logsDir, name)).size]));
}

export function readProductionLogsSince(homeDir, snapshot) {
  const logsDir = join(homeDir, "logs");
  if (!existsSync(logsDir)) return "";
  return readdirSync(logsDir)
    .filter((name) => LOG_FILE_NAME.test(name))
    .sort()
    .map((name) => {
      const bytes = readFileSync(join(logsDir, name));
      const previousSize = snapshot.get(name) ?? 0;
      return bytes.subarray(bytes.length < previousSize ? 0 : previousSize).toString("utf8");
    })
    .join("");
}

export function reachedBootReadiness(logText) {
  return BOOT_READY.test(logText);
}

export function launchSucceeded({ ready, timedOut, code, signal }) {
  if (!ready || (code !== null && code !== 0)) return false;
  return code === 0 || (timedOut && (signal === "SIGTERM" || signal === "SIGKILL"));
}

function messageTimestamp(logText, msg) {
  for (const line of logText.split("\n")) {
    try {
      const row = JSON.parse(line);
      if (row?.msg === msg && Number.isFinite(row.time)) return row.time;
    } catch { /* Other output is not a structured production log entry. */ }
  }
  return null;
}

export function interfaceDrawnTimestamp(logText) {
  return messageTimestamp(logText, "main interface drawn");
}

/** Boot readiness is logged before the page loads, so it cannot vouch for the window. Null when the app shell was drawn. */
export function undrawnInterfaceFailure(logText) {
  if (interfaceDrawnTimestamp(logText) !== null) return null;
  return messageTimestamp(logText, "main interface loaded") === null
    ? "the main window never loaded its page"
    : "the main window loaded its page but drew nothing: the app shell never appeared in it";
}

function bootReadinessRecord(logText, accepts = () => true) {
  for (const line of logText.split("\n")) {
    try {
      const row = JSON.parse(line);
      if (typeof row?.msg === "string" && BOOT_READY.test(row.msg) && Number.isFinite(row.time) && accepts(row)) return row;
    } catch { /* Other output is not a structured production log entry. */ }
  }
  return null;
}

export function bootReadinessTimestamp(logText) {
  return bootReadinessRecord(logText)?.time ?? null;
}

export function bootReadinessPid(logText, launchedAt, wrapperPid) {
  return bootReadinessRecord(logText, ({ pid, time }) =>
    time >= launchedAt && Number.isSafeInteger(pid) && pid > 0 && pid !== wrapperPid,
  )?.pid ?? null;
}
