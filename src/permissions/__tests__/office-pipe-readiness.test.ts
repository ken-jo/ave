import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { OFFICE_GREETING_HEX, OfficePipeReadinessError, prepareOfficePipeCleanup, waitForOfficePipe } from "../../__tests__/support/office-pipe-readiness.js";

it("refuses a pre-existing pipe path before starting the office", () => {
  const directory = mkdtempSync(join(tmpdir(), "ave-office-ready-"));
  const pipe = join(directory, "office.sock");
  try {
    expect(() => prepareOfficePipeCleanup(pipe)).not.toThrow();
    writeFileSync(pipe, "");
    expect(() => prepareOfficePipeCleanup(pipe)).toThrow(OfficePipeReadinessError);
    expect(existsSync(pipe)).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.runIf(process.platform !== "win32")("removes the observed socket when the child exits before the first peer check", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ave-pipe-"));
  const pipe = join(directory, "office.sock");
  try {
    const { observeSocket, removePipe } = prepareOfficePipeCleanup(pipe);
    const child = spawn(process.execPath, [
      "-e", 'process.once("message", () => process.exit(13)); require("node:net").createServer().listen(process.argv[1], () => process.send("bound"))', pipe,
    ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const closed = once(child, "close");
    try {
      const [message] = await once(child, "message");
      expect(message).toBe("bound");
      expect(observeSocket()).toBe(true);
      child.send("exit");
      expect(await closed).toEqual([13, null]);
      expect(lstatSync(pipe).isSocket()).toBe(true);
      const probe = vi.fn();
      await expect(waitForOfficePipe({
        pipe, group: child.pid ?? 0, timeoutMs: 1_000,
        office: () => ({ exitCode: child.exitCode, signal: child.signalCode, stderr: "" }), probe,
      })).rejects.toMatchObject({ office: { exitCode: 13 } });
      expect(probe).not.toHaveBeenCalled();
    } finally {
      child.kill();
      try { await closed; } finally { removePipe(); }
    }
    expect(existsSync(pipe)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("rejects a full greeting from another group and waits past a short greeting from its office", async () => {
  const probe = vi.fn()
    .mockResolvedValueOnce({ group: 12, bytes: OFFICE_GREETING_HEX })
    .mockResolvedValueOnce({ group: 34, bytes: OFFICE_GREETING_HEX.slice(0, 8) })
    .mockResolvedValueOnce({ group: 34, bytes: OFFICE_GREETING_HEX });
  await waitForOfficePipe({ pipe: "office.sock", group: 34, timeoutMs: 1_000,
    office: () => ({ exitCode: null, signal: null, stderr: "" }), probe });
  expect(probe).toHaveBeenCalledTimes(3);
});

it("reports the last read and office exit when the office dies before its greeting completes", async () => {
  const office = vi.fn()
    .mockReturnValueOnce({ exitCode: null, signal: null, stderr: "" })
    .mockReturnValueOnce({ exitCode: 13, signal: null, stderr: "office stopped" });
  const observation = { group: 34, bytes: "496e" };
  const ready = waitForOfficePipe({ pipe: "office.sock", group: 34, timeoutMs: 1_000,
    office, probe: async () => observation });
  await expect(ready).rejects.toBeInstanceOf(OfficePipeReadinessError);
  await expect(ready).rejects.toMatchObject({ pipe: "office.sock", office: { exitCode: 13, stderr: "office stopped" }, observation });
});

it.runIf(process.platform !== "win32")("leaves another socket that appears after the pre-launch check", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ave-pipe-"));
  const pipe = join(directory, "office.sock");
  const other = createServer();
  try {
    const { removePipe } = prepareOfficePipeCleanup(pipe);
    other.listen(pipe);
    await once(other, "listening");
    removePipe();
    expect(lstatSync(pipe, { throwIfNoEntry: false })?.isSocket()).toBe(true);
  } finally {
    await new Promise<void>(resolve => other.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

it.runIf(process.platform !== "win32")("leaves a replacement for the observed socket", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ave-pipe-"));
  const pipe = join(directory, "office.sock");
  const office = createServer();
  const other = createServer();
  try {
    const { observeSocket, removePipe } = prepareOfficePipeCleanup(pipe);
    office.listen(pipe);
    await once(office, "listening");
    expect(observeSocket()).toBe(true);

    renameSync(pipe, join(directory, "original.sock"));
    other.listen(pipe);
    await once(other, "listening");
    observeSocket();
    removePipe();
    expect(lstatSync(pipe, { throwIfNoEntry: false })?.isSocket()).toBe(true);
  } finally {
    await Promise.all([office, other].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    rmSync(directory, { recursive: true, force: true });
  }
});
