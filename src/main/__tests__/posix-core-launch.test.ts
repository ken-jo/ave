import { type ChildProcess, spawn, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  statfsSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { getHostResources } from "../host-resources.js";
import { launchPosixCore } from "../posix-core-launch.js";

vi.mock("../host-resources.js", () => ({ getHostResources: vi.fn() }));
vi.mock("node:child_process", async (load) => ({
  ...await load<typeof import("node:child_process")>(), spawn: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

const options: SpawnOptions = { stdio: ["pipe", "pipe", "inherit", "pipe"], env: {} };
const posix = process.platform === "linux" || process.platform === "darwin";

function fixture() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ave-launch-"));
  onTestFinished(() => cleanupTmpDir(root));
  const resourcePath = join(root, "resources");
  vi.mocked(getHostResources).mockReturnValue({ isPackaged: false, resourcePath });
  const bytes = readFileSync("/usr/bin/true");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const file = join(root, "build-evidence", "session-core", process.platform, process.arch, digest, "ave-core");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, bytes, { mode: 0o500 });
  chmodSync(file, 0o500);
  return { file, digest, run: () => launchPosixCore(file, digest, ["--stdio"], options) };
}

it("refuses packaged hosts before opening any file", () => {
  vi.mocked(getHostResources).mockReturnValue({ isPackaged: true, resourcePath: tmpdir() });
  expect(() => launchPosixCore("unknown", "0".repeat(64), ["--stdio"], options)).toThrow("Invalid session core launch");
  expect(spawn).not.toHaveBeenCalled();
});

it.runIf(posix)("rejects foreign paths, aliases, writes and image replacement before spawn", () => {
  const { file, digest, run } = fixture();
  expect(() => launchPosixCore("/usr/bin/true", digest, ["--stdio"], options)).toThrow();
  expect(() => launchPosixCore(file, digest, ["--shared-stdio"], options)).toThrow();
  expect(() => launchPosixCore(file, digest, ["--stdio"], { stdio: "inherit" })).toThrow();
  const alias = `${file}.alias`;
  linkSync(file, alias);
  expect(run).toThrow();
  unlinkSync(alias);
  renameSync(file, alias);
  symlinkSync(alias, file);
  expect(run).toThrow();
  unlinkSync(file);
  renameSync(alias, file);
  chmodSync(file, 0o700);
  expect(run).toThrow();
  writeFileSync(file, "changed");
  chmodSync(file, 0o500);
  expect(run).toThrow();
  expect(spawn).not.toHaveBeenCalled();
});

it.runIf(process.platform === "linux")("executes only the verified descriptor on supported local mounts", async () => {
  const { file, run } = fixture();
  const local = [0xef53n, 0x58465342n, 0x9123683en, 0x01021994n];
  if (!local.includes(statfsSync(file, { bigint: true }).type)) {
    expect(run).toThrow("supported local filesystem");
    expect(spawn).not.toHaveBeenCalled();
    return;
  }
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.mocked(spawn).mockImplementationOnce((command, args, supplied) => {
    expect(command).toBe("/proc/self/fd/4");
    expect(supplied.stdio).toEqual(["pipe", "pipe", "inherit", "pipe", expect.any(Number)]);
    renameSync(file, `${file}.original`);
    writeFileSync(file, readFileSync("/usr/bin/false"), { mode: 0o500 });
    return actual.spawn(command, args, supplied);
  });
  const child = run();
  expect((await once(child, "exit"))[0]).toBe(0);
  expect(run).toThrow("Invalid session core image");
  expect(spawn).toHaveBeenCalledTimes(1);
});

it.runIf(process.platform === "darwin")("checks the held image again before returning the private channel", () => {
  const { file, run } = fixture();
  const kill = vi.fn();
  const destroy = vi.fn();
  const child = { on: vi.fn(), pid: 42, kill, stdio: [null, null, null, { destroy }] } as unknown as ChildProcess;
  vi.mocked(spawn).mockImplementationOnce((command, args, supplied) => {
    expect(command).toBe(file);
    expect(args).toEqual(["--verified-stdio"]);
    expect(supplied.env).toEqual({});
    expect(supplied.stdio).toEqual(["pipe", "pipe", "inherit", "pipe", expect.any(Number)]);
    return child;
  });
  expect(run()).toBe(child);
  expect(kill).not.toHaveBeenCalled();

  vi.mocked(spawn).mockImplementationOnce(() => {
    renameSync(file, `${file}.original`);
    writeFileSync(file, readFileSync(`${file}.original`), { mode: 0o500 });
    return child;
  });
  expect(run).toThrow("Session core changed");
  expect(kill).toHaveBeenCalledWith("SIGKILL");
  expect(destroy).toHaveBeenCalledOnce();
});

it.runIf(process.platform === "darwin")("refuses a writable build directory even with a valid image", () => {
  const { file, run } = fixture();
  chmodSync(dirname(file), 0o770);
  expect(run).toThrow("Invalid session core directory");
  expect(spawn).not.toHaveBeenCalled();
});
