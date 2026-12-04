import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sweepMxcBackgroundShells } from "../mxc-background-shell-marker.js";
import { currentMxcRuntimeHost, establishMxcRuntimeRoot } from "../mxc-runtime-root.js";

describe.skipIf(process.platform === "win32")("background shell recovery", () => {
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
});
