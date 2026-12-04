import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { recoverBackgroundShellTranscripts } from "../../boot/steps/sandbox-init.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { recordMxcBackgroundShell, restoreMxcBackgroundShellPortPolicies, sweepMxcBackgroundShells } from "../mxc-background-shell-marker.js";
import { reserveTailnetListenerPort } from "../../shared/tailnet-listener-port.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { holdSeatbeltLocalPortPolicy } from "../seatbelt-local-ports.js";
import { currentMxcRuntimeHost, establishMxcRuntimeRoot } from "../mxc-runtime-root.js";

describe.skipIf(process.platform === "win32")("background shell recovery", () => {
  it.each(["linux", "darwin"] as const)("the boot step settles the saved handle and checkpoint on %s", async (platform) => {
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
      const staging = join(establishMxcRuntimeRoot(host), "shell-ABC123");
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

  it.each(["reboot", "periodic exit proof"] as const)("releases the recovered listener policy on %s", async (retirement) => {
    const cacheHome = realpathSync.native(await mkdtemp(join(tmpdir(), "background-shell-port-recovery-")));
    const bootSession = "00becc52-6637-4b6c-af1c-1166f8a7cb35";
    const nextBoot = "755bb091-2085-40b1-94df-e9d68818cb33";
    const host = { ...currentMxcRuntimeHost(), platform: "darwin" as const, cacheHome,
      darwinBootSession: () => bootSession, processExists: () => false,
      processStart: (pid: number) => `start-${pid}` };
    const workload = { pid: 54322, label: "dev.ave.holder.shell.00112233445566778899aabbccddeeff" };
    const allowed = 31_982;
    const refused = 31_983;
    const policy = holdSeatbeltLocalPortPolicy(31_984, [allowed]);
    const isAbsent = vi.fn(async () => false);
    const restarted = retirement === "reboot" ? { ...host, darwinBootSession: () => nextBoot } : host;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const staging = join(establishMxcRuntimeRoot(host), "shell-ABCD12");
      await mkdir(staging, { mode: 0o700 });
      recordMxcBackgroundShell(staging, 54321, process.execPath, undefined, policy, workload, host);
      expect(JSON.parse(await readFile(join(staging, "background-owner.json"), "utf8"))).toMatchObject({
        bootSession, workload: { ...workload, start: "start-54322" },
      });
      expect(() => reserveTailnetListenerPort(refused)).toThrow("isolated command block");

      policy.release();
      await restoreMxcBackgroundShellPortPolicies(restarted, isAbsent);
      if (retirement === "reboot") {
        expect(isAbsent).not.toHaveBeenCalled();
      } else {
        expect(isAbsent).toHaveBeenCalledWith(workload.label);
        expect(() => reserveTailnetListenerPort(refused)).toThrow("isolated command block");
        expect(() => reserveTailnetListenerPort(policy.proxyPort)).toThrow("isolated command block");
        reserveTailnetListenerPort(allowed)();
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mxcMacPortPolicyRecoveryPollMs);
        expect(() => reserveTailnetListenerPort(refused)).toThrow("isolated command block");
        isAbsent.mockResolvedValue(true);
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mxcMacPortPolicyRecoveryPollMs);
      }
      reserveTailnetListenerPort(refused)();
      reserveTailnetListenerPort(policy.proxyPort)();
    } finally {
      policy.release();
      isAbsent.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mxcMacPortPolicyRecoveryPollMs);
      vi.useRealTimers();
      await rm(cacheHome, { recursive: true, force: true });
    }
  });
});
