// Temporary, until 2027-01-22: see ../e2e/ui/windows-quit-watch.ts.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quitLogLine, watchWindowsQuit } from "../e2e/ui/windows-quit-watch.js";

/** Listing processes and counting threads takes seconds on a busy machine. */
const REPORT_LIMIT_MS = 150_000;

/** A stand-in application: logs two quit steps, then neither ends nor ends its child, which looks like a service. */
const MAIN = `
  const child = require("node:child_process").spawn(process.execPath,
    ["-e", "setInterval(() => {}, 1000)", "--", "x", "--type=utility", "--utility-sub-type=node.mojom.NodeService", "secret-argument"],
    { stdio: "ignore", detached: true, windowsHide: true });
  child.once("spawn", () => console.log("pids " + process.pid + " " + child.pid));
  process.stdin.once("data", () => {
    console.log("[ave] shutdown: sealed managed child process admission", { reason: "secret-field" });
    console.warn("[ave] shutdown hook failed (x): open 'C:\\\\Users\\\\secret-name\\\\file'");
    console.log("[browser] secret page title");
  });
  setInterval(() => {}, 100);`;

const NAME = basename(process.execPath);
const directories: string[] = [];
const leftovers: number[] = [];
afterEach(() => {
  for (const pid of leftovers.splice(0)) try { process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("the log lines of a quit", () => {
  it("keeps the step and drops what a line adds to it", () => {
    expect(quitLogLine("[ave] shutdown cleanup completed")).toEqual({ module: "ave", step: "shutdown cleanup completed" });
    expect(quitLogLine("[ave] shutdown: interrupted running turns { turns: 1 }")).toEqual({ module: "ave", step: "shutdown: interrupted running turns" });
    expect(quitLogLine("[ave] shutdown: parked card cancel failed: a page title")).toEqual({ module: "ave", step: "shutdown: parked card cancel failed" });
    expect(quitLogLine("[browser] opened a page title")).toEqual({ module: "browser" });
    expect(quitLogLine("  title: 'a page title'")).toBeUndefined();
  });
});

describe.runIf(process.platform === "win32")("the watch on a quit that does not end", { timeout: REPORT_LIMIT_MS + 15_000 }, () => {
  it("names the last step, the processes that are left and whether they did anything", async () => {
    const directory = mkdtempSync(join(tmpdir(), "quit-watch-"));
    directories.push(directory);
    const script = join(directory, "main.cjs");
    const file = join(directory, "results", "quit-watch.txt");
    writeFileSync(script, MAIN);
    // Through a command shell, as the automation starts the application.
    const shell = spawn(`"${process.execPath}" "${script}"`, { shell: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const [data] = await once(shell.stdout, "data");
    const [mainPid, childPid] = String(data).match(/\d+/gu)?.map(Number) ?? [];
    if (!mainPid || !childPid || !shell.pid) throw new Error("The stand-in did not start");
    leftovers.push(mainPid, childPid);

    watchWindowsQuit(() => shell, file, { afterMs: 1_000, listTimeoutMs: 45_000, looksTimeoutMs: 90_000 });
    shell.stdin.write("quit\n");
    await vi.waitFor(() => expect(readFileSync(file, "utf8")).toMatch(/second look/u), { timeout: REPORT_LIMIT_MS, interval: 100 });
    const closed = once(shell, "close");
    process.kill(mainPid, "SIGKILL");
    await closed;

    const text = readFileSync(file, "utf8");
    expect(text).toContain("started process still running");
    expect(text).toMatch(/after \d+ ms \[ave\] shutdown: sealed managed child process admission\n/u);
    expect(text).toMatch(/after \d+ ms \[ave\] shutdown hook failed\n/u);
    expect(text).toMatch(/other log lines: 1, the last one {2}after \d+ ms \[browser\]\n/u);
    expect(text).toMatch(new RegExp(`${mainPid} ${NAME} \\(main process\\), parent ${shell.pid},`, "u"));
    expect(text).toContain(`children the main process still has: ${childPid} ${NAME} (utility node.mojom.NodeService)`);
    expect(text).toMatch(new RegExp(`${mainPid} ${NAME} \\(main process\\): used \\d+ ms CPU, first thread woke up [1-9]\\d* times`, "u"));
    expect(text).toContain("the process ended after all");
    expect(text).not.toMatch(/secret|[\\/]/u);
  });
});
