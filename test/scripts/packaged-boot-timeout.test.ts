import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";

interface Row { name: string; pid: number; parentPid: number; commandLine: string | null; createdAt: number }
const { describeBootTimeout, listWindowsProcesses } = createRequire(import.meta.url)(
  "../../scripts/lib/packaged-boot-timeout.mjs",
) as {
  describeBootTimeout: (input: {
    logText: string; timedOutAt: number; rootPid: number; listProcesses: () => Promise<Row[]>; now?: () => number;
  }) => Promise<string>;
  listWindowsProcesses: (timeoutMs: number) => Promise<Row[]>;
};

const lastLine = JSON.stringify({ time: 7_970, msg: "memory lifecycle pass" });
const base = { logText: `${JSON.stringify({ time: 1_000, msg: "boot: starting" })}\n${lastLine}\n`, timedOutAt: 12_000, rootPid: 10 };
const app: Row = { name: "Ave.exe", pid: 10, parentPid: 1, commandLine: '"C:\\Program Files\\Ave\\Ave.exe"', createdAt: 0 };
const child = (commandLine: string | null, over: Partial<Row> = {}): Row =>
  ({ name: "wxc-exec.exe", pid: 11, parentPid: 10, commandLine, createdAt: 8_000, ...over });
const report = (processes: Row[], logText = base.logText) =>
  describeBootTimeout({ ...base, logText, listProcesses: async () => processes, now: () => 13_500 });
const rows = async (...children: Row[]) => (await report([app, ...children])).split("\n").slice(2);

describe("boot time-out report", () => {
  it("gives the silence before the time-out, the last line and what still runs", async () => {
    expect(await report([app, child('"C:\\a b\\wxc-exec.exe" --probe')])).toBe([
      `last log line 4030 ms before the time-out: ${lastLine}`,
      "child processes (name, first switch, age):",
      "  wxc-exec.exe --probe 5.5 s",
    ].join("\n"));
  });

  it.each([
    ['"C:\\a b\\wxc-exec.exe" --dry-run C:\\alice\\config.json', "--dry-run "],
    ["C:\\a b\\wxc-exec.exe --probe", "--probe "],
    ["wxc-exec --probe", "--probe "],
    ['"C:\\x\\wxc-exec.exe" --type=utility --user-data-dir=C:\\alice', "--type=utility "],
    ['"C:\\x\\wxc-exec.exe" --token=abc', ""],
    ['"C:\\x\\wxc-exec.exe" --home=C:\\alice --probe', ""],
    ['"C:\\x\\wxc-exec.exe" C:\\alice\\config.json --probe', ""],
    ["wxc-exec C:\\alice\\wxc-exec.exe --probe", ""],
    ["other --probe", ""],
    ['"C:\\x\\wxc-exec.exe', ""],
    [null, ""],
  ])("shows of %s only a plain first switch", async (commandLine, shown) => {
    expect(await rows(child(commandLine))).toEqual([`  wxc-exec.exe ${shown}5.5 s`]);
  });

  it("follows children of children and leaves out strangers and reused ids", async () => {
    expect(await rows(
      child("wxc-exec --probe"),
      child(null, { name: "conhost.exe", pid: 12, parentPid: 11, createdAt: 13_000 }),
      child(null, { name: "stranger.exe", pid: 13, parentPid: 1 }),
      child(null, { name: "older.exe", pid: 14, parentPid: 11, createdAt: 7_000 }),
    )).toEqual(["  wxc-exec.exe --probe 5.5 s", "  conhost.exe 0.5 s"]);
  });

  it("tells no children, a gone app and an empty or cut log apart", async () => {
    expect(await report([app])).toContain("\nno child processes");
    expect(await report([])).toContain("the app process is gone");
    expect(await report([app], "")).toMatch(/^no log line\n/u);
    expect(await report([app], '{"time":1'))
      .toMatch(/^last log line at an unknown time: \{"time":1\n/u);
  });

  it("keeps the log part when the listing fails and never throws", async () => {
    const failed = await describeBootTimeout({ ...base, listProcesses: () => Promise.reject(new Error("no answer within 5000 ms")) });
    expect(failed).toBe(`last log line 4030 ms before the time-out: ${lastLine}\nchild processes not listed: no answer within 5000 ms`);
    expect(await describeBootTimeout({ ...base, listProcesses: async () => null as never })).toContain("time-out report failed");
  });

  it.runIf(process.platform === "win32")("lists a real child process and gives up at its limit", async () => {
    const idle = spawn(process.execPath, ["--no-warnings", "-e", "setInterval(() => {}, 1000)"], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "ignore", windowsHide: true,
    });
    try {
      await once(idle, "spawn");
      const listed = await describeBootTimeout({
        ...base, rootPid: process.pid, listProcesses: () => listWindowsProcesses(30_000),
      });
      expect(listed).toMatch(new RegExp(`^ {2}${basename(process.execPath)} --no-warnings \\d+\\.\\d s$`, "mu"));
      expect(listed).not.toContain("setInterval");
      await expect(listWindowsProcesses(1)).rejects.toThrow("no answer within 1 ms");
    } finally {
      idle.kill();
    }
  }, 60_000);
});
