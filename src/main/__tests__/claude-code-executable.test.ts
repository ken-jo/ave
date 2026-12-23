import { execFile, spawn, type ChildProcess, type ExecException, type ExecFileOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, promises as fs, readFileSync,
  readdirSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as authenticity from "../claude-code-authenticity.js";
import {
  nativeExecutableBytes, normalizeFixtureAncestorPermissions, writeNativeExecutable,
} from "../../__tests__/support/native-executable.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { exitedPid, fileInode } from "../../__tests__/support/runtime-copy-fixtures.js";
import { ClaudeCodeNativeRequiredError, pinClaudeCodeExecutable } from "../claude-code-executable.js";
import { ClaudeCodeSubscriptionClient, validateClaudeCodeRuntimeDirectories } from "../claude-code-subscription-client.js";
import { hashExecutableFile, openExecutableFile } from "../codex-executable-artifact.js";
import * as locations from "../codex-executable-location.js";
import type { CliDiscoveryEnvironment } from "../user-cli-discovery.js";

// Release metadata is fetched only by real Linux publisher verification; these fixtures never reach it.
const RELEASE_FETCH = (async () => { throw new Error("Unexpected release metadata request"); }) as unknown as typeof fetch;

vi.mock("node:child_process", async (importOriginal) => {
  const original = (await import("../../__tests__/support/native-executable.js")).maskFixtureAncestorAcl(await importOriginal());
  return { ...original, execFile: vi.fn(original.execFile), spawn: vi.fn(() => { throw new Error("Unexpected executable launch"); }) };
});

const roots: string[] = [];
const fixtureTimestamp = new Date(1_700_000_000_000);
beforeEach(() => {
  // Synthetic native headers exercise copying and location policy; publisher verification has separate native and signature fixtures.
  vi.spyOn(authenticity, "authenticateClaudeCodeExecutable").mockResolvedValue();
});
afterEach(async () => {
  expect(spawn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  // caskFixture swaps in a path-translating execFile; restore the real one so later fixtures spawn unmodified.
  vi.mocked(execFile).mockReset();
  // A test may leave its sealed read-only copy undiscarded; the async removal clears the Windows read-only attribute that the synchronous one refuses.
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
});

async function fixture(platform: NodeJS.Platform = process.platform) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-subscription-executable-")));
  roots.push(root);
  normalizeFixtureAncestorPermissions(root);
  const runtime = await locations.createPrivateDirectory(join(root, "runtime"));
  const bin = join(root, "bin");
  const source = writeNativeExecutable(join(bin, platform === "win32" ? "claude.exe" : "claude"), nativeExecutableBytes(platform));
  utimesSync(source, fixtureTimestamp, fixtureTimestamp);
  const discovery: CliDiscoveryEnvironment = { platform, env: { PATH: bin }, homeDir: root };
  return { root, runtime, bin, source, discovery };
}

async function npmFixture(platform: NodeJS.Platform = process.platform) {
  const base = await fixture(platform);
  const packageRoot = join(base.bin, "node_modules", "@anthropic-ai", "claude-code");
  mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
  const script = join(packageRoot, "cli.js");
  writeFileSync(script, "#!/usr/bin/env node\nconsole.log('fixture');\n", { mode: 0o700 });
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code" }), { mode: 0o600 });
  const dependency = join(packageRoot, "runtime.js");
  writeFileSync(dependency, "export const value = 1;\n", { mode: 0o600 });
  const interpreter = writeNativeExecutable(join(base.bin, platform === "win32" ? "node.exe" : "node"), nativeExecutableBytes(platform));
  const launcher = platform === "win32" ? join(base.bin, "claude.cmd") : base.source;
  if (platform === "win32") {
    writeFileSync(launcher, '@ECHO off\r\n"%~dp0node.exe" "%~dp0node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n', { mode: 0o700 });
  } else {
    rmSync(launcher);
    symlinkSync(script, launcher);
  }
  for (const path of [script, dependency, interpreter, launcher]) utimesSync(path, fixtureTimestamp, fixtureTimestamp);
  return { ...base, packageRoot, script, dependency, interpreter, launcher };
}

async function caskFixture(prefix: string, cask = "claude-code", platform: NodeJS.Platform = process.platform) {
  const f = await fixture(platform);
  const logicalRoot = join(f.root, "logical");
  const translate = (path: string): string => {
    const logicalPath = path !== "/" && (path === prefix || path.startsWith(`${prefix}/`) || prefix.startsWith(`${path}/`));
    return logicalPath ? join(logicalRoot, path.slice(1)) : path;
  };
  const project = (path: string): string => path.replaceAll(logicalRoot, "");
  const source = `${prefix}/Caskroom/${cask}/2.1.311/claude`;
  const launcher = `${prefix}/bin/claude`;
  writeNativeExecutable(translate(source), nativeExecutableBytes(platform));
  mkdirSync(translate(`${prefix}/bin`), { recursive: true, mode: 0o775 });
  symlinkSync(`../Caskroom/${cask}/2.1.311/claude`, translate(launcher));
  for (const path of [prefix, `${prefix}/bin`, `${prefix}/Caskroom`, `${prefix}/Caskroom/${cask}`, `${prefix}/Caskroom/${cask}/2.1.311`]) {
    chmodSync(translate(path), 0o775);
  }
  const readLstat = vi.mocked(fs.lstat).getMockImplementation()!;
  const readOpen = fs.open.bind(fs);
  const readRealpath = fs.realpath.bind(fs);
  const readReadlink = fs.readlink.bind(fs);
  type LsExecutor = (command: string, args: string[], options: ExecFileOptions,
    callback: (error: ExecException | null, stdout: string, stderr: string) => void) => ChildProcess;
  const runFile = vi.mocked(execFile).getMockImplementation()! as LsExecutor;
  vi.spyOn(fs, "lstat").mockImplementation(((path, ...args) => readLstat(translate(String(path)), ...args)) as typeof fs.lstat);
  vi.spyOn(fs, "open").mockImplementation(((path, ...args) => readOpen(translate(String(path)), ...args)) as typeof fs.open);
  vi.spyOn(fs, "readlink").mockImplementation(((path) => readReadlink(translate(String(path)))) as typeof fs.readlink);
  vi.spyOn(fs, "realpath").mockImplementation((async (path) => project(await readRealpath(translate(String(path))))) as typeof fs.realpath);
  const projectLs: LsExecutor = (command, args, options, callback) => runFile(command,
    args.map(translate), options, (error, stdout, stderr) => callback(error, project(stdout), stderr));
  vi.mocked(execFile).mockImplementation(projectLs as typeof execFile);
  return { ...f, source, launcher, translate };
}

function changeBytesKeepingMetadata(path: string): void {
  const original = statSync(path);
  const bytes = readFileSync(path);
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  chmodSync(path, 0o700);
  writeFileSync(path, bytes);
  utimesSync(path, original.atime, original.mtime);
  chmodSync(path, original.mode & 0o777);
  const changed = statSync(path);
  expect([changed.dev, changed.ino, changed.size]).toEqual([original.dev, original.ino, original.size]);
  expect(changed.mtimeMs).toBe(original.mtimeMs);
}

describe("subscription executable admission", () => {
  it("hashes complete and partial reads across the buffer boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-executable-hash-"));
    roots.push(root);
    const source = join(root, "payload.bin");
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 17, 0x25);
    bytes[1024 * 1024] = 0x5a;
    bytes[bytes.length - 1] = 0xeb;
    writeFileSync(source, bytes);
    const file = await openExecutableFile(source);
    try {
      expect(await hashExecutableFile(file)).toBe(createHash("sha256").update(bytes).digest("hex"));
    } finally {
      await file.close();
    }
  });

  it("continues hashing after a short read before EOF", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-executable-hash-"));
    roots.push(root);
    const source = join(root, "payload.bin");
    const bytes = Buffer.concat([Buffer.alloc(1024 * 1024, 0x25), Buffer.from("remaining bytes")]);
    writeFileSync(source, bytes);
    const file = await openExecutableFile(source);
    try {
      const read = file.read.bind(file);
      vi.spyOn(file, "read").mockImplementationOnce(((buffer: Buffer, offset: number, length: number, position: number) =>
        read(buffer, offset, length - 5, position)) as typeof file.read);
      expect(await hashExecutableFile(file)).toBe(createHash("sha256").update(bytes).digest("hex"));
    } finally {
      await file.close();
    }
  });

  it("authenticates the sealed bytes before returning any executable proof", async () => {
    const f = await fixture();
    const authenticate = vi.mocked(authenticity.authenticateClaudeCodeExecutable);
    authenticate.mockImplementation(async (copy, source, hash) => {
      expect(copy).not.toBe(source);
      expect(source).toBe(f.source);
      expect(readFileSync(copy)).toEqual(readFileSync(source));
      expect(createHash("sha256").update(readFileSync(copy)).digest("hex")).toBe(hash);
      throw new authenticity.ClaudeCodeAuthenticityError();
    });
    await expect(pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH)).rejects.toBeInstanceOf(authenticity.ClaudeCodeAuthenticityError);
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(readdirSync(f.runtime)).toEqual([]);
  });

  it("refuses an unauthenticated native replacement before the first probe without selecting a later candidate", async () => {
    const f = await fixture();
    vi.mocked(authenticity.authenticateClaudeCodeExecutable).mockRejectedValue(new authenticity.ClaudeCodeAuthenticityError());
    const probe = vi.fn(() => { throw new Error("Unexpected qualification probe"); });
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, runtimeHome: f.runtime, workspaceDir: f.root,
      candidates: () => [f.source, join(f.root, "later", "claude")], spawn: probe });
    try {
      await expect(client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-unauthenticated" });
      await expect(client.startBrowserLogin()).rejects.toMatchObject({ code: "claude-code-runtime-unauthenticated" });
      expect(probe).not.toHaveBeenCalled();
      expect(readdirSync(f.runtime)).toEqual([]);
    } finally { await client.stop(); }
  });

  it("rejects source replacement during publisher verification before returning the authenticated copy", async () => {
    const f = await fixture();
    vi.mocked(authenticity.authenticateClaudeCodeExecutable).mockImplementation(async () => changeBytesKeepingMetadata(f.source));
    await expect(pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH)).rejects.toThrow("Subscription executable changed");
    expect(readdirSync(f.runtime)).toEqual([]);
  });

  it.skipIf(process.platform === "win32").each([
    ["/opt/homebrew", "claude-code", "darwin"], ["/usr/local", "claude-code@latest", "darwin"],
    ["/home/linuxbrew/.linuxbrew", "claude-code", "linux"],
  ] as const)("admits authenticated default cask layout %s/%s on %s with 0775 package directories", async (prefix, cask, platform) => {
    const f = await caskFixture(prefix, cask, platform);
    const proof = await pinClaudeCodeExecutable(f.launcher, f.runtime, f.discovery, RELEASE_FETCH);
    expect(authenticity.authenticateClaudeCodeExecutable).toHaveBeenCalledWith(proof.executable, f.source, expect.any(String), platform, process.arch, RELEASE_FETCH, []);
    await expect(proof.verify()).resolves.toBeUndefined();
    await proof.discard();
  });

  it.skipIf(process.platform === "win32")("rejects mutation of a cask ancestor outside the admitted prefix", async () => {
    const f = await caskFixture("/opt/homebrew", "claude-code", "darwin");
    chmodSync(f.translate("/opt"), 0o777);
    await expect(pinClaudeCodeExecutable(f.launcher, f.runtime, f.discovery, RELEASE_FETCH)).rejects.toThrow("writable by another account");
    expect(authenticity.authenticateClaudeCodeExecutable).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "darwin")("rejects world-write, foreign ownership, and mutable payloads inside a default cask layout", async () => {
    const f = await caskFixture("/opt/homebrew");
    chmodSync(f.translate("/opt/homebrew/bin"), 0o777);
    await expect(pinClaudeCodeExecutable(f.launcher, f.runtime, f.discovery, RELEASE_FETCH)).rejects.toThrow("writable by another account");
    chmodSync(f.translate("/opt/homebrew/bin"), 0o775);
    chmodSync(f.translate(f.source), 0o775);
    await expect(pinClaudeCodeExecutable(f.launcher, f.runtime, f.discovery, RELEASE_FETCH)).rejects.toThrow("writable by another account");
    chmodSync(f.translate(f.source), 0o755);
    const read = vi.mocked(fs.lstat).getMockImplementation()!;
    vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const stat = await read(...args) as Stats;
      return String(args[0]) === "/opt/homebrew/bin" ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat,
        { uid: (process.getuid?.() ?? 0) + 1 }) : stat;
    }) as typeof fs.lstat);
    await expect(pinClaudeCodeExecutable(f.launcher, f.runtime, f.discovery, RELEASE_FETCH)).rejects.toThrow("untrusted owner");
    expect(authenticity.authenticateClaudeCodeExecutable).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "darwin")("keeps arbitrary cask packages outside the directory exception", async () => {
    const f = await caskFixture("/opt/homebrew", "other-package");
    await expect(pinClaudeCodeExecutable(f.launcher, f.runtime, f.discovery, RELEASE_FETCH)).rejects.toThrow("writable by another account");
    expect(authenticity.authenticateClaudeCodeExecutable).not.toHaveBeenCalled();
  });
  it("maps a native private directory rejection to the location code", async () => {
    const directory = join(tmpdir(), "rejected-runtime");
    vi.spyOn(locations, "assertCodexLocations").mockRejectedValue(new locations.CodexExecutableLocationError("Rejected fixture directory"));
    await expect(validateClaudeCodeRuntimeDirectories([directory])).rejects.toMatchObject({ code: "claude-code-runtime-unsafe-location" });
  });

  it("maps a rejected location to the unsafe-location code before probing", async () => {
    const { root, runtime, source } = await fixture();
    const rejected = new locations.CodexExecutableLocationError("Rejected fixture location");
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH,
      runtimeHome: runtime, workspaceDir: root, candidates: () => [source],
      _pinExecutableForTest: async () => { throw rejected; },
    });
    try {
      await expect(client.getStatus()).rejects.toMatchObject({
        code: "claude-code-runtime-unsafe-location", message: "claude-code-runtime-unsafe-location",
      });
    } finally { await client.stop(); }
  });

  it("uses native ancestor rules for every native launch input and private directory", async () => {
    const { runtime, source, discovery } = await fixture();
    const executableLocation = vi.spyOn(locations, "assertCodexExecutableLocation").mockResolvedValue();
    const privateDirectory = vi.spyOn(locations, "assertCodexPrivateRuntimeDirectory").mockResolvedValue();
    const proof = await pinClaudeCodeExecutable(source, runtime, discovery, RELEASE_FETCH);
    await proof.verify();
    expect(executableLocation.mock.calls.length).toBeGreaterThan(0);
    expect(privateDirectory.mock.calls.length).toBeGreaterThan(0);
    expect(executableLocation.mock.calls.every(([, rule]) => rule === "native")).toBe(true);
    expect(privateDirectory.mock.calls.every(([, rule]) => rule === "native")).toBe(true);
    await proof.discard();
  });

  it("pins a hash and a sealed private native copy with no-follow opens", async () => {
    const { runtime, source, discovery } = await fixture();
    const open = vi.spyOn(fs, "open");
    const proof = await pinClaudeCodeExecutable(source, runtime, discovery, RELEASE_FETCH);
    expect(proof.executable).not.toBe(source);
    expect(dirname(dirname(proof.executable))).toBe(runtime);
    expect(proof).not.toHaveProperty("args");
    expect(readFileSync(proof.executable)).toEqual(readFileSync(source));
    expect(proof.identity).toContain(createHash("sha256").update(readFileSync(source)).digest("hex"));
    const creation = open.mock.calls.find(([, flags]) => typeof flags === "number" && (flags & constants.O_CREAT) !== 0)!;
    expect(Number(creation[1]) & constants.O_EXCL).toBe(constants.O_EXCL);
    if (process.platform !== "win32") {
      expect(Number(creation[1]) & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
      expect(statSync(proof.executable).mode & 0o777).toBe(0o500);
      expect(statSync(dirname(proof.executable)).mode & 0o777).toBe(0o700);
    }
    await expect(proof.verify()).resolves.toBeUndefined();
    await proof.discard();
    expect(readdirSync(runtime)).toEqual([`executable-${createHash("sha256").update(readFileSync(source)).digest("hex")}`]);
    expect(readdirSync(dirname(proof.executable))).toEqual([basename(proof.executable)]);
  });

  it("refuses the next verification after installed bytes change despite matching path and metadata", async () => {
    const { runtime, source, discovery } = await fixture();
    const proof = await pinClaudeCodeExecutable(source, runtime, discovery, RELEASE_FETCH);
    const pinnedBytes = readFileSync(proof.executable);
    changeBytesKeepingMetadata(source);
    expect(readFileSync(proof.executable)).toEqual(pinnedBytes);
    await expect(proof.verify()).rejects.toThrow("Subscription executable changed");
  });

  it("refuses modified private bytes even after permissions and modification time are restored", async () => {
    const { runtime, source, discovery } = await fixture();
    const proof = await pinClaudeCodeExecutable(source, runtime, discovery, RELEASE_FETCH);
    utimesSync(proof.executable, fixtureTimestamp, fixtureTimestamp);
    await expect(proof.verify()).resolves.toBeUndefined();
    changeBytesKeepingMetadata(proof.executable);
    await expect(proof.verify()).rejects.toThrow("Executable artifact changed");
  });

  it.skipIf(process.platform === "win32").each(["file", "parent"] as const)("rejects a writable %s before any executable runs", async (target) => {
    const { runtime, source, bin, discovery } = await fixture();
    chmodSync(target === "file" ? source : bin, 0o777);
    await expect(pinClaudeCodeExecutable(source, runtime, discovery, RELEASE_FETCH)).rejects.toThrow("writable by another account");
    expect(readdirSync(runtime)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("rejects an untrusted intermediate symbolic-link owner", async () => {
    const { root, runtime, source, discovery } = await fixture();
    const relay = join(root, "relay");
    const launcher = join(root, "launcher");
    symlinkSync(source, relay);
    symlinkSync(relay, launcher);
    const lstat = vi.mocked(fs.lstat).getMockImplementation()!;
    vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const result = await lstat(...args) as Stats;
      return String(args[0]) === relay
        ? Object.assign(Object.create(Object.getPrototypeOf(result)), result, { uid: (process.getuid?.() ?? 0) + 1 })
        : result;
    }) as typeof fs.lstat);
    await expect(pinClaudeCodeExecutable(launcher, runtime, discovery, RELEASE_FETCH)).rejects.toThrow("untrusted owner");
    expect(readdirSync(runtime)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("rejects an unsafe intermediate symbolic-link parent", async () => {
    const { root, runtime, source, discovery } = await fixture();
    const unsafe = join(root, "unsafe");
    mkdirSync(unsafe, { mode: 0o700 });
    const relay = join(unsafe, "relay");
    symlinkSync(source, relay);
    const launcher = join(root, "launcher");
    symlinkSync(relay, launcher);
    chmodSync(unsafe, 0o777);
    await expect(pinClaudeCodeExecutable(launcher, runtime, discovery, RELEASE_FETCH)).rejects.toThrow("writable by another account");
  });

  it("rejects a generic shell launcher instead of trying to execute it", async () => {
    const { source, runtime, discovery } = await fixture();
    writeFileSync(source, "#!/bin/sh\necho unsupported\n");
    await expect(pinClaudeCodeExecutable(source, runtime, discovery, RELEASE_FETCH)).rejects.toBeInstanceOf(ClaudeCodeNativeRequiredError);
  });

  it.skipIf(process.platform === "win32").each(["file", "parent"] as const)("refuses an unsafe %s before the client's first probe without trying another candidate", async (target) => {
    const { root, runtime, source, bin, discovery } = await fixture();
    const trustedAlternative = writeNativeExecutable(join(root, "trusted", "claude"));
    chmodSync(target === "file" ? source : bin, 0o777);
    const probe = vi.fn(() => { throw new Error("Unexpected qualification probe"); });
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH,
      runtimeHome: runtime,
      workspaceDir: root,
      platform: discovery.platform,
      env: discovery.env,
      homeDir: root,
      candidates: () => [source, trustedAlternative],
      spawn: probe,
    });
    try {
      await expect(client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-unsafe-location" });
      expect(probe).not.toHaveBeenCalled();
      expect(readdirSync(runtime)).toEqual([]);
    } finally { await client.stop(); }
  });
});

describe("subscription runtime copies across starts", () => {
  const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
  const copies = (runtime: string): string[] => readdirSync(runtime).filter((name) => name.startsWith("executable-")).sort();
  const runtimeFile = process.platform === "win32" ? "runtime.exe" : "runtime";

  function replaceSource(source: string, marker: number): void {
    const bytes = nativeExecutableBytes();
    bytes[bytes.length - 1] = marker;
    chmodSync(source, 0o700);
    writeFileSync(source, bytes);
    chmodSync(source, 0o755);
  }

  // A copy as an earlier Ave process leaves it when it exits without releasing: a random staging name, a partial runtime file and its lease.
  async function leftCopy(runtime: string, name: string, pid: number): Promise<string> {
    const directory = await locations.createPrivateDirectory(join(runtime, name));
    writeFileSync(join(directory, runtimeFile), nativeExecutableBytes().subarray(0, 1024));
    writeFileSync(join(directory, `lease-${pid}`), "");
    return directory;
  }

  it("reuses the sealed copy when the source is unchanged and still authenticates it", async () => {
    const f = await fixture();
    const first = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    const firstInode = fileInode(first.executable);
    await first.discard();
    const open = vi.spyOn(fs, "open");
    const second = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    try {
      expect(second.executable).toBe(first.executable);
      expect(fileInode(second.executable)).toBe(firstInode);
      expect(open.mock.calls.some(([, flags]) => typeof flags === "number" && (flags & constants.O_CREAT) !== 0)).toBe(false);
      expect(copies(f.runtime)).toEqual([`executable-${sha256(f.source)}`]);
      expect(authenticity.authenticateClaudeCodeExecutable).toHaveBeenCalledTimes(2);
      expect(authenticity.authenticateClaudeCodeExecutable).toHaveBeenLastCalledWith(second.executable, f.source, sha256(f.source),
        f.discovery.platform, process.arch, RELEASE_FETCH, []);
      await expect(second.verify()).resolves.toBeUndefined();
    } finally { await second.discard(); }
  });

  it("keeps the lease of a hold taken while an earlier release is still removing its lease", async () => {
    const f = await fixture();
    const first = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    const directory = dirname(first.executable);
    const lease = join(directory, `lease-${process.pid}`);
    let openUnlink!: () => void;
    const unlinkGate = new Promise<void>((resolve) => { openUnlink = resolve; });
    let sawReuse!: () => void;
    const reuseStarted = new Promise<void>((resolve) => { sawReuse = resolve; });
    const unlink = fs.unlink.bind(fs);
    const readdir = fs.readdir.bind(fs);
    vi.spyOn(fs, "unlink").mockImplementation(async (path) => {
      if (String(path) === lease) await unlinkGate;
      return unlink(path);
    });
    vi.spyOn(fs, "readdir").mockImplementation(((path: string, ...args: unknown[]) => {
      if (String(path) === directory) sawReuse();
      return (readdir as (...values: unknown[]) => unknown)(path, ...args);
    }) as typeof fs.readdir);
    const released = first.discard();
    const pinning = pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    await reuseStarted;
    await new Promise((resolve) => setTimeout(resolve, 50));
    openUnlink();
    await released;
    const second = await pinning;
    try {
      expect(second.executable).toBe(first.executable);
      expect(readdirSync(directory)).toContain(`lease-${process.pid}`);
      await first.discard();
      expect(readdirSync(directory)).toContain(`lease-${process.pid}`);
    } finally { await second.discard(); }
    expect(readdirSync(directory)).toEqual([basename(first.executable)]);
  });

  it("replaces a tampered copy at the keyed name instead of authenticating it", async () => {
    const f = await fixture();
    const first = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    await first.discard();
    utimesSync(first.executable, fixtureTimestamp, fixtureTimestamp);
    changeBytesKeepingMetadata(first.executable);
    const expected = sha256(f.source);
    vi.mocked(authenticity.authenticateClaudeCodeExecutable).mockImplementation(async (copy) => {
      expect(sha256(copy)).toBe(expected);
    });
    const second = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    try {
      expect(second.executable).toBe(first.executable);
      expect(sha256(second.executable)).toBe(expected);
      expect(copies(f.runtime)).toEqual([`executable-${expected}`]);
    } finally { await second.discard(); }
  });

  it("refuses a held copy tampered after its checks and pins fresh bytes once the holder rejects it", async () => {
    const f = await fixture();
    const held = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    utimesSync(held.executable, fixtureTimestamp, fixtureTimestamp);
    changeBytesKeepingMetadata(held.executable);
    await expect(pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH)).rejects.toThrow();
    await expect(held.verify()).rejects.toThrow();
    // The rejection clears the held copy's checked state, so the next pin checks it in full and copies fresh bytes beside it.
    const fresh = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    try {
      expect(fresh.executable).not.toBe(held.executable);
      expect(sha256(fresh.executable)).toBe(sha256(f.source));
      await expect(fresh.verify()).resolves.toBeUndefined();
    } finally { await fresh.discard(); await held.discard(); }
  });

  it("publishes exactly one copy for a changed source and removes the old one once no process holds it", async () => {
    const f = await fixture();
    const first = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    replaceSource(f.source, 1);
    const second = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    expect(copies(f.runtime)).toEqual([basename(dirname(first.executable)), basename(dirname(second.executable))].sort());
    await first.discard();
    await second.discard();
    replaceSource(f.source, 2);
    const third = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    try {
      expect(copies(f.runtime)).toEqual([`executable-${sha256(f.source)}`]);
    } finally { await third.discard(); }
  });

  it("removes a copy an exited process left behind, including an interrupted staging copy", async () => {
    const f = await fixture();
    const left = await leftCopy(f.runtime, "executable-Ab12Cd", await exitedPid());
    const proof = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    try {
      expect(copies(f.runtime)).toEqual([`executable-${sha256(f.source)}`]);
      expect(() => statSync(left)).toThrow();
    } finally { await proof.discard(); }
  });

  it("keeps a copy another live process holds", async () => {
    const f = await fixture();
    const held = await leftCopy(f.runtime, "executable-Ab12Cd", process.ppid);
    const proof = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    try {
      expect(copies(f.runtime)).toEqual(["executable-Ab12Cd", `executable-${sha256(f.source)}`].sort());
      expect(readdirSync(held).sort()).toEqual([`lease-${process.ppid}`, runtimeFile].sort());
    } finally { await proof.discard(); }
  });

  it.skipIf(process.platform !== "win32")("keeps a copy with an open handle, sealed and in place, and removes it after the handle closes", async () => {
    const f = await fixture();
    const first = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    await first.discard();
    const handle = await fs.open(first.executable, "r");
    try {
      replaceSource(f.source, 1);
      const second = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
      await second.discard();
      expect(copies(f.runtime)).toContain(basename(dirname(first.executable)));
      expect(statSync(first.executable).mode & 0o222).toBe(0);
    } finally { await handle.close(); }
    replaceSource(f.source, 2);
    const third = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    try {
      expect(copies(f.runtime)).toEqual([`executable-${sha256(f.source)}`]);
    } finally { await third.discard(); }
  });

  it("never follows a link or junction in the runtime root, even at the keyed name", async () => {
    const f = await fixture();
    const outside = join(f.root, "outside");
    writeNativeExecutable(join(outside, runtimeFile));
    writeFileSync(join(outside, `lease-${await exitedPid()}`), "");
    const before = readdirSync(outside).sort();
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const links = [join(f.runtime, "executable-Lk12Ab"), join(f.runtime, `executable-${sha256(f.source)}`)];
    for (const link of links) symlinkSync(outside, link, linkType);
    const proof = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    try {
      expect(dirname(proof.executable)).not.toBe(links[1]);
      expect(readFileSync(proof.executable)).toEqual(readFileSync(f.source));
      for (const link of links) expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readdirSync(outside).sort()).toEqual(before);
    } finally {
      await proof.discard();
      for (const link of links) (process.platform === "win32" ? rmdirSync : unlinkSync)(link);
    }
  });

  it("leaves entries that are not Ave runtime copies untouched", async () => {
    const f = await fixture();
    const pid = await exitedPid();
    writeFileSync(join(f.runtime, ".claude.json"), "{}");
    mkdirSync(join(f.runtime, "backups"));
    writeFileSync(join(f.runtime, "executable-Fi1eAb"), "not a directory");
    mkdirSync(join(f.runtime, "executable-notes"));
    const extra = await leftCopy(f.runtime, "executable-Ex7raA", pid);
    writeFileSync(join(extra, "notes.txt"), "user file");
    const nested = await leftCopy(f.runtime, "executable-Ne5tdA", pid);
    mkdirSync(join(nested, "data"));
    const before = readdirSync(f.runtime).sort();
    const proof = await pinClaudeCodeExecutable(f.source, f.runtime, f.discovery, RELEASE_FETCH);
    try {
      expect(readdirSync(f.runtime).sort()).toEqual([...before, `executable-${sha256(f.source)}`].sort());
      expect(readdirSync(extra).sort()).toEqual([`lease-${pid}`, "notes.txt", runtimeFile].sort());
      expect(readdirSync(nested).sort()).toEqual(["data", `lease-${pid}`, runtimeFile].sort());
    } finally { await proof.discard(); }
  });
});

