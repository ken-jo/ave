import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { currentMxcRuntimeHost, establishMxcRuntimeRoot } from "../mxc-runtime-root.js";
import { recordMxcBackgroundShell } from "../mxc-background-shell-marker.js";

const probes = vi.hoisted(() => ({
  sync: vi.fn(() => "owner\n"),
  run: vi.fn((_file: string, _args: string[], _options: unknown, done: (error: Error | null, stdout: string) => void) => {
    queueMicrotask(() => done(null, "runner\n"));
  }),
}));
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), execFileSync: probes.sync, execFile: probes.run,
}));

it.runIf(process.platform === "darwin")("retries a missing start, caches only self and proves each new runner asynchronously", async () => {
  const root = establishMxcRuntimeRoot();
  const staging = mkdtempSync(join(root, "shell-"));
  try {
    probes.sync.mockClear().mockReturnValueOnce("  ");
    expect(currentMxcRuntimeHost().processStart(process.pid)).toBeNull();
    expect(currentMxcRuntimeHost().processStart(process.pid)).toBe("owner");
    expect(currentMxcRuntimeHost().processStart(process.pid)).toBe("owner");
    expect(probes.sync).toHaveBeenCalledTimes(2);
    const runner = process.pid + 1;
    for (let i = 0; i < 2; i++) await recordMxcBackgroundShell(staging, runner, process.execPath);
    expect(probes.run).toHaveBeenCalledTimes(2);
    expect(probes.run).toHaveBeenCalledWith("/bin/ps", ["-o", "lstart=", "-p", String(runner)],
      expect.objectContaining({ env: { LC_ALL: "C", TZ: "UTC" }, timeout: 5_000 }), expect.any(Function));
    expect(JSON.parse(readFileSync(join(staging, "background-owner.json"), "utf8"))).toMatchObject({
      owner: { pid: process.pid, start: "owner" }, runner: { pid: runner, start: "runner" },
    });
    probes.run.mockImplementationOnce((_file, _args, _options, done) => done(new Error("missing"), "runner"));
    await expect(recordMxcBackgroundShell(staging, runner, process.execPath)).rejects.toThrow("owner could not be proved");
    expect(probes.sync).toHaveBeenCalledTimes(2);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")("does not recreate staging when the shell is revoked during the runner probe", async () => {
  const staging = mkdtempSync(join(establishMxcRuntimeRoot(), "shell-"));
  const controller = new AbortController();
  const pending = recordMxcBackgroundShell(staging, process.pid + 1, process.execPath, undefined, controller.signal);
  controller.abort(new Error("revoked"));
  rmSync(staging, { recursive: true, force: true });
  await expect(pending).rejects.toThrow("revoked");
  expect(existsSync(staging)).toBe(false);
});
