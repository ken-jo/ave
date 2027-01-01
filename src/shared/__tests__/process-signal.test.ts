import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forceKillManagedChildProcess, forceKillManagedChildProcesses, trackManagedChildProcess } from "../../main/managed-child-processes.js";
import { terminateChildProcess } from "../../tools/terminate-child-process.js";
import { killChild, signalProcess, signalProcessGroup } from "../process-signal.js";

/** A made-up child: nothing here starts or signals a real process. */
function child(pid: unknown) {
  const kill = vi.fn((_signal?: NodeJS.Signals) => true);
  return Object.assign(new EventEmitter(), { pid: pid as number | undefined, exitCode: null, signalCode: null, killed: false, kill });
}

const UNUSABLE = [undefined, null, Number.NaN, 0, -1, -4_242, 1, 1.5, Number.POSITIVE_INFINITY, "4242"];
let sent: ReturnType<typeof vi.spyOn>;

beforeEach(() => { sent = vi.spyOn(process, "kill").mockImplementation(() => true); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("signals", () => {
  it.each(UNUSABLE)("sends nothing for the number %s", (pid) => {
    const never = child(pid);
    expect(killChild(never, "SIGKILL")).toBe(false);
    expect(never.kill).not.toHaveBeenCalled();
    for (const send of [signalProcess, signalProcessGroup]) {
      expect(() => send(pid as number, "SIGKILL")).toThrow(expect.objectContaining({ code: "ESRCH" }));
    }
    expect(sent).not.toHaveBeenCalled();
  });

  it("sends to a started process and to its group", () => {
    const started = child(4_242);
    expect(killChild(started, "SIGTERM")).toBe(true);
    expect(started.kill).toHaveBeenCalledWith("SIGTERM");
    signalProcess(4_242, "SIGTERM");
    signalProcessGroup(4_242, "SIGKILL");
    expect(sent.mock.calls).toEqual([[4_242, "SIGTERM"], [-4_242, "SIGKILL"]]);
  });

  it.each(["win32", "linux", "darwin"] as const)("leaves a managed child that never started alone on %s", async (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const single = child(undefined);
    await forceKillManagedChildProcess(single as unknown as ChildProcess, "test");
    const swept = child(undefined);
    const untrack = trackManagedChildProcess(swept as unknown as ChildProcess, { label: "never-started", killProcessGroup: true });
    forceKillManagedChildProcesses("test");
    untrack();
    vi.useFakeTimers();
    const ended = child(undefined);
    const delivered: boolean[] = [];
    terminateChildProcess(ended as never, 10, { processGroup: true, onSignal: (_name, arrived) => { delivered.push(arrived); } });
    vi.advanceTimersByTime(20);
    expect(delivered).toEqual([false, false]);
    for (const never of [single, swept, ended]) expect(never.kill).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
  });
});

/** Files that stop something other than a Node child, or themselves. */
const OTHER_KILLS: Record<string, string> = {
  "shared/process-signal.ts": "the helper",
  "main/terminal/pty-kill.ts": "a terminal, which exists only once its process runs",
  "permissions/mxc-native-process.ts": "the sandbox SDK's object, which holds a native handle",
  "plugins/isolation/plugin-child-stdin.ts": "the child process itself, by its own number",
};

it("keeps every other signal in src behind the helper", () => {
  const src = join(import.meta.dirname, "..", "..");
  const direct: string[] = [];
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    const name = relative(src, file).replaceAll("\\", "/");
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/u.test(name) || /__tests__|__probes__|\.test\./u.test(name) || name in OTHER_KILLS) continue;
    const text = readFileSync(file, "utf8");
    // `manager.kill` stops a shell by its id, `ops.kill` is an injected step that ends in the helper, `terminal.kill` and `mcp.kill` are the
    // renderer's calls to the host. Signal 0 only asks.
    for (const { 0: found, index } of text.matchAll(/process\s*\.\s*kill\b|\w+[)\]!]*\s*\??\.\s*kill(?:\?\.|\.(?:call|apply|bind))?\(|\[\s*["'`]kill["'`]\s*\]/gu)) {
      if (/^process\.kill\([^()]*, 0\)/u.test(text.slice(index))) continue;
      if (!/^(?:manager|ops|terminal|mcp)\b/u.test(found)) direct.push(`${name}:${text.slice(0, index).split("\n").length} ${found}`);
    }
  }
  expect(direct).toEqual([]);
});