describe.skipIf(process.platform === "win32")("macOS app bundle installations", () => {
  const RESOURCES = ["CodeResources", "Info.plist", "_CodeSignature/CodeResources"];
  const BUNDLE_FILES = ["MacOS/claude", ...RESOURCES];
  const copies = (runtime: string): string[] => readdirSync(runtime).filter((name) => name.startsWith("executable-")).sort();

  // The native installer's layout: launcher -> versions/<v> -> versions/bundles/<v>@<hash>/claude.app/Contents/MacOS/claude.
  async function bundleFixture() {
    const f = await fixture("darwin");
    const versions = join(f.root, "versions");
    const contents = join(versions, "bundles", "2.1.357@72a7498efce8.cde11c0b", "claude.app", "Contents");
    const source = writeNativeExecutable(join(contents, "MacOS", "claude"), nativeExecutableBytes("darwin"));
    mkdirSync(join(contents, "_CodeSignature"), { mode: 0o755 });
    for (const name of RESOURCES) writeFileSync(join(contents, name), `fixture ${name}`, { mode: 0o644 });
    for (const name of BUNDLE_FILES) utimesSync(join(contents, name), fixtureTimestamp, fixtureTimestamp);
    symlinkSync(source, join(versions, "2.1.357"));
    rmSync(f.source);
    symlinkSync(join(versions, "2.1.357"), f.source);
    return { ...f, launcher: f.source, source, contents };
  }
  const pin = (f: Awaited<ReturnType<typeof bundleFixture>>) => pinClaudeCodeExecutable(f.launcher, f.runtime, f.discovery, RELEASE_FETCH);
  const copiedContents = (executable: string): string => dirname(dirname(executable));

  it("seals the whole bundle in its layout, authenticates it there and starts from it", async () => {
    const f = await bundleFixture();
    const proof = await pin(f);
    try {
      expect(copies(f.runtime).map((directory) => join(f.runtime, directory, "claude.app", "Contents", "MacOS", "claude"))).toEqual([proof.executable]);
      for (const name of BUNDLE_FILES) {
        const copy = join(copiedContents(proof.executable), name);
        expect(readFileSync(copy)).toEqual(readFileSync(join(f.contents, name)));
        expect(statSync(copy).mode & 0o777).toBe(0o500);
      }
      expect(authenticity.authenticateClaudeCodeExecutable).toHaveBeenCalledWith(proof.executable, f.source, expect.any(String), "darwin", process.arch,
        RELEASE_FETCH, RESOURCES.map((name) => expect.objectContaining({ executable: join(copiedContents(proof.executable), name) })));
      await expect(proof.verify()).resolves.toBeUndefined();
    } finally { await proof.discard(); }
  });

  it("reuses the copy while the bundle is unchanged", async () => {
    const f = await bundleFixture();
    const first = await pin(f);
    const inode = fileInode(first.executable);
    await first.discard();
    const second = await pin(f);
    try {
      expect(second.executable).toBe(first.executable);
      expect(fileInode(second.executable)).toBe(inode);
      expect(second.identity).toBe(first.identity);
      expect(copies(f.runtime)).toHaveLength(1);
    } finally { await second.discard(); }
  });

  it.each(BUNDLE_FILES)("refuses the next verification after %s changes in the copy, and replaces that copy", async (name) => {
    const f = await bundleFixture();
    const first = await pin(f);
    const changed = join(copiedContents(first.executable), name);
    utimesSync(changed, fixtureTimestamp, fixtureTimestamp);
    changeBytesKeepingMetadata(changed);
    await expect(first.verify()).rejects.toThrow();
    await first.discard();
    const second = await pin(f);
    try {
      expect(readFileSync(changed)).toEqual(readFileSync(join(f.contents, name)));
      expect(copies(f.runtime)).toHaveLength(1);
    } finally { await second.discard(); }
  });

  it.each(BUNDLE_FILES)("refuses the next verification after %s changes in the installation", async (name) => {
    const f = await bundleFixture();
    const proof = await pin(f);
    try {
      changeBytesKeepingMetadata(join(f.contents, name));
      await expect(proof.verify()).rejects.toThrow("Subscription executable changed");
    } finally { await proof.discard(); }
  });

  it("replaces a kept copy that gained a file", async () => {
    const f = await bundleFixture();
    const first = await pin(f);
    await first.discard();
    writeFileSync(join(copiedContents(first.executable), "extra"), "not installed");
    const second = await pin(f);
    try {
      expect(readdirSync(copiedContents(second.executable)).sort()).toEqual(readdirSync(f.contents).sort());
    } finally { await second.discard(); }
  });

  it("refuses a link inside the bundle and leaves no copy", async () => {
    const f = await bundleFixture();
    symlinkSync(join(f.contents, "Info.plist"), join(f.contents, "linked"));
    await expect(pin(f)).rejects.toThrow("unsupported entry");
    expect(copies(f.runtime)).toEqual([]);
    expect(authenticity.authenticateClaudeCodeExecutable).not.toHaveBeenCalled();
  });

  it("removes a rejected bundle copy", async () => {
    const f = await bundleFixture();
    vi.mocked(authenticity.authenticateClaudeCodeExecutable).mockRejectedValue(new authenticity.ClaudeCodeAuthenticityError());
    await expect(pin(f)).rejects.toBeInstanceOf(authenticity.ClaudeCodeAuthenticityError);
    expect(copies(f.runtime)).toEqual([]);
  });

  it("sweeps a single-file copy after an update to a bundle, and a bundle copy after the next update", async () => {
    const f = await bundleFixture();
    rmSync(f.launcher);
    writeNativeExecutable(f.launcher, nativeExecutableBytes("darwin"));
    const single = await pin(f);
    expect(basename(single.executable)).toBe("runtime");
    await single.discard();
    rmSync(f.launcher);
    symlinkSync(f.source, f.launcher);
    const bundle = await pin(f);
    expect(copies(f.runtime)).toEqual([basename(join(copiedContents(bundle.executable), "..", ".."))]);
    await bundle.discard();
    writeFileSync(join(f.contents, "Info.plist"), "next release");
    const next = await pin(f);
    try {
      expect(next.executable).not.toBe(bundle.executable);
      expect(copies(f.runtime)).toHaveLength(1);
    } finally { await next.discard(); }
  });
});

