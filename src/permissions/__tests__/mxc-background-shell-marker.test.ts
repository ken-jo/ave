import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { recoverBackgroundShellTranscripts } from "../../boot/steps/sandbox-init.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { sweepMxcBackgroundShells } from "../mxc-background-shell-marker.js";
import { currentMxcRuntimeHost, establishMxcRuntimeRoot } from "../mxc-runtime-root.js";

describe.skipIf(process.platform === "win32")("background shell recovery", () => {
  it.each([
    ["linux", "own"], ["darwin", "own"], ["darwin", "exited instance's"], ["darwin", "earlier version's shared"],
  ] as const)("the boot step settles the saved handle and checkpoint on %s, from the %s root", async (platform, where) => {
    const cacheHome = realpathSync.native(await mkdtemp(join(tmpdir(), "background-shell-transcript-")));
    const host = { ...currentMxcRuntimeHost(), platform, cacheHome, processExists: () => false, processStart: () => null };
    const runnerPid = 54321;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid !== -runnerPid || signal !== 0) throw new Error("Unexpected process signal");
      throw Object.assign(new Error("No group"), { code: "ESRCH" });
    });
    try {
      const repository = new SessionRepository({ aveDir: cacheHome });
      const handle = { sessionId: "6e32bdf1-085f-4cea-8f3a-947755d5d237", shellId: "c947755d-52e5-4fbd-a241-2c0b70197dec" };
      const running = { backgrounded: true, shellId: handle.shellId, status: "running", hint: "Read with bash_output" };
      const row = { role: "tool_result", toolName: "bash", toolUseId: "work", content: `${JSON.stringify(running)}\n\nDirectory notes` };
      const other = { ...row, toolUseId: "other", content: JSON.stringify({ ...running, shellId: "different-shell" }) };
      await repository.saveSession(handle.sessionId, [row, other]);
      await repository.saveCheckpointSnapshot(handle.sessionId, 1, [row, other]);
      const own = establishMxcRuntimeRoot(host);
      // macOS: another process's root, whose lock nobody holds, or the shared parent an earlier version used.
      let root = own;
      if (where === "exited instance's") {
        root = join(dirname(own), "0000beef");
        await writeFile(`${root}.lock`, "", { mode: 0o600 });
        await mkdir(root, { mode: 0o700 });
      } else if (where === "earlier version's shared") root = dirname(own);
      const staging = join(root, "shell-ABC123");
      await mkdir(staging, { mode: 0o700 });
      const marker = join(staging, "background-owner.json");
      await writeFile(marker, JSON.stringify({ handle,
        owner: { pid: 54320, start: "previous-owner" },
        runner: { pid: runnerPid, start: "previous-launcher" }, executable: process.execPath,
      }), { mode: 0o600 });
      await recoverBackgroundShellTranscripts([repository], host);
      const reopened = new SessionRepository({ aveDir: cacheHome });
      const expected = {
        ...row, content: `${JSON.stringify({ backgrounded: true, shellId: handle.shellId, status: "interrupted",
          reason: "host-exit", recovery: platform === "linux" ? "exit-confirmed" : "exit-unverified",
          disposition: "interrupted (app exited)" })}\n\nDirectory notes`,
      };
      expect(reopened.loadSession(handle.sessionId)).toMatchObject([expected, other]);
      expect(reopened.loadCheckpointSnapshot(handle.sessionId, 1)).toMatchObject([expected, other]);
      if (platform === "linux") await expect(stat(staging)).rejects.toMatchObject({ code: "ENOENT" });
      else expect((await stat(marker)).isFile()).toBe(true);
    } finally {
      kill.mockRestore();
      await rm(cacheHome, { recursive: true, force: true });
    }
  });

  it.each(["linux", "darwin"] as const)(
    "BG10 BG11 keeps an unproven staging marker on %s without signaling or re-adopting the group",
    async (platform) => {
      const cacheHome = realpathSync.native(await mkdtemp(join(tmpdir(), "background-shell-recovery-")));
      const runnerPid = 54321;
      const host = { ...currentMxcRuntimeHost(), platform, cacheHome,
        processExists: () => false, processStart: () => null };
      const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid !== -runnerPid || signal !== 0) throw new Error("Unexpected process signal");
        return true;
      });
      try {
        const root = establishMxcRuntimeRoot(host);
        const staging = join(root, "shell-ABC123");
        await mkdir(staging, { mode: 0o700 });
        const marker = join(staging, "background-owner.json");
        await writeFile(marker, JSON.stringify({
          owner: { pid: 54320, start: "previous-owner" },
          runner: { pid: runnerPid, start: "previous-launcher" },
          executable: process.execPath,
        }), { mode: 0o600 });
        await sweepMxcBackgroundShells(host);
        expect((await stat(marker)).isFile()).toBe(true);
        expect(kill.mock.calls).toEqual(platform === "linux" ? [[-runnerPid, 0]] : []);
        if (platform === "linux") {
          kill.mockImplementation(() => { throw Object.assign(new Error("No group"), { code: "ESRCH" }); });
          await sweepMxcBackgroundShells(host);
          await expect(stat(staging)).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally {
        kill.mockRestore();
        await rm(cacheHome, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "darwin")("recovers the other roots' shells when one kept root cannot be listed", async () => {
    const cacheHome = realpathSync.native(await mkdtemp(join(tmpdir(), "background-shell-unlisted-")));
    const host = { ...currentMxcRuntimeHost(), platform: "darwin" as const, cacheHome, processExists: () => false, processStart: () => null };
    const parent = dirname(establishMxcRuntimeRoot(host));
    // Two exited processes' roots, whose locks nobody holds: the first cannot be listed, the second has a shell.
    const unlisted = join(parent, "0000aaaa");
    const kept = join(parent, "0000bbbb");
    try {
      for (const root of [unlisted, kept]) {
        await writeFile(`${root}.lock`, "", { mode: 0o600 });
        await mkdir(root, { mode: 0o700 });
      }
      const staging = join(kept, "shell-ABC123");
      await mkdir(staging, { mode: 0o700 });
      const handle = { sessionId: "6e32bdf1-085f-4cea-8f3a-947755d5d237", shellId: "c947755d-52e5-4fbd-a241-2c0b70197dec" };
      await writeFile(join(staging, "background-owner.json"), JSON.stringify({ handle,
        owner: { pid: 54320, start: "previous-owner" }, runner: { pid: 54321, start: "previous-launcher" }, executable: process.execPath,
      }), { mode: 0o600 });
      await chmod(unlisted, 0o000);
      const published: unknown[] = [];
      await sweepMxcBackgroundShells(host, async (recovered) => { published.push(recovered); });
      expect(published).toEqual([handle]);
    } finally {
      await chmod(unlisted, 0o700).catch(() => undefined);
      await rm(cacheHome, { recursive: true, force: true });
    }
  });
});
