import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import { TERMINAL_INPUT_MAX_BYTES, type TerminalSessionRef } from "../../../shared/terminal-session.js";
import { getWindowTerminalBlockTracker } from "../terminal-blocks.js";
import {
  __resetTerminalsForTest, __terminalSessionCountForTest, forceKillAllTerminalsForShutdown,
  killAllTerminals, killTerminal, killTerminalsOwnedBy, setManualShellPreference, setTerminalEmitter,
  spawnTerminal as spawnLane, terminalOwnedBy, terminalTabOwnerWindow, writeTerminal as writeLane,
  type SpawnTerminalOptions,
} from "../pty-manager.js";

withSourceHostResources();

vi.mock("../../../shared/windows-path-facts.js", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("node-pty", () => ({ spawn: (cmd: string, args: string[], opts: unknown) => ptySpawnMock(cmd, args, opts) }));

type DataCb = (chunk: string) => void;
type ExitCb = (e: { exitCode: number; signal?: number }) => void;
class FakePty {
  pid = 9999;
  /** What a test's fake shell does with each write (e.g. redraw its prompt on Ctrl-C). */
  written: string[] = [];
  resized: Array<[number, number]> = [];
  killed = false;
  killSignals: Array<string | undefined> = [];
  private dataCb: DataCb | null = null;
  private exitCbs = new Set<ExitCb>();
  onData(cb: DataCb) {
    this.dataCb = cb;
    return { dispose: () => { this.dataCb = null; } };
  }
  onExit(cb: ExitCb) {
    this.exitCbs.add(cb);
    return { dispose: () => { this.exitCbs.delete(cb); } };
  }
  write(d: string) {
    this.written.push(d);
  }
  resize(c: number, r: number) { this.resized.push([c, r]); }
  kill(signal?: string) {
    this.killed = true;
    this.killSignals.push(signal);
  }
  emitData(chunk: string) { this.dataCb?.(chunk); }
  emitExit(exitCode: number) { for (const cb of [...this.exitCbs]) cb({ exitCode }); }
}
let lastPty: FakePty | null = null;
let spawnedPtys: FakePty[] = [];
const ptySpawnMock = vi.fn<(cmd: string, args: string[], opts: unknown) => FakePty>(() => {
  lastPty = new FakePty();
  spawnedPtys.push(lastPty);
  return lastPty;
});

const nativePlatform = process.platform;
let emitted: Array<{ event: string; payload: unknown; owner: number | null }> = [];
const refs = new Map<string, TerminalSessionRef>();

async function spawnTerminal(options: Omit<SpawnTerminalOptions, "lane" | "purpose">) {
  const reply = await spawnLane({ ...options, lane: "manual", purpose: "workspace" });
  if (reply.ok) refs.set(reply.tabId, reply.session);
  return reply;
}

function writeTerminal(tabId: string, data: string) {
  const ref = refs.get(tabId);
  if (!ref) throw new Error("Test terminal has not spawned.");
  return writeLane(ref, data);
}

beforeEach(() => {
  if (nativePlatform === "win32") Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  vi.stubEnv("SHELL", process.execPath);
  __resetTerminalsForTest();
  setTerminalEmitter((event, payload, owner) => { emitted.push({ event, payload, owner }); });
  emitted = [];
  refs.clear();
  lastPty = null;
  spawnedPtys = [];
  ptySpawnMock.mockClear();
});

afterEach(() => {
  __resetTerminalsForTest();
  if (nativePlatform === "win32") Object.defineProperty(process, "platform", { value: nativePlatform, configurable: true });
  vi.unstubAllEnvs();
});

describe("PTY admission", () => {
  it("B3′ refuses the isolated agent lane before creating or reserving a PTY", async () => {
    const tabId = "terminal:0000000a-1";
    const retiredRequest = { tabId, lane: "agent", ownerWindowId: 7 };
    await expect(spawnLane(retiredRequest as unknown as SpawnTerminalOptions)).resolves.toMatchObject({ ok: false, reason: "bad-request" });
    expect(terminalTabOwnerWindow(tabId)).toBeUndefined();
    expect(ptySpawnMock).not.toHaveBeenCalled();
  });

  it.each(["invalid", ""])("refuses malformed terminal ID %j before spawning", async tabId => {
    await expect(spawnTerminal({ tabId })).resolves.toMatchObject({ ok: false, reason: "bad-request" });
    expect(ptySpawnMock).not.toHaveBeenCalled();
  });
});

describe("pty-manager lifecycle", () => {
  it("retains a closing session and force-kills a PTY that ignores SIGHUP", async () => {
    vi.useFakeTimers();
    try {
      await spawnTerminal({ tabId: "terminal:0000000a-1" });
      const pty = lastPty;
      killTerminal("terminal:0000000a-1");
      expect(pty?.killSignals).toEqual([undefined]);
      expect(__terminalSessionCountForTest()).toBe(1);

      vi.advanceTimersByTime(3_000);
      expect(pty?.killSignals).toEqual([undefined, "SIGKILL"]);

      pty?.emitExit(137);
      expect(__terminalSessionCountForTest()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("killAllTerminals kills every live session", async () => {
    await spawnTerminal({ tabId: "terminal:0000000a-1" });
    await spawnTerminal({ tabId: "terminal:0000000a-2" });
    expect(__terminalSessionCountForTest()).toBe(2);
    const killed = killAllTerminals();
    expect(killed).toBe(2);
    expect(__terminalSessionCountForTest()).toBe(2);
    for (const pty of spawnedPtys) pty.emitExit(0);
    expect(__terminalSessionCountForTest()).toBe(0);
  });

  it("app shutdown sends SIGKILL immediately and awaits definitive exits", async () => {
    await spawnTerminal({ tabId: "terminal:0000000a-1" });
    const pty = lastPty;
    const shutdown = forceKillAllTerminalsForShutdown();
    expect(pty?.killSignals).toEqual(["SIGKILL"]);
    expect(__terminalSessionCountForTest()).toBe(1);
    pty?.emitExit(137);
    await shutdown;
    expect(__terminalSessionCountForTest()).toBe(0);
  });

  it("keeps a closing Windows PTY owned without scheduling a second kill", async () => {
    await spawnTerminal({ tabId: "terminal:0000000a-1" });
    const pty = lastPty;
    const previous = process.platform;
    vi.useFakeTimers();
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      killTerminal("terminal:0000000a-1");
      expect(pty?.killSignals).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(pty?.killSignals).toEqual([undefined]);
      expect(__terminalSessionCountForTest()).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      pty?.emitExit(0);
      expect(__terminalSessionCountForTest()).toBe(0);
    } finally {
      Object.defineProperty(process, "platform", { value: previous, configurable: true });
      vi.useRealTimers();
    }
  });

  it("Windows shutdown waits past console enumeration for definitive exit", async () => {
    await spawnTerminal({ tabId: "terminal:0000000a-1" });
    const pty = lastPty;
    const previous = process.platform;
    vi.useFakeTimers();
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      let settled = false;
      const shutdown = forceKillAllTerminalsForShutdown(1_000).then(count => { settled = true; return count; });
      expect(pty?.killSignals).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(false);
      expect(__terminalSessionCountForTest()).toBe(1);
      pty?.emitExit(0);
      await vi.advanceTimersByTimeAsync(10);
      await expect(shutdown).resolves.toBe(1);
      expect(__terminalSessionCountForTest()).toBe(0);
    } finally {
      Object.defineProperty(process, "platform", { value: previous, configurable: true });
      vi.useRealTimers();
    }
  });

  it.each([0, 1_000, TOOL_TIMEOUT_POLICY.windowsPtyShutdownMs + 1_000])(
    "bounds a stalled Windows shutdown with a requested wait of %s ms", async requestedMs => {
      await spawnTerminal({ tabId: "terminal:0000000a-1" });
      const pty = lastPty;
      const previous = process.platform;
      vi.useFakeTimers();
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      try {
        const waitMs = requestedMs === 0 ? 0 : Math.max(requestedMs, TOOL_TIMEOUT_POLICY.windowsPtyShutdownMs);
        let settled = false;
        const shutdown = forceKillAllTerminalsForShutdown(requestedMs).then(count => { settled = true; return count; });
        if (waitMs > 0) {
          await vi.advanceTimersByTimeAsync(waitMs - 10);
          expect(settled).toBe(false);
          await vi.advanceTimersByTimeAsync(10);
        }
        await expect(shutdown).resolves.toBe(1);
        expect(__terminalSessionCountForTest()).toBe(1);
        pty?.emitExit(0);
      } finally {
        Object.defineProperty(process, "platform", { value: previous, configurable: true });
        vi.useRealTimers();
      }
    },
  );

  it("app shutdown cancels and drains an in-flight spawn", async () => {
    const spawn = spawnTerminal({ tabId: "terminal:0000000a-14" });
    const shutdown = forceKillAllTerminalsForShutdown();
    await expect(spawn).resolves.toMatchObject({ ok: false, reason: "spawn-failed" });
    await expect(shutdown).resolves.toBe(0);
    expect(ptySpawnMock).not.toHaveBeenCalled();
    expect(__terminalSessionCountForTest()).toBe(0);
    await expect(spawnTerminal({ tabId: "terminal:0000000a-12" }))
      .resolves.toMatchObject({ ok: false, reason: "spawn-failed" });
  });
});

describe("pty-manager window ownership (two windows)", () => {
  it("keeps a terminal to the window that spawned it: another window cannot attach, type into, or claim it", async () => {
    expect((await spawnTerminal({ tabId: "terminal:0000000a-1", ownerWindowId: 1 })).ok).toBe(true);
    expect(terminalOwnedBy("terminal:0000000a-1", 1)).toBe(true);
    expect(terminalOwnedBy("terminal:0000000a-1", 2)).toBe(false);
    // The second window's spawn of the same id is refused, and no second shell starts.
    expect(await spawnTerminal({ tabId: "terminal:0000000a-1", ownerWindowId: 2 })).toEqual({
      ok: false,
      reason: "bad-request",
      message: "terminal tab belongs to another window",
    });
    expect(ptySpawnMock).toHaveBeenCalledTimes(1);
    // Its own id in the same window form is its own terminal.
    expect((await spawnTerminal({ tabId: "terminal:0000000b-1", ownerWindowId: 2 })).ok).toBe(true);
    expect(ptySpawnMock).toHaveBeenCalledTimes(2);
  });

  it("addresses every output and exit to the owning window only", async () => {
    const original = await spawnTerminal({ tabId: "terminal:0000000a-1", ownerWindowId: 1 });
    if (!original.ok) throw new Error("expected terminal");
    const first = lastPty!;
    await spawnTerminal({ tabId: "terminal:0000000b-1", ownerWindowId: 2 });
    const second = lastPty!;
    emitted.length = 0;
    first.emitData("from one");
    second.emitData("from two");
    first.emitExit(0);
    expect(emitted.filter(({ event }) => event === "data" || event === "exit").map(({ owner }) => owner)).toEqual([1, 2, 1]);
    // Logical ownership survives shell exit until the trusted tab closes.
    expect(terminalOwnedBy("terminal:0000000a-1", 2)).toBe(false);
    expect(getWindowTerminalBlockTracker(original.session, 1)?.hasExited()).toBe(true);
    expect(getWindowTerminalBlockTracker(original.session, 2)).toBeUndefined();
    expect(await spawnTerminal({ tabId: "terminal:0000000a-1", ownerWindowId: 2 })).toMatchObject({ ok: false, reason: "bad-request" });
    const replacement = await spawnTerminal({ tabId: "terminal:0000000a-1", ownerWindowId: 1 });
    if (!replacement.ok) throw new Error("expected replacement terminal");
    expect(replacement.session.terminalSessionId).not.toBe(original.session.terminalSessionId);
    expect(getWindowTerminalBlockTracker(original.session, 1)).toBeUndefined();
    expect(getWindowTerminalBlockTracker(replacement.session, 1)).toBeDefined();
    killTerminal("terminal:0000000a-1");
    expect(terminalOwnedBy("terminal:0000000a-1", 2)).toBe(true);
  });
});

describe("pty-manager window close (close, then reopen and restore)", () => {
  it("closes a closed window's shells, and the next window's restore of the same id gets a new shell once the old one exits", async () => {
    expect((await spawnTerminal({ tabId: "terminal:0000000a-1", ownerWindowId: 1 })).ok).toBe(true);
    const old = lastPty!;
    expect((await spawnTerminal({ tabId: "terminal:0000000b-1", ownerWindowId: 2 })).ok).toBe(true);
    const otherWindow = lastPty!;

    expect(killTerminalsOwnedBy(1)).toBe(1);
    expect(old.killed).toBe(true);
    expect(otherWindow.killed).toBe(false);
    // The closed window no longer owns the id.
    expect(terminalOwnedBy("terminal:0000000a-1", 3)).toBe(true);

    // The reopened window restores the saved layout under the same id.
    let settled = false;
    const restored = spawnTerminal({ tabId: "terminal:0000000a-1", ownerWindowId: 3 }).then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    await Promise.resolve();
    // Not attached to the dying shell: it waits for it.
    expect(settled).toBe(false);
    old.emitExit(129);
    expect(await restored).toMatchObject({ ok: true, tabId: "terminal:0000000a-1", replayed: false });
    expect(ptySpawnMock).toHaveBeenCalledTimes(3);
    expect(terminalOwnedBy("terminal:0000000a-1", 3)).toBe(true);
    expect(terminalOwnedBy("terminal:0000000a-1", 1)).toBe(false);
  });

  it("cancels a closed window's spawn still starting, and the restore after it starts fresh", async () => {
    const starting = spawnTerminal({ tabId: "terminal:0000000a-2", ownerWindowId: 1 });
    expect(killTerminalsOwnedBy(1)).toBe(1);
    const restored = await spawnTerminal({ tabId: "terminal:0000000a-2", ownerWindowId: 3 });
    expect((await starting).ok).toBe(false);
    expect(restored).toMatchObject({ ok: true, tabId: "terminal:0000000a-2", replayed: false });
    expect(terminalOwnedBy("terminal:0000000a-2", 3)).toBe(true);
  });

  it("drops a waiting restore when its window closes too: no shell starts for a window that is gone", async () => {
    expect((await spawnTerminal({ tabId: "terminal:0000000a-4", ownerWindowId: 1 })).ok).toBe(true);
    const old = lastPty!;
    killTerminalsOwnedBy(1);
    const waiting = spawnTerminal({ tabId: "terminal:0000000a-4", ownerWindowId: 3 });
    // The waiting window holds the id: a third window cannot take it meanwhile.
    expect(terminalOwnedBy("terminal:0000000a-4", 3)).toBe(true);
    expect(terminalOwnedBy("terminal:0000000a-4", 5)).toBe(false);
    expect(killTerminalsOwnedBy(3)).toBe(1);
    expect(await waiting).toEqual({ ok: false, reason: "spawn-failed", message: "terminal spawn cancelled" });
    old.emitExit(129);
    await Promise.resolve();
    expect(ptySpawnMock).toHaveBeenCalledTimes(1);
    expect(__terminalSessionCountForTest()).toBe(0);
    expect(terminalOwnedBy("terminal:0000000a-4", 5)).toBe(true);
  });

  it("clears the wait's deadline timer when the wait is cancelled", async () => {
    vi.useFakeTimers();
    try {
      expect((await spawnTerminal({ tabId: "terminal:0000000a-6", ownerWindowId: 1 })).ok).toBe(true);
      killTerminalsOwnedBy(1);
      // The old shell's SIGKILL escalation timer.
      const before = vi.getTimerCount();
      const waiting = spawnTerminal({ tabId: "terminal:0000000a-6", ownerWindowId: 3 });
      expect(vi.getTimerCount()).toBe(before + 1);
      killTerminalsOwnedBy(3);
      expect(await waiting).toEqual({ ok: false, reason: "spawn-failed", message: "terminal spawn cancelled" });
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses clearly, rather than hanging, when the old shell will not exit", async () => {
    vi.useFakeTimers();
    try {
      expect((await spawnTerminal({ tabId: "terminal:0000000a-3", ownerWindowId: 1 })).ok).toBe(true);
      killTerminalsOwnedBy(1);
      const restored = spawnTerminal({ tabId: "terminal:0000000a-3", ownerWindowId: 3 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await restored).toEqual({
        ok: false,
        reason: "still-closing",
        message: "the previous shell for this tab is still closing",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("pty-manager anti-DoS caps", () => {
  it("refuses to spawn past the concurrent-session cap", async () => {
    const MAX = 16;
    for (let i = 0; i < MAX; i++) {
      const res = await spawnTerminal({ tabId: `terminal:0000000a-${i + 100}` });
      expect(res.ok).toBe(true);
    }
    expect(__terminalSessionCountForTest()).toBe(MAX);
    const over = await spawnTerminal({ tabId: "terminal:0000000a-13" });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.reason).toBe("too-many-terminals");
    // No extra PTY spawned past the cap.
    expect(ptySpawnMock).toHaveBeenCalledTimes(MAX);
  });

  it("replaying an EXISTING tab at the cap is still allowed (does not count as new)", async () => {
    const MAX = 16;
    for (let i = 0; i < MAX; i++) await spawnTerminal({ tabId: `terminal:0000000a-${i + 100}` });
    // Remount of an existing tab replays; must NOT be rejected by the cap.
    const replay = await spawnTerminal({ tabId: "terminal:0000000a-100" });
    expect(replay.ok).toBe(true);
    if (replay.ok) expect(replay.replayed).toBe(true);
  });

  it("drops an oversized single input write instead of streaming it to the PTY", async () => {
    await spawnTerminal({ tabId: "terminal:0000000a-1" });
    const huge = "x".repeat(1024 * 1024 + 1); // 1 byte over the cap
    writeTerminal("terminal:0000000a-1", huge);
    expect(lastPty?.written).not.toContain(huge);
    expect(lastPty?.written.length ?? 0).toBe(0);
    // A normal write still passes.
    writeTerminal("terminal:0000000a-1", "ls\n");
    expect(lastPty?.written).toContain("ls\n");
  });

  it("counts the input cap in UTF-8 bytes, the same cap a view holds typed-ahead input to", async () => {
    await spawnTerminal({ tabId: "terminal:0000000a-1" });
    const exact = `${"가".repeat(Math.floor(TERMINAL_INPUT_MAX_BYTES / 3))}${"a".repeat(TERMINAL_INPUT_MAX_BYTES % 3)}`;
    expect(Buffer.byteLength(exact, "utf-8")).toBe(TERMINAL_INPUT_MAX_BYTES);
    writeTerminal("terminal:0000000a-1", `${exact}b`);
    expect(lastPty?.written.length ?? 0).toBe(0);
    writeTerminal("terminal:0000000a-1", exact);
    expect(lastPty?.written).toContain(exact);
  });
});

describe("host shell settings and replay", () => {
  const tabId = "terminal:abcdabcd-1";
  it("preserves the configured host interpreter with its real profile", async () => {
    vi.stubEnv("HOME", tmpdir());
    vi.stubEnv("SHELL", process.execPath);
    vi.stubEnv("ZDOTDIR", "/synthetic/shell-profile");
    try {
      const result = await spawnLane({ tabId, lane: "manual", purpose: "workspace", ownerWindowId: 8, cwd: tmpdir() });
      expect(result).toMatchObject({ ok: true, session: { lane: "manual", substrate: "host", shellIntegration: false, integrationUnavailableReason: expect.any(String) } });
      expect(ptySpawnMock.mock.calls[0]?.[0]).toBe(process.execPath);
      expect(ptySpawnMock.mock.calls[0]?.[2]).toMatchObject({ env: { HOME: tmpdir(), ZDOTDIR: "/synthetic/shell-profile" } });
      if (!result.ok) throw new Error("expected host terminal");
      expect(writeLane(result.session, "echo user\r")).toEqual({ ok: true });
    } finally { vi.unstubAllEnvs(); }
  });

  it("starts the shell the user set for terminals, and fails to start rather than fall back when it is not a file", async () => {
    vi.stubEnv("SHELL", "/bin/sh");
    try {
      let preferred = process.execPath;
      setManualShellPreference(() => preferred);
      const started = await spawnLane({ tabId, lane: "manual", purpose: "workspace", ownerWindowId: 8, cwd: tmpdir() });
      expect(started).toMatchObject({ ok: true, session: { lane: "manual" } });
      expect(ptySpawnMock.mock.calls.at(-1)?.[0]).toBe(process.execPath);
      killTerminal(tabId);
      __resetTerminalsForTest();

      // The setting is read at each start.
      preferred = join(tmpdir(), "ave-no-such-shell");
      setManualShellPreference(() => preferred);
      const spawned = ptySpawnMock.mock.calls.length;
      const refused = await spawnLane({ tabId, lane: "manual", purpose: "workspace", ownerWindowId: 8, cwd: tmpdir() });
      expect(refused).toMatchObject({ ok: false, reason: "spawn-failed" });
      if (refused.ok) throw new Error("expected the missing shell to fail the start");
      expect(refused.message).toContain(`the shell set for terminals is not a file: ${preferred}`);
      // Nothing was started in its place: not the login shell, not anything.
      expect(ptySpawnMock.mock.calls).toHaveLength(spawned);
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps UTF-8 byte counts and whole lines through ring compaction and oversized writes", async () => {
    vi.stubEnv("SHELL", process.execPath);
    try {
      const request = { tabId, lane: "manual", purpose: "workspace", ownerWindowId: 8 } as const;
      const first = await spawnLane({ ...request, cwd: tmpdir() });
      if (!first.ok) throw new Error("expected host terminal");
      const replay = async () => {
        const reply = await spawnLane(request);
        if (!reply.ok) throw new Error("expected a replay");
        return reply.scrollback;
      };
      const row = (i: number) => `${String(i).padStart(4, "0")}😀${"x".repeat(246)}\r\n`; // 256 UTF-8 bytes
      for (let i = 0; i < 8192; i++) lastPty?.emitData(row(i));
      // Exactly 4096 rows remain. The first is dropped from replay as a possibly cut line.
      const expected = Array.from({ length: 4095 }, (_, i) => row(i + 4097)).join("");
      expect(await replay()).toBe(expected);
      expect(await replay()).toBe(expected);
      const full = "😀".repeat(1024 * 1024 / 4);
      lastPty?.emitData(`😀${full}`);
      expect(await replay()).toBe(full);
      lastPty?.emitData(`${full}x`);
      expect(await replay()).toBe(`${full.slice(2)}x`);
    } finally { vi.unstubAllEnvs(); }
  });

  it("replays a host ring that lost its front from a whole line, and nothing to a view that kept its terminal", async () => {
    vi.stubEnv("SHELL", process.execPath);
    try {
      const first = await spawnLane({ tabId, lane: "manual", purpose: "workspace", ownerWindowId: 8, cwd: tmpdir() });
      if (!first.ok) throw new Error("expected host terminal");
      const replayOf = async (replay?: boolean): Promise<string> => {
        emitted = [];
        const reply = await spawnLane({ tabId, lane: "manual", purpose: "workspace", ownerWindowId: 8, ...(replay === undefined ? {} : { replay }) });
        expect(reply).toMatchObject({ ok: true, replayed: true });
        // The output comes with the reply, as history, and not as output of the running shell.
        expect(emitted.filter((entry) => "chunk" in (entry.payload as object))).toEqual([]);
        return reply.ok && reply.scrollback !== undefined ? reply.scrollback : "";
      };
      // Nothing dropped yet: the replay is the output as written, first partial line included.
      lastPty?.emitData("partial-");
      lastPty?.emitData("line\r\nnext\r\n");
      expect(await replayOf()).toBe("partial-line\r\nnext\r\n");
      // Enough output to push the first chunks out of the ring; lines are numbered so a cut one is recognisable.
      const line = (index: number): string => `row-${String(index).padStart(6, "0")}-${"x".repeat(100)}\r\n`;
      let index = 0;
      for (let chunk = 0; chunk < 400; chunk++) {
        let text = "";
        for (let rows = 0; rows < 37; rows++) text += line(index++);
        // Chunk boundaries fall mid-line, as PTY reads do.
        lastPty?.emitData(text.slice(0, -50));
        lastPty?.emitData(text.slice(-50));
      }
      const replay = await replayOf();
      expect(Buffer.byteLength(replay)).toBeLessThanOrEqual(1024 * 1024);
      expect(Buffer.byteLength(replay)).toBeGreaterThan(512 * 1024);
      const rows = replay.split("\r\n");
      expect(rows.at(-1)).toBe("");
      for (const row of rows.slice(0, -1)) expect(row).toMatch(/^row-\d{6}-x{100}$/);
      expect(rows.at(-2)).toBe(line(index - 1).trimEnd());
      // A view that kept its xterm re-attaches without a second copy of that output.
      expect(await replayOf(false)).toBe("");
      expect(ptySpawnMock).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it("reserves host ownership after interpreter failure", async () => {
    vi.stubEnv("SHELL", "/missing/interactive-shell");
    try {
      expect((await spawnLane({ tabId, lane: "manual", purpose: "workspace", ownerWindowId: 8 })).ok).toBe(false);
      expect(terminalTabOwnerWindow(tabId)).toBe(8);
      expect(await spawnLane({ tabId, lane: "manual", purpose: "workspace", ownerWindowId: 9 })).toMatchObject({ ok: false, reason: "bad-request" });
    } finally { vi.unstubAllEnvs(); }
  });

  it("refuses host input addressed to a retired terminal incarnation", async () => {
    vi.stubEnv("SHELL", process.execPath);
    try {
      const host = await spawnLane({ tabId, lane: "manual", purpose: "workspace", ownerWindowId: 8 });
      if (!host.ok) throw new Error("expected host terminal");
      expect(writeLane({ ...host.session, terminalSessionId: "retired" }, "bad")).toEqual({ ok: false, error: "stale-terminal-session" });
      expect(lastPty!.written).toEqual([]);
      expect(writeLane(host.session, "echo user\r")).toEqual({ ok: true });
      expect(lastPty!.written).toEqual(["echo user\r"]);
    } finally { vi.unstubAllEnvs(); }
  });

});