describe("unsupported subscription installations", () => {
  it.each(["darwin", "win32"] as const)("refuses a package launcher on %s without probing it or choosing a later native install", async (platform) => {
    const f = await npmFixture(platform);
    const spawn = vi.fn(() => { throw new Error("Unexpected process launch"); });
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, runtimeHome: f.runtime, workspaceDir: f.root,
      platform, env: f.discovery.env, homeDir: f.root, candidates: () => [f.launcher, f.interpreter], spawn });
    try {
      await expect(client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-native-required" });
      await expect(client.startBrowserLogin()).rejects.toMatchObject({ code: "claude-code-runtime-native-required" });
      expect(spawn).not.toHaveBeenCalled();
      expect(readdirSync(f.runtime)).toEqual([]);
    } finally { await client.stop(); }
  });

  it.each(["claude-code", "claude-code-darwin-arm64"])("refuses native bytes managed by a package installation %s", async (packageName) => {
    const f = await fixture();
    const target = writeNativeExecutable(join(f.bin, "node_modules", "@anthropic-ai", packageName, "claude"));
    await expect(pinClaudeCodeExecutable(target, f.runtime, f.discovery, RELEASE_FETCH)).rejects.toBeInstanceOf(ClaudeCodeNativeRequiredError);
    expect(readdirSync(f.runtime)).toEqual([]);
  });

  it("refuses a symlink to a package-managed native binary", async () => {
    const f = await fixture();
    const target = writeNativeExecutable(join(f.bin, "node_modules", "@anthropic-ai", "claude-code", "native"));
    const launcher = join(f.bin, "package-link");
    symlinkSync(target, launcher);
    await expect(pinClaudeCodeExecutable(launcher, f.runtime, f.discovery, RELEASE_FETCH)).rejects.toBeInstanceOf(ClaudeCodeNativeRequiredError);
    expect(readdirSync(f.runtime)).toEqual([]);
  });
});
