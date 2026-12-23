import { logPermissionEvent } from "../../lib/permission-log.js";
import { createCoreChannels, createCoreCommands } from "../core-command.js";
import { askSavePath } from "../core-dialogs.js";
// Diagnostics are internal and host-renderer-only; exported logs and bundle content pass through DLP.
import { ipcMain } from "electron";
import { t } from "../../i18n/runtime.js";
import { readFile, writeFile } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { CHANNELS } from "../../contract/app-contract.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import {
  buildDiagnosticsBundle,
  listCrashDumps,
  type CrashDumpMeta,
} from "../../audit/diagnostics-bundle.js";
import { redactForLLM, scrubSecretsForLLM } from "../../audit/dlp-filter.js";
import { utcDateKey } from "../../shared/local-date.js";
import { byLogAge, parseLogFileDate, parseLogSeq } from "../../lib/log-file-sink.js";
import { getAveAppVersion } from "../../shared/app-version.js";
import { aveHome } from "../../shared/ave-home.js";
import { createLogger } from "../../lib/logger.js";
import type { IpcDeps } from "../types.js";
import { getWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";

const log = createLogger("ipc-diagnostics");

const MAX_TAIL_LINES = 2000;
const DEFAULT_TAIL_LINES = 200;

type LogLevelFilter = "all" | "error" | "warn" | "info" | "debug";
const VALID_LEVELS: readonly LogLevelFilter[] = ["all", "error", "warn", "info", "debug"];

const PINO_LEVEL_NAME: Record<number, LogLevelFilter | "trace" | "fatal"> = {
  10: "trace",
  20: "debug",
  30: "info",
  40: "warn",
  50: "error",
  60: "fatal",
};

function parseIsoDate(value: unknown, field: "dateFrom" | "dateTo"): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError(`${field} must be an ISO date (YYYY-MM-DD)`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || utcDateKey(parsed) !== value) {
    throw new TypeError(`${field} must be a real calendar date`);
  }
  return value;
}

async function crashDumpsDir(): Promise<string> {
  const { app } = await import("electron");
  return resolve(app.getPath("userData"), "crash-dumps");
}

// Tail reads redact PII and credentials, loading each needed rotation-bounded file in full.
async function tailLogs(lines: number, level: LogLevelFilter): Promise<string[]> {
  const dir = join(aveHome(), "logs");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files = names.flatMap((name) => {
    const dateStr = parseLogFileDate(name);
    return dateStr ? [{ name, dateStr, seq: parseLogSeq(name) }] : [];
  }).sort(byLogAge);
  const collected: string[] = [];
  for (let i = files.length - 1; i >= 0 && collected.length < lines; i--) {
    let raw: string;
    try {
      raw = await readFile(join(dir, files[i].name), "utf-8");
    } catch {
      continue;
    }
    const fileLines = raw.split("\n").filter((l) => l.length > 0);
    collected.unshift(...fileLines);
  }
  const filtered = level === "all" ? collected : collected.filter((l) => lineMatchesLevel(l, level));
  const tail = filtered.slice(-lines);
  return tail.map((l) => scrubSecretsForLLM(redactForLLM(l).redacted));
}

function lineMatchesLevel(line: string, level: LogLevelFilter): boolean {
  try {
    const obj = JSON.parse(line) as { level?: number | string };
    const name =
      typeof obj.level === "number"
        ? PINO_LEVEL_NAME[obj.level]
        : typeof obj.level === "string"
          ? obj.level
          : undefined;
    return name === level;
  } catch {
    return line.toUpperCase().includes(level.toUpperCase());
  }
}

export function registerDiagnosticsHandlers(deps: IpcDeps): void {
  const { settingsService } = deps;
  const commands = createCoreCommands();
  const { handleCall } = createCoreChannels(commands);

  const exportBundle = commands.command(
    CHANNELS.diagnostics.export,
    async ({ dateFrom, dateTo, withCrashDumps, crashDumps, windowId }: { dateFrom?: string; dateTo?: string; withCrashDumps?: boolean; crashDumps: string; windowId?: number }) => {
      try {
        const settings = settingsService.getAll();
        // Persisted crash-dump consent is authoritative; renderer arguments may narrow it, never widen it.
        const includeCrashDumps =
          settings.diagnostics.includeCrashDumps === true && withCrashDumps !== false;
        const buffer = await buildDiagnosticsBundle({
          windowsSandbox: getWindowsSandboxSubstrate(),
          settings,
          appVersion: getAveAppVersion(),
          crashDumpsDir: crashDumps,
          includeCrashDumps,
          dateFrom,
          dateTo,
          osRelease: (await import("node:os")).release(),
        });

        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const path = await askSavePath({
          title: t("mainDialog.diagnosticsExportTitle"),
          defaultPath: `ave-diagnostics-${stamp}.zip`,
          filters: [{ name: "ZIP", extensions: ["zip"] }],
        }, windowId);
        if (!path) return { ok: false as const, canceled: true as const };
        await writeFile(path, buffer);
        logPermissionEvent("diagnostics_bundle_exported", { bytes: buffer.length, includeCrashDumps });
        return { ok: true as const, path, bytes: buffer.length };
      } catch (err) {
        log.warn({ err }, "diagnostics export failed");
        return { ok: false as const, error: "export-failed" as const };
      }
    },
  );

  ipcMain.handle(CHANNELS.diagnostics.export, async (e, opts?: { dateFrom?: string; dateTo?: string; includeCrashDumps?: boolean }) => {
    if (!admitHostRendererSender(e, CHANNELS.diagnostics.export)) return UNAUTHORIZED_FRAME;
    // Validate day keys before anything is built.
    const dateFrom = parseIsoDate(opts?.dateFrom, "dateFrom");
    const dateTo = parseIsoDate(opts?.dateTo, "dateTo");
    return exportBundle({ dateFrom, dateTo, withCrashDumps: opts?.includeCrashDumps, crashDumps: await crashDumpsDir(), windowId: deps.getMainWindow()?.id });
  });

  const crashList = commands.command(CHANNELS.diagnostics.crashList, ({ crashDumps }: { crashDumps: string }) => {
    try {
      const dumps: CrashDumpMeta[] = listCrashDumps(crashDumps);
      return { ok: true as const, dumps };
    } catch (err) {
      log.warn({ err }, "crash-list failed");
      return { ok: false as const, error: "crash-list-failed" as const };
    }
  });

  ipcMain.handle(CHANNELS.diagnostics.crashList, async (e) =>
    admitHostRendererSender(e, CHANNELS.diagnostics.crashList) ? crashList({ crashDumps: await crashDumpsDir() }) : UNAUTHORIZED_FRAME);

  handleCall(
    CHANNELS.logs.tail, ["args"],
    async ({ args }: { args?: { lines?: number; level?: string } }) => {
      try {
        const rawLines = typeof args?.lines === "number" ? args.lines : DEFAULT_TAIL_LINES;
        const lines = Math.min(MAX_TAIL_LINES, Math.max(1, Math.floor(rawLines)));
        const level: LogLevelFilter =
          typeof args?.level === "string" && (VALID_LEVELS as readonly string[]).includes(args.level)
            ? (args.level as LogLevelFilter)
            : "all";
        const out = await tailLogs(lines, level);
        return { ok: true as const, lines: out };
      } catch (err) {
        log.warn({ err }, "logs tail failed");
        return { ok: false as const, error: "logs-tail-failed" as const };
      }
    },
  );
}
