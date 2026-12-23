// windows-native
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execWindowsSync, spawnWindowsSync, type WindowsSyncProcessOptions } from "../windows-sync-process.js";

const node = process.execPath;
const script = (source: string, ...args: string[]) => ["-e", source, ...args];
const seen = ({ status, signal, stdout, stderr, error }: SpawnSyncReturns<Buffer>) =>
  ({ status, signal, stdout: stdout?.toString("latin1"), stderr: stderr?.toString("latin1"), code: (error as NodeJS.ErrnoException | undefined)?.code });

describe.skipIf(process.platform !== "win32")("direct Windows start", () => {
  let folder: string;
  beforeAll(() => { folder = mkdtempSync(join(tmpdir(), "ave-sync-process-")); });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  // Node is the reference for everything a caller can see.
  const cases: [string, string, string[], WindowsSyncProcessOptions?][] = [
    ["difficult arguments", node, script("process.stdout.write(JSON.stringify(process.argv.slice(1)))", "", "a b", 'q"uo\\"te', "end\\", "sp ace\\\\", "한글", "%PATH%", "*", "^&|")],
    ["output larger than a pipe on both streams", node, script("process.stdout.write('o'.repeat(3e6));process.stderr.write('e'.repeat(1e6))"), { maxBuffer: 4e6 }],
    ["output of exactly the limit", node, script("process.stdout.write('o'.repeat(1000))"), { maxBuffer: 1000 }],
    ["input larger than a pipe", node, script("process.stdin.pipe(process.stdout)"), { input: Buffer.alloc(3e6, "i"), maxBuffer: 4e6 }],
    ["no input", node, script("process.stdin.resume().on('end', () => process.exit(5))")],
    ["input that is not read", node, script("process.exit(3)"), { input: Buffer.alloc(3e6) }],
    ["a large exit code", node, script("process.exit(4294967295)")],
    ["an environment of its own", node, script("process.stdout.write(JSON.stringify([process.env.X, process.env.PATH, process.env.SYSTEMROOT, process.env.AVE_HOME]))"), { env: { X: "한", Path: "p", ELECTRON_RUN_AS_NODE: "1" } }],
    ["one environment name in two spellings", node, script("process.stdout.write(JSON.stringify([process.env.PATH, process.env.AB, process.env.TEMP]))"), { env: { Path: "first", PATH: "sorted first", ab: "2", Ab: "1", TEMP: undefined, Temp: "dropped", ELECTRON_RUN_AS_NODE: "1" } }],
    ["a missing program", "C:\\missing\\program.exe", []],
    ["a missing folder", node, script(""), { cwd: "C:\\missing" }],
    ["a batch file", "C:\\missing\\program.cmd", []],
    ["a command line that is too long", node, ["x".repeat(40_000)]],
  ];
  it.each(cases)("answers like Node: %s", (_name, file, args, options = {}) => {
    expect(seen(spawnWindowsSync(file, args, options))).toEqual(seen(spawnSync(file, args, { windowsHide: true, ...options })));
  });

  it("starts the child in the given folder", () => {
    expect(execWindowsSync(node, script("process.stdout.write(process.cwd())"), { cwd: folder }).toString().toLowerCase()).toBe(folder.toLowerCase());
  });

  it("ends a child at the time limit and keeps what it wrote", () => {
    const started = performance.now();
    const result = spawnWindowsSync(node, script("process.stdout.write('begun');setInterval(() => {}, 1000)"), { timeout: 4_000 });
    expect(seen(result)).toEqual({ status: null, signal: "SIGTERM", stdout: "begun", stderr: "", code: "ETIMEDOUT" });
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(() => process.kill(result.pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });

  it("ends a child that writes more than the limit and shows that it did", () => {
    const result = spawnWindowsSync(node, script("process.stdout.write('o'.repeat(1e6));setInterval(() => {}, 1000)"), { maxBuffer: 1000 });
    expect(result).toMatchObject({ status: null, signal: "SIGTERM", error: { code: "ENOBUFS" } });
    expect(result.stdout.length).toBeGreaterThan(1000);
  });

  it("does not count error output that the caller ignores", () => {
    const noisy = script("process.stderr.write('e'.repeat(1e6), () => process.stdout.write('answer'))");
    expect(seen(spawnWindowsSync(node, noisy, { maxBuffer: 1000, ignoreStderr: true }))).toEqual({ status: 0, signal: null, stdout: "answer", stderr: "", code: undefined });
    expect(spawnWindowsSync(node, noisy, { maxBuffer: 1000 }).error).toMatchObject({ code: "ENOBUFS" });
  });

  it("does not wait for a grandchild that keeps the output, and leaves it running", () => {
    const source = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'inherit' }); process.stdout.write(String(c.pid)); c.unref()";
    const started = performance.now(), grandchild = Number(execWindowsSync(node, script(source)).toString());
    try {
      expect(performance.now() - started).toBeLessThan(30_000);
      expect(process.kill(grandchild, 0)).toBe(true);
    } finally { process.kill(grandchild); }
  });

  it("throws like execFileSync", () => {
    expect(() => execWindowsSync(node, script("process.stderr.write('why');process.exit(7)")))
      .toThrow(expect.objectContaining({ status: 7, message: expect.stringMatching(/^Command failed: [\s\S]*\nwhy$/u) }));
  });

  it("refuses a null character anywhere", () => {
    expect(() => spawnWindowsSync(node, ["a\0b"])).toThrow(TypeError);
    expect(() => spawnWindowsSync(node, [], { env: { X: "a\0b" } })).toThrow(TypeError);
  });

  it("is a failed start without the native library", async () => {
    vi.resetModules();
    const loader = Module as unknown as { _load(id: string, ...rest: unknown[]): unknown }, load = loader._load;
    const missing = vi.spyOn(loader, "_load").mockImplementation((id, ...rest) => {
      if (id === "koffi") throw new Error("Cannot find module 'koffi'");
      return load(id, ...rest);
    });
    try {
      const fresh = await import("../windows-sync-process.js");
      expect(fresh.spawnWindowsSync(node, [])).toMatchObject({ pid: 0, status: null, stdout: null, error: { code: "ENOSYS" } });
      expect(missing.mock.calls.map(([id]) => id)).toContain("koffi");
    } finally { missing.mockRestore(); vi.resetModules(); }
  });
});
