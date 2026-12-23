import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { endedInCrash, readLogRuns, REPORT_LOG_MESSAGES, reportLogLines } from "../error-report-log.js";

const T = Date.UTC(2026, 0, 2, 3, 0, 0);
const row = (pid: number, seconds: number, level: number, msg: string, module = "ave", more: object = {}) =>
  JSON.stringify({ level, time: T + seconds * 1000, pid, hostname: "private-host", module, ...more, msg });

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ave-report-log-")); mkdirSync(join(root, "logs")); mkdirSync(join(root, "dumps", "pending"), { recursive: true }); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const write = (...lines: string[]) => writeFileSync(join(root, "logs", "ave-2026-01-02.log"), `${lines.join("\n")}\n`);
const runs = (pid = 2) => readLogRuns(join(root, "logs"), pid);
const dump = (seconds: number) => {
  const file = join(root, "dumps", "pending", "a.dmp");
  writeFileSync(file, "x");
  utimesSync(file, new Date(T + seconds * 1000), new Date(T + seconds * 1000));
};

describe("log lines of a problem report", () => {
  it("keeps time, level, module and known messages, and nothing an error said", () => {
    write(
      row(2, 0, 30, "boot: starting..."),
      row(2, 1, 50, "could not read /Users/somebody/letter.md with key sk-secret", "tools", { err: { message: "person@example.test" } }),
      row(2, 2, 50, "child process gone for person@example.test"),
      row(2, 3, 50, "x", "Private Project"),
      row(2, 4, 30, "child process gone"),
      row(2, 90, 50, "window failed to load"),
    );
    const lines = reportLogLines(runs().current, T + 10_000);
    expect(lines).toEqual([
      { time: T + 1000, level: "error", module: "tools" },
      { time: T + 2000, level: "error", module: "ave", message: "child process gone" },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/somebody|secret|example|private/iu);
  });

  it("adds the provider's status, class, phase and kind and a process's type, reason and exit code", () => {
    write(
      row(2, 1, 40, 'queryLoop: EARLY-EXIT(stream-error) \u2014 userMessage="secret"', "ave", {
        classification: "network", providerError: { statusCode: 503, urlHost: "private.example", messagePreview: "secret", transport: { phase: "rpc-timeout", kind: "timeout" } },
      }),
      row(2, 2, 50, "child process gone", "ave", { type: "GPU", reason: "crashed", exitCode: 5, serviceName: "secret", name: "secret" }),
      row(2, 3, 50, "main window renderer process gone", "ave", { details: { reason: "oom", exitCode: -536870904 } }),
    );
    const lines = reportLogLines(runs().current);
    expect(lines.map((line) => line.facts)).toEqual([
      ["class network", "status 503", "phase rpc-timeout", "kind timeout"], ["type GPU", "reason crashed", "exit 5"], ["reason oom", "exit -536870904"],
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/secret|private/iu);
  });

  it("drops every value outside the closed lists", () => {
    const text = "/Users/somebody/letter.md";
    write(
      row(2, 1, 40, "queryLoop: EARLY-EXIT(stream-error)", "ave", { classification: text, providerError: { statusCode: text, transport: { phase: text, kind: "constructor" } } }),
      row(2, 2, 50, "child process gone", "ave", { type: text, reason: { text }, exitCode: 1.5 }),
      row(2, 3, 50, "window failed to load", "ave", { type: "GPU", reason: "crashed" }),
    );
    expect(reportLogLines(runs().current).map((line) => line.facts)).toEqual([undefined, undefined, undefined]);
  });

  it("leaves out lines older than a minute", () => {
    write(row(2, 0, 50, "child process gone"), row(2, 70, 50, "window failed to load"));
    expect(reportLogLines(runs().current, T + 71_000).map((line) => line.message)).toEqual(["window failed to load"]);
  });

  it("names only messages the program still logs", () => {
    const sources = (readdirSync("src", { recursive: true, encoding: "utf8" }))
      .filter((file) => file.endsWith(".ts") && !file.includes("__tests__") && !file.endsWith("error-report-log.ts"))
      .map((file) => readFileSync(join("src", file), "utf8"));
    const missing = [...REPORT_LOG_MESSAGES, "shutdown cleanup completed", "app will quit"]
      .filter((message) => !sources.some((source) => source.includes(message)));
    expect(missing).toEqual([]);
  });
});

describe("the run before this one", () => {
  const start = row(1, 0, 30, "boot: production log file sink attached");
  const next = row(2, 100, 30, "boot: production log file sink attached");

  it("crashed when it logged no end and left a dump", () => {
    write(start, row(1, 5, 50, "child process gone"), next);
    expect(endedInCrash(runs().previous, join(root, "dumps"))).toBe(false);
    dump(6);
    expect(endedInCrash(runs().previous, join(root, "dumps"))).toBe(true);
    expect(reportLogLines(runs().previous).map((line) => line.message)).toEqual(["child process gone"]);
  });

  it("did not crash when the dump is older than its last record", () => {
    write(start, row(1, 50, 30, "still running"), next);
    dump(20);
    expect(endedInCrash(runs().previous, join(root, "dumps"))).toBe(false);
  });

  it("did not crash after a normal end, or when the dump is older", () => {
    dump(-10);
    write(start, next);
    expect(endedInCrash(runs().previous, join(root, "dumps"))).toBe(false);
    dump(6);
    write(start, row(1, 5, 30, "app will quit"), next);
    expect(endedInCrash(runs().previous, join(root, "dumps"))).toBe(false);
  });

  it("is found when its start has left the part of the log that is read", () => {
    write(...Array.from({ length: 6_000 }, (_, i) => row(1, i / 100, 30, "x".repeat(100))), next);
    dump(61);
    expect(endedInCrash(runs().previous, join(root, "dumps"))).toBe(true);
  });

  it("is unknown without a log", () => {
    expect(readLogRuns(join(root, "none"), 2)).toEqual({ current: [], previous: [] });
    expect(endedInCrash([], join(root, "dumps"))).toBe(false);
  });
});
