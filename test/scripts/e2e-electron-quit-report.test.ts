import { spawn } from "node:child_process";
import { once } from "node:events";
import { basename } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reportElectronQuit } from "../e2e/ui/electron-quit-report.js";

const NODE_NAME = basename(process.execPath);
/**
 * On Windows, Node ends a child with its parent unless it is detached. Elsewhere it stays in the group of its parent.
 * Starts a child that keeps the inherited output pipe open, prints its id, and then ends with code 7 or stays.
 */
const parent = (stays: boolean) => `
  const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "secret-argument"],
    { stdio: ["ignore", "inherit", "inherit"], detached: process.platform === "win32", windowsHide: true });
  child.once("spawn", () => process.stdout.write(child.pid + "\\n", () => { ${stays ? "" : "process.exit(7);"} }));
  ${stays ? "setInterval(() => {}, 1000);" : ""}`;

/** Starting processes and listing them can be slow on a busy runner. A line can wait for a whole listing. */
const LIST_LIMIT_MS = 30_000;
const LINE_LIMIT_MS = LIST_LIMIT_MS + 5_000;

const leftovers = new Set<number>();
afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of leftovers) try { process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ }
  leftovers.clear();
});

function start(stays: boolean, reportAfterMs: number) {
  const lines: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((text) => { lines.push(String(text)); return true; });
  const app = spawn(process.execPath, ["-e", parent(stays)], { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  if (app.pid) leftovers.add(app.pid);
  const holder = once(app.stdout, "data").then(([data]) => { const pid = Number(String(data)); leftovers.add(pid); return pid; });
  reportElectronQuit(app, reportAfterMs, LIST_LIMIT_MS);
  const line = (part: string) => vi.waitFor(() => {
    const found = lines.find((entry) => entry.includes(part));
    if (!found) throw new Error(`no line with ${part}: ${lines.join("")}`);
    return found;
  }, { timeout: LINE_LIMIT_MS, interval: 20 });
  return { app, holder, line, lines };
}

describe("the report of a test application's quit", { timeout: 3 * LINE_LIMIT_MS + 5_000 }, () => {
  it("tells a process that ended from the child that holds its pipes, by name only", async () => {
    const { holder, line, lines } = start(false, 1_500);
    expect(await line("process ended")).toMatch(/^\[electron:quit\] process ended: code 7 \(\d+ ms\)\n$/u);
    await line("process ended, output pipes still open");
    expect(await line("children alive")).toContain(NODE_NAME);
    process.kill(await holder, "SIGKILL");
    await line("output pipes closed");
    expect(lines.join("")).not.toMatch(/secret-argument|[\\/]/u);
  });

  it("says that a process that does not end is still running, then names its signal", async () => {
    const { app, holder, line } = start(true, 1_500);
    await line("process still running, output pipes still open");
    expect(await line("children alive")).toContain(NODE_NAME);
    app.kill("SIGKILL");
    expect(await line("process ended")).toContain("process ended: signal SIGKILL");
    process.kill(await holder, "SIGKILL");
    await line("output pipes closed");
  });

  it("names the outcome of a process that ended before the quit was asked for", async () => {
    const { app, holder, line } = start(true, 60_000);
    const pid = await holder;
    app.kill("SIGKILL");
    await line("process ended");
    reportElectronQuit(app, 60_000);
    expect(await line("already ended")).toContain("process had already ended: signal SIGKILL");
    process.kill(pid, "SIGKILL");
    await line("output pipes closed");
  });

  it("writes no waiting report once the pipes are closed", async () => {
    const { app, holder, line, lines } = start(true, 1_000);
    process.kill(await holder, "SIGKILL");
    app.kill("SIGKILL");
    await line("output pipes closed");
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(lines.filter((entry) => /still open|children/u.test(entry))).toEqual([]);
  });
});
