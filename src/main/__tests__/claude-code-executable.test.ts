import { execFile, spawn, type ChildProcess, type ExecException, type ExecFileOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, promises as fs, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, utimesSync,
  writeFileSync, type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as authenticity from "../claude-code-authenticity.js";
import {
  nativeExecutableBytes, normalizeFixtureAncestorPermissions, writeNativeExecutable,
} from "../../__tests__/support/native-executable.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { exitedPid } from "../../__tests__/support/runtime-copy-fixtures.js";
import { admitClaudeCodeExecutable, ClaudeCodeNativeRequiredError } from "../claude-code-executable.js";
import { ClaudeCodeSubscriptionClient, validateClaudeCodeRuntimeDirectories } from "../claude-code-subscription-client.js";
import { hashExecutableFile, openExecutableFile } from "../codex-executable-artifact.js";
import * as locations from "../codex-executable-location.js";
import { removeClaudeCodeCopies } from "../subscription-runtime-copies.js";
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
  // Synthetic native headers exercise the location policy; publisher verification has separate native and signature fixtures.
  vi.spyOn(authenticity, "authenticateClaudeCodeExecutable").mockResolvedValue();
});
afterEach(async () => {
  expect(spawn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  // caskFixture swaps in a path-translating execFile; restore the real one so later fixtures spawn unmodified.
  vi.mocked(execFile).mockReset();
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
});

async function fixture(platform: NodeJS.Platform = process.platform) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-subscription-executable-")));
  roots.push(root);
  normalizeFixtureAncestorPermissions(root);
  const runtime = await locations.createPrivateDirectory(join(root, "runtime"));
  const temp = await locations.createPrivateDirectory(join(root, "tmp"));
  const bin = join(root, "bin");
  const source = writeNativeExecutable(join(bin, platform === "win32" ? "claude.exe" : "claude"), nativeExecutableBytes(platform));
  utimesSync(source, fixtureTimestamp, fixtureTimestamp);
  const discovery: CliDiscoveryEnvironment = { platform, env: { PATH: bin }, homeDir: root };
  return { root, runtime, temp, bin, source, discovery };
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

// Admission as the client starts it: the candidate and its real path.
async function admit(f: { runtime: string; discovery: CliDiscoveryEnvironment }, candidate: string): Promise<void> {
  await admitClaudeCodeExecutable(candidate, await fs.realpath(candidate), f.runtime, f.discovery.platform, RELEASE_FETCH);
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

  it("refuses an unauthenticated native replacement before the first probe without selecting a later candidate", async () => {
    const f = await fixture();
    vi.mocked(authenticity.authenticateClaudeCodeExecutable).mockRejectedValue(new authenticity.ClaudeCodeAuthenticityError());
    const probe = vi.fn(() => { throw new Error("Unexpected qualification probe"); });
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, runtimeHome: f.runtime, runtimeTempDir: f.temp, workspaceDir: f.root,
      candidates: () => [f.source, join(f.root, "later", "claude")], spawn: probe });
    try {
      await expect(client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-unauthenticated" });
      await expect(client.startBrowserLogin()).rejects.toMatchObject({ code: "claude-code-runtime-unauthenticated" });
      expect(probe).not.toHaveBeenCalled();
      expect(readdirSync(f.runtime)).toEqual([]);
    } finally { await client.stop(); }
  });

  it.skipIf(process.platform === "win32").each([
    ["/opt/homebrew", "claude-code", "darwin"], ["/usr/local", "claude-code@latest", "darwin"],
    ["/home/linuxbrew/.linuxbrew", "claude-code", "linux"],
  ] as const)("admits authenticated default cask layout %s/%s on %s with 0775 package directories", async (prefix, cask, platform) => {
    const f = await caskFixture(prefix, cask, platform);
    await admit(f, f.launcher);
    expect(authenticity.authenticateClaudeCodeExecutable).toHaveBeenCalledExactlyOnceWith(f.source, f.runtime, platform, process.arch, RELEASE_FETCH);
  });

  it.skipIf(process.platform === "win32")("rejects mutation of a cask ancestor outside the admitted prefix", async () => {
    const f = await caskFixture("/opt/homebrew", "claude-code", "darwin");
    chmodSync(f.translate("/opt"), 0o777);
    await expect(admit(f, f.launcher)).rejects.toThrow("writable by another account");
    expect(authenticity.authenticateClaudeCodeExecutable).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "darwin")("rejects world-write, foreign ownership, and mutable payloads inside a default cask layout", async () => {
    const f = await caskFixture("/opt/homebrew");
    chmodSync(f.translate("/opt/homebrew/bin"), 0o777);
    await expect(admit(f, f.launcher)).rejects.toThrow("writable by another account");
    chmodSync(f.translate("/opt/homebrew/bin"), 0o775);
    chmodSync(f.translate(f.source), 0o775);
    await expect(admit(f, f.launcher)).rejects.toThrow("writable by another account");
    chmodSync(f.translate(f.source), 0o755);
    const read = vi.mocked(fs.lstat).getMockImplementation()!;
    vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const stat = await read(...args) as Stats;
      return String(args[0]) === "/opt/homebrew/bin" ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat,
        { uid: (process.getuid?.() ?? 0) + 1 }) : stat;
    }) as typeof fs.lstat);
    await expect(admit(f, f.launcher)).rejects.toThrow("untrusted owner");
    expect(authenticity.authenticateClaudeCodeExecutable).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "darwin")("keeps arbitrary cask packages outside the directory exception", async () => {
    const f = await caskFixture("/opt/homebrew", "other-package");
    await expect(admit(f, f.launcher)).rejects.toThrow("writable by another account");
    expect(authenticity.authenticateClaudeCodeExecutable).not.toHaveBeenCalled();
  });
  it("maps a native private directory rejection to the location code", async () => {
    const directory = join(tmpdir(), "rejected-runtime");
    vi.spyOn(locations, "assertCodexLocations").mockRejectedValue(new locations.CodexExecutableLocationError("Rejected fixture directory"));
    await expect(validateClaudeCodeRuntimeDirectories([directory])).rejects.toMatchObject({ code: "claude-code-runtime-unsafe-location" });
  });

  it("maps a rejected location to the unsafe-location code before probing", async () => {
    const { root, runtime, temp, source } = await fixture();
    const rejected = new locations.CodexExecutableLocationError("Rejected fixture location");
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH,
      runtimeHome: runtime, runtimeTempDir: temp, workspaceDir: root, candidates: () => [source],
      _admitExecutableForTest: async () => { throw rejected; },
    });
    try {
      await expect(client.getStatus()).rejects.toMatchObject({
        code: "claude-code-runtime-unsafe-location", message: "claude-code-runtime-unsafe-location",
      });
    } finally { await client.stop(); }
  });

  it("admits the installed file with native ancestor rules and leaves no file behind", async () => {
    const f = await fixture();
    const executableLocation = vi.spyOn(locations, "assertCodexExecutableLocation");
    await admit(f, f.source);
    expect(executableLocation).toHaveBeenCalledExactlyOnceWith(f.source, "native", {});
    expect(authenticity.authenticateClaudeCodeExecutable).toHaveBeenCalledExactlyOnceWith(f.source, f.runtime, process.platform, process.arch, RELEASE_FETCH);
    expect(readdirSync(f.runtime)).toEqual([]);
  });

  it.skipIf(process.platform === "win32").each(["file", "parent"] as const)("rejects a writable %s before any executable runs", async (target) => {
    const { runtime, source, bin, discovery } = await fixture();
    chmodSync(target === "file" ? source : bin, 0o777);
    await expect(admit({ runtime, discovery }, source)).rejects.toThrow("writable by another account");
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
    await expect(admit({ runtime, discovery }, launcher)).rejects.toThrow("untrusted owner");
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
    await expect(admit({ runtime, discovery }, launcher)).rejects.toThrow("writable by another account");
  });

  it("rejects a generic shell launcher instead of trying to execute it", async () => {
    const { source, runtime, discovery } = await fixture();
    writeFileSync(source, "#!/bin/sh\necho unsupported\n");
    await expect(admit({ runtime, discovery }, source)).rejects.toBeInstanceOf(ClaudeCodeNativeRequiredError);
  });

  it.skipIf(process.platform === "win32").each(["file", "parent"] as const)("refuses an unsafe %s before the client's first probe without trying another candidate", async (target) => {
    const { root, runtime, temp, source, bin, discovery } = await fixture();
    const trustedAlternative = writeNativeExecutable(join(root, "trusted", "claude"));
    chmodSync(target === "file" ? source : bin, 0o777);
    const probe = vi.fn(() => { throw new Error("Unexpected qualification probe"); });
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH,
      runtimeHome: runtime,
      runtimeTempDir: temp,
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

describe("copies left by earlier versions", () => {
  const runtimeFile = process.platform === "win32" ? "runtime.exe" : "runtime";
  const keyed = `executable-${"a".repeat(64)}`;
  const remove = (runtime: string) => removeClaudeCodeCopies(runtime, process.platform);

  async function leftCopy(runtime: string, name: string, pid: number): Promise<string> {
    const directory = await locations.createPrivateDirectory(join(runtime, name));
    writeFileSync(join(directory, runtimeFile), nativeExecutableBytes().subarray(0, 1024));
    writeFileSync(join(directory, `lease-${pid}`), "");
    return directory;
  }

  it("removes copies of exited processes and keeps one another live process holds", async () => {
    const f = await fixture();
    const pid = await exitedPid();
    await leftCopy(f.runtime, keyed, pid);
    await leftCopy(f.runtime, "executable-Ab12Cd", pid);
    const held = await leftCopy(f.runtime, "executable-Ef34Gh", process.ppid);
    await remove(f.runtime);
    expect(readdirSync(f.runtime)).toEqual([basename(held)]);
    expect(readdirSync(held).sort()).toEqual([`lease-${process.ppid}`, runtimeFile].sort());
  });

  it.skipIf(process.platform !== "win32")("keeps a copy with an open handle in place and removes it after the handle closes", async () => {
    const f = await fixture();
    const directory = await leftCopy(f.runtime, keyed, await exitedPid());
    const handle = await fs.open(join(directory, runtimeFile), "r");
    try {
      await remove(f.runtime);
      expect(readdirSync(f.runtime)).toEqual([keyed]);
    } finally { await handle.close(); }
    await remove(f.runtime);
    expect(readdirSync(f.runtime)).toEqual([]);
  });

  it("never follows a link and leaves entries that are not Ave runtime copies untouched", async () => {
    const f = await fixture();
    const pid = await exitedPid();
    const outside = await leftCopy(f.root, "outside", pid);
    const links = [join(f.runtime, "executable-Lk12Ab"), join(f.runtime, keyed)];
    for (const link of links) symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(f.runtime, ".claude.json"), "{}");
    writeFileSync(join(f.runtime, "executable-Fi1eAb"), "not a directory");
    mkdirSync(join(f.runtime, "executable-notes"));
    const extra = await leftCopy(f.runtime, "executable-Ex7raA", pid);
    writeFileSync(join(extra, "notes.txt"), "user file");
    const nested = await leftCopy(f.runtime, "executable-Ne5tdA", pid);
    mkdirSync(join(nested, "data"));
    const contents = () => [f.runtime, outside, extra, nested].map((directory) => readdirSync(directory).sort());
    const before = contents();
    try {
      await remove(f.runtime);
      expect(contents()).toEqual(before);
      for (const link of links) expect(lstatSync(link).isSymbolicLink()).toBe(true);
    } finally {
      for (const link of links) (process.platform === "win32" ? rmdirSync : unlinkSync)(link);
    }
  });

  // On macOS a copy could hold the whole app bundle.
  describe("app bundle copies", () => {
    const removeOnMac = (runtime: string) => removeClaudeCodeCopies(runtime, "darwin");

    async function leftBundle(runtime: string, name: string, pid: number): Promise<{ readonly directory: string; readonly contents: string }> {
      const directory = await locations.createPrivateDirectory(join(runtime, name));
      const contents = join(directory, "claude.app", "Contents");
      for (const [file, bytes] of [
        ["MacOS/claude", nativeExecutableBytes("darwin")], ["Info.plist", "<plist/>"], ["_CodeSignature/CodeResources", "seal"], ["Resources/en.lproj/a.strings", "a"],
      ] as const) {
        const path = join(contents, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, bytes);
        chmodSync(path, 0o500);
      }
      writeFileSync(join(directory, `lease-${pid}`), "");
      return { directory, contents };
    }

    const tree = (directory: string) => readdirSync(directory, { recursive: true }).map(String).sort();

    it("removes sealed bundle copies of exited processes, also a half-removed one, and keeps one another live process holds", async () => {
      const f = await fixture();
      const pid = await exitedPid();
      await leftBundle(f.runtime, keyed, pid);
      await leftBundle(f.runtime, "executable-Ab12Cd", pid);
      const partial = await leftBundle(f.runtime, "executable-Pa12Rt.stale", pid);
      unlinkSync(join(partial.contents, "MacOS", "claude"));
      const held = await leftBundle(f.runtime, "executable-Ef34Gh", process.ppid);
      const before = tree(held.directory);
      await removeOnMac(f.runtime);
      expect(readdirSync(f.runtime)).toEqual([basename(held.directory)]);
      expect(tree(held.directory)).toEqual(before);
    });

    it("keeps bundles that are not exactly a copy Ave made, and never follows a link", async () => {
      const f = await fixture();
      const pid = await exitedPid();
      const outside = await leftBundle(f.root, "outside", pid);
      const linkType = process.platform === "win32" ? "junction" : "dir";
      const unlink = process.platform === "win32" ? rmdirSync : unlinkSync;
      await leftBundle(f.runtime, "executable-notes", pid);
      await leftBundle(f.runtime, "claude-Ab12Cd", pid);
      writeFileSync(join((await leftBundle(f.runtime, "executable-Ex7raA", pid)).directory, "notes.txt"), "user file");
      writeFileSync(join((await leftBundle(f.runtime, "executable-M1xedA", pid)).directory, "runtime"), "single-file copy");
      unlinkSync(join((await leftBundle(f.runtime, "executable-NoMa1n", pid)).contents, "MacOS", "claude"));
      const renamed = await leftBundle(f.runtime, "executable-0therA", pid);
      renameSync(join(renamed.directory, "claude.app"), join(renamed.directory, "other.app"));
      const links = [
        join((await leftBundle(f.runtime, "executable-Lk12Ab", pid)).contents, "Frameworks"),
        join(await locations.createPrivateDirectory(join(f.runtime, "executable-Lk34Cd")), "claude.app"),
      ];
      for (const link of links) symlinkSync(join(outside.directory, "claude.app"), link, linkType);
      const before = [tree(f.runtime), tree(outside.directory)];
      try {
        await removeOnMac(f.runtime);
        expect([tree(f.runtime), tree(outside.directory)]).toEqual(before);
        for (const link of links) expect(lstatSync(link).isSymbolicLink()).toBe(true);
      } finally { for (const link of links) unlink(link); }
    });

    it("leaves a bundle alone on a platform whose copies never held one", async () => {
      const f = await fixture();
      const { directory } = await leftBundle(f.runtime, keyed, await exitedPid());
      const before = tree(directory);
      await removeClaudeCodeCopies(f.runtime, "win32");
      expect(tree(directory)).toEqual(before);
    });
  });
});

describe("unsupported subscription installations", () => {
  it.each(["darwin", "win32"] as const)("refuses a package launcher on %s without probing it or choosing a later native install", async (platform) => {
    const f = await npmFixture(platform);
    const spawn = vi.fn(() => { throw new Error("Unexpected process launch"); });
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, runtimeHome: f.runtime, runtimeTempDir: f.temp, workspaceDir: f.root,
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
    await expect(admit(f, target)).rejects.toBeInstanceOf(ClaudeCodeNativeRequiredError);
    expect(readdirSync(f.runtime)).toEqual([]);
  });

  it("refuses a symlink to a package-managed native binary", async () => {
    const f = await fixture();
    const target = writeNativeExecutable(join(f.bin, "node_modules", "@anthropic-ai", "claude-code", "native"));
    const launcher = join(f.bin, "package-link");
    symlinkSync(target, launcher);
    await expect(admit(f, launcher)).rejects.toBeInstanceOf(ClaudeCodeNativeRequiredError);
    expect(readdirSync(f.runtime)).toEqual([]);
  });
});
