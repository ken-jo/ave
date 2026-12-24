import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
const require = createRequire(import.meta.url);
const {
  bootReadinessTimestamp,
  launchSucceeded,
  readProductionLogsSince,
  reachedBootReadiness,
  snapshotProductionLogs,
  undrawnInterfaceFailure,
} = require("../../scripts/lib/packaged-smoke-readiness.mjs") as {
  bootReadinessTimestamp: (logText: string) => number | null;
  launchSucceeded: (outcome: { ready: boolean; timedOut: boolean; code: number | null; signal: string | null }) => boolean;
  readProductionLogsSince: (home: string, snapshot: Map<string, number>) => string;
  reachedBootReadiness: (logText: string) => boolean;
  snapshotProductionLogs: (home: string) => Map<string, number>;
  undrawnInterfaceFailure: (logText: string) => string | null;
};

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("packaged launch readiness", () => {
  it("times only a structured readiness entry with a numeric timestamp", () => {
    const log = [
      "unstructured output",
      JSON.stringify({ time: 100, msg: "boot: starting" }),
      JSON.stringify({ time: "200", msg: "boot: ready (38 tools, 0 plugins, 0 mcp)" }),
      JSON.stringify({ time: 300, msg: "boot: ready (38 tools, 0 plugins, 0 mcp)" }),
    ].join("\n");
    expect(bootReadinessTimestamp(log)).toBe(300);
    expect(bootReadinessTimestamp('{"time":100,"msg":"boot: starting"}\n')).toBeNull();
  });
  it.each([
    ["exit zero before boot", { ready: false, timedOut: false, code: 0, signal: null }, false],
    ["boot then timeout", { ready: true, timedOut: true, code: null, signal: "SIGTERM" }, true],
    ["boot then exit zero", { ready: true, timedOut: false, code: 0, signal: null }, true],
    ["boot then exit non-zero", { ready: true, timedOut: false, code: 1, signal: null }, false],
  ] as const)("%s", (_name, outcome, accepted) => {
    expect(launchSucceeded(outcome)).toBe(accepted);
  });

  it("refuses a ready app whose window drew nothing", () => {
    // The records CI logged for a build whose window stayed empty.
    const ready = '{"level":30,"time":1798097012194,"pid":4527,"module":"ave","msg":"boot: ready (53 tools, 0 plugins, 0 mcp)"}\n';
    const loaded = `${ready}{"level":30,"time":1798097012890,"pid":4527,"module":"ave","reason":"bootstrap-complete","msg":"main interface loaded"}\n`;
    const drawn = `${loaded}{"level":30,"time":1798097013300,"pid":4527,"module":"ave","reason":"bootstrap-complete","msg":"main interface drawn"}\n`;
    expect(reachedBootReadiness(loaded)).toBe(true);
    expect(undrawnInterfaceFailure(ready)).toBe("the main window never loaded its page");
    expect(undrawnInterfaceFailure(loaded)).toBe("the main window loaded its page but drew nothing: the app shell never appeared in it");
    expect(undrawnInterfaceFailure(drawn)).toBeNull();
  });

  it("requires a fresh readiness line for the upgrade launch", () => {
    const home = mkdtempSync(join(tmpdir(), "packaged-readiness-"));
    homes.push(home);
    const logs = join(home, "logs");
    mkdirSync(logs);
    const log = join(logs, "ave-2026-09-28.log");
    writeFileSync(log, '{"time":100,"msg":"boot: ready (38 tools, 0 plugins, 0 mcp)"}\n');

    const beforeUpgrade = snapshotProductionLogs(home);
    appendFileSync(log, '{"msg":"boot: starting"}\n');
    expect(reachedBootReadiness(readProductionLogsSince(home, beforeUpgrade))).toBe(false);
    expect(bootReadinessTimestamp(readProductionLogsSince(home, beforeUpgrade))).toBeNull();

    appendFileSync(log, '{"time":300,"msg":"boot: ready (38 tools, 0 plugins, 0 mcp)"}\n');
    expect(reachedBootReadiness(readProductionLogsSince(home, beforeUpgrade))).toBe(true);
    expect(bootReadinessTimestamp(readProductionLogsSince(home, beforeUpgrade))).toBe(300);
  });
});
