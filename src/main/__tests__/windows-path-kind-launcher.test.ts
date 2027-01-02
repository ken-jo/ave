import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { helperImage } from "../../__tests__/support/windows-helper-image.js";

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(), execFileSync: vi.fn(), accessSync: vi.fn(), access: vi.fn(), readFileSync: vi.fn(), lockWindowsExecutableAsync: vi.fn(),
}));
vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", () => ({ execFile: mocks.execFile, execFileSync: mocks.execFileSync }));
vi.mock("node:fs", () => ({ accessSync: mocks.accessSync, readFileSync: mocks.readFileSync }));
vi.mock("node:fs/promises", () => ({ access: mocks.access }));
vi.mock("../../../scripts/lib/windows-locked-executable.mjs", async original => ({
  ...await original<typeof import("../../../scripts/lib/windows-locked-executable.mjs")>(),
  lockWindowsExecutable: (path: string) => ({ path, bytes: mocks.readFileSync(path), identity: () => path, releaseParents: vi.fn(), close: vi.fn() }),
  lockWindowsExecutableAsync: mocks.lockWindowsExecutableAsync,
}));
vi.mock("../../shared/tool-timeout-policy.js", async original => {
  const actual = await original<typeof import("../../shared/tool-timeout-policy.js")>();
  return { ...actual, TOOL_TIMEOUT_POLICY: { ...actual.TOOL_TIMEOUT_POLICY, windowsPathKindQueryMs: 300 } };
});
import * as queryService from "../windows-paths/query-core.js";
import * as locked from "../../../scripts/lib/windows-locked-executable.mjs";
import { _releaseWindowsHelperPinsForTest, withWindowsPathKindHelper, withWindowsPathKindHelperAsync, isWindowsPathKindHelperUnavailable, queryDosDevice, queryWindowsDocumentsDirectory, queryWindowsSystemDirectory, resolveWindowsPathKindHelper, windowsSystemDirectorySpawnOptions } from "../windows-paths/path-kind-launcher.js";
import { sleepingHelper } from "../../__tests__/support/sleeping-helper.js";
import { configureHostResources } from "../host-resources.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";

/** The image as a signer leaves it: a new checksum and a certificate table appended at the end. */
function signedImage(image: Buffer): Buffer {
  const signed = Buffer.concat([image, Buffer.alloc(16, 0x5a)]);
  signed.writeUInt32LE(0x1234, 88 + 64);
  signed.writeUInt32LE(image.length, 88 + 112 + 32);
  signed.writeUInt32LE(16, 88 + 112 + 36);
  return signed;
}

// The real spawn of a helper that never answers, under the caller's own deadline.
function sleepingReply() {
  return async (_file: string, _args: string[], options: { timeout: number }, callback: (error: Error | null, stdout: Buffer, stderr: Buffer) => void) => {
    const { execFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const sleeper = sleepingHelper();
    execFile(sleeper.file, sleeper.args, { timeout: options.timeout, windowsHide: true, encoding: "buffer" }, (error, stdout, stderr) => callback(error, stdout, stderr));
  };
}

async function unavailable(query: Promise<unknown>, message: string): Promise<void> {
  const error = await query.then(() => undefined, (failure: unknown) => failure as NodeJS.ErrnoException);
  expect(error).toMatchObject({ message, code: "ETIMEDOUT" });
  expect(isWindowsPathKindHelperUnavailable(error)).toBe(true);
  expect(error?.message).not.toContain("Reinstall");
  expect(error?.message).not.toContain(sleepingHelper().file);
}

function helperReply(stdout: string | Buffer = "", stderr = "", error: Error | null = null) {
  return (_file: string, _args: string[], options: { encoding?: string }, callback: (error: Error | null, stdout: Buffer | string, stderr: Buffer | string) => void) => {
    const bytes = typeof stdout === "string" ? Buffer.from(stdout) : stdout;
    if (options.encoding === "utf8") callback(error, bytes.toString("utf8"), stderr);
    else callback(error, bytes, Buffer.from(stderr));
  };
}

describe("Windows folder classifier launcher", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    configureHostResources({ resourcePath: "/trusted/resources", isPackaged: true });
    mocks.execFile.mockReset();
    mocks.accessSync.mockReset();
    mocks.lockWindowsExecutableAsync.mockReset().mockImplementation(async (path: string) => ({ path, bytes: mocks.readFileSync(path), close: vi.fn() }));
    vi.stubGlobal("process", { ...process, platform: "win32", arch: "x64" });
  });

  it.each(["1", "shared"])("does not allow a runtime flag (%s) or pin to switch a packaged host to the trial", mode => {
    vi.stubGlobal("__AVE_WINDOWS_QUERY_CORE__", { relativePath: "unused.exe", sha256: "0".repeat(64) });
    vi.stubGlobal("process", { ...process, env: { ...process.env, AVE_NATIVE_WINDOWS_QUERIES: mode } });
    const home = vi.fn(() => "C:\\test");
    queryService.configureWindowsQueryCore(home);
    expect(home).not.toHaveBeenCalled();
    expect(queryService.windowsQueryCore()).toBeUndefined();
  });

  it("asks the selected owner for each mapping, validates its paths and never retries a refusal", async () => {
    const owner = new queryService.WindowsQueryCore("unused", "");
    const selected = vi.spyOn(queryService, "windowsQueryCore").mockReturnValue(owner);
    const query = vi.spyOn(owner, "query").mockResolvedValueOnce("\\Device\\Volume")
      .mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce("C:\\Windows\\System32").mockResolvedValueOnce("C:\\Bad\\..\\System32");
    try {
      await expect(queryDosDevice("X:/")).rejects.toThrow("not a drive letter");
      await expect(queryDosDevice("X:")).resolves.toBe("\\Device\\Volume");
      await expect(queryDosDevice("X:")).resolves.toBeNull();
      await expect(queryDosDevice("X:")).rejects.toThrow("denied");
      await expect(queryWindowsSystemDirectory()).resolves.toBe("C:\\Windows\\System32");
      await expect(queryWindowsSystemDirectory()).rejects.toThrow("invalid path");
      await expect(queryWindowsSystemDirectory(1, performance.now() - 100)).rejects.toMatchObject({ name: "TimeoutError" });
      expect(query.mock.calls.map(([op]) => op)).toEqual(["dosDevice", "dosDevice", "dosDevice", "systemDirectory", "systemDirectory"]);
      expect(mocks.execFile).not.toHaveBeenCalled();
    } finally {
      selected.mockRestore();
    }
  });

  it("resolves the packaged asset under the host resources", () => {
    expect(resolveWindowsPathKindHelper()).toBe(join("/trusted/resources", "windows-path-kind", "x64", "ave-path-kind.exe"));
  });

  it("holds a fresh overlapping drive lock only for its own request and rejects a changed image", async () => {
    const image = helperImage("verified");
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(image));
    mocks.readFileSync.mockReturnValue(image);
    const lock = vi.spyOn(locked, "lockWindowsExecutable");
    const done = deferred<void>();
    const signal = new AbortController().signal;
    try {
      withWindowsPathKindHelper(() => {});
      const task = withWindowsPathKindHelperAsync(() => done.promise, signal, undefined, "overlap-idle");
      const held = lock.mock.results[1]?.value;
      expect(held.close).not.toHaveBeenCalled();
      expect(mocks.lockWindowsExecutableAsync).not.toHaveBeenCalled();
      done.resolve();
      await task;
      expect(held.close).toHaveBeenCalledOnce();
      mocks.readFileSync.mockReturnValue(helperImage("changed"));
      const launch = vi.fn();
      await expect(withWindowsPathKindHelperAsync(launch, signal, undefined, "overlap-idle")).rejects.toSatisfy(isWindowsPathKindHelperUnavailable);
      expect(launch).not.toHaveBeenCalled();
      expect(lock.mock.results[2]?.value.close).toHaveBeenCalledOnce();
    } finally {
      _releaseWindowsHelperPinsForTest();
      lock.mockRestore();
    }
  });

  it("refuses changed checkout bytes before any drive, Documents or system directory spawn", async () => {
    configureHostResources({ resourcePath: "/trusted/resources", isPackaged: false });
    const built = helperImage("built output");
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(built));
    mocks.readFileSync.mockReturnValueOnce(built);
    expect(resolveWindowsPathKindHelper()).toBe(join("/trusted/resources", "windows-path-kind", "x64", "ave-path-kind.exe"));

    const changed = helperImage("independently supplied bytes");
    mocks.readFileSync.mockReturnValue(changed);
    await expect(queryDosDevice("C:")).rejects.toSatisfy(isWindowsPathKindHelperUnavailable);
    await expect(queryWindowsDocumentsDirectory()).rejects.toSatisfy(isWindowsPathKindHelperUnavailable);
    await expect(queryWindowsSystemDirectory()).rejects.toSatisfy(isWindowsPathKindHelperUnavailable);
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it("refuses an installed helper whose image is not the bundle's before any drive, Documents or system directory spawn", async () => {
    const resources = resolve(dirname(process.execPath), "resources");
    configureHostResources({ resourcePath: resources, isPackaged: true });
    const built = helperImage("built output");
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(built));
    const changed = helperImage("independently supplied bytes");
    mocks.readFileSync.mockReturnValue(changed);
    expect(() => resolveWindowsPathKindHelper()).toThrow("does not match this build");
    await expect(queryDosDevice("C:")).rejects.toSatisfy(isWindowsPathKindHelperUnavailable);
    await expect(queryWindowsDocumentsDirectory()).rejects.toSatisfy(isWindowsPathKindHelperUnavailable);
    await expect(queryWindowsSystemDirectory()).rejects.toSatisfy(isWindowsPathKindHelperUnavailable);
    mocks.readFileSync.mockReturnValue(Buffer.from("not an image"));
    expect(() => resolveWindowsPathKindHelper()).toThrow("does not match this build");
    expect(mocks.execFile).not.toHaveBeenCalled();

    mocks.readFileSync.mockReturnValue(signedImage(built));
    expect(resolveWindowsPathKindHelper()).toBe(join(resources, "windows-path-kind", "x64", "ave-path-kind.exe"));
  });

  it("runs the helper on the drive letter alone, hidden and bounded, and returns its one line", async () => {
    mocks.execFile.mockImplementation(helperReply("\\Device\\Mup\\;LanmanRedirector\\server\\share\r\n"));
    await expect(queryDosDevice("Z:")).resolves.toBe("\\Device\\Mup\\;LanmanRedirector\\server\\share");
    expect(mocks.execFile).toHaveBeenCalledWith(
      join("/trusted/resources", "windows-path-kind", "x64", "ave-path-kind.exe"),
      ["Z:"],
      { windowsHide: true, timeout: TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs, encoding: "buffer" },
      expect.any(Function),
    );
  });

  it("fails clearly without the asset, off Windows, or for anything but a drive, and never runs a command", async () => {
    mocks.accessSync.mockImplementationOnce(() => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); });
    // Unavailable, yet with no file-system code: a missing helper says nothing about the folder being read. Its install path stays out
    // of the message, which reaches the privacy failure reason, the boot gate and the audit log.
    const missing = await queryDosDevice("C:").then(() => { throw new Error("resolved"); }, (error: unknown) => error as Error);
    expect(missing.message).toBe("Windows folder classifier is missing. Ave cannot tell whether a drive is on another computer, "
      + "so it reads no folder on a drive. Restart Ave; if it persists, reinstall Ave.");
    expect(isWindowsPathKindHelperUnavailable(missing)).toBe(true);
    expect(missing).not.toHaveProperty("code");
    await expect(queryDosDevice("C:\\x")).rejects.toThrow("not a drive letter");
    await expect(queryDosDevice("\\\\server\\share")).rejects.toThrow("not a drive letter");
    vi.stubGlobal("process", { ...process, platform: "darwin", arch: "x64" });
    await expect(queryDosDevice("C:")).rejects.toThrow("requires Windows");
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it("rejects malformed UTF-8 in a drive mapping", async () => {
    const mapping = "\\Device\\HarddiskVolume-\ufffd";
    mocks.execFile.mockImplementationOnce(helperReply(`${mapping}\n`));
    await expect(queryDosDevice("C:")).resolves.toBe(mapping);
    mocks.execFile.mockImplementationOnce(helperReply(Buffer.concat([Buffer.from("\\Device\\HarddiskVolume-"), Buffer.from([0xff, 0x0a])])));
    await expect(queryDosDevice("C:")).rejects.toThrow(/encoding utf-8/i);
  });

  it("names a helper that does not answer within the policy bound as unavailable, with no reinstall advice", async () => {
    mocks.execFile.mockImplementationOnce(sleepingReply());
    await unavailable(queryDosDevice("Q:"), "the Windows folder classifier for Q: did not answer within 300 ms");
  });

  it("answers null when the OS has no mapping for the drive (exit 1), the one failure that is about the drive", async () => {
    mocks.execFile.mockImplementationOnce(helperReply("", "QueryDosDeviceW failed: 2\n", Object.assign(new Error("Command failed"), { code: 1 })));
    await expect(queryDosDevice("Q:")).resolves.toBeNull();
  });

  it("rejects a broken helper with its cause and what to do, never as an answer about the drive", async () => {
    const fail = (error: Error & { code?: number | string | null; killed?: boolean }, stdout = "", stderr = "") =>
      mocks.execFile.mockImplementationOnce(helperReply(stdout, stderr, error));
    const helper = join("/trusted/resources", "windows-path-kind", "x64", "ave-path-kind.exe");
    const rejection = (): Promise<Error> => queryDosDevice("Q:").then(() => { throw new Error("resolved"); }, (error: unknown) => error as Error);
    // A helper that could not start gave no answer: unavailable, restart wording, no path and no file-system code.
    fail(Object.assign(new Error(`spawn ${helper} EACCES`), { code: "EACCES", syscall: `spawn ${helper}`, path: helper }));
    const launch = await rejection();
    expect(launch.message).toBe("the Windows folder classifier for Q: could not start (EACCES). Restart Ave; if it persists, reinstall Ave.");
    expect(isWindowsPathKindHelperUnavailable(launch)).toBe(true);
    expect(launch).not.toHaveProperty("code");
    expect(launch).not.toHaveProperty("cause");
    fail(Object.assign(new Error(`Command failed: ${helper} Q:\nusage: ave-path-kind.exe X:`), { code: 2 }), "", "usage: ave-path-kind.exe X:\n");
    await expect(queryDosDevice("Q:")).rejects.toThrow("usage: ave-path-kind.exe X:");
    fail(Object.assign(new Error(`Command failed: ${helper} Q:`), { code: 3 }), "", "could not write the mapping\n");
    await expect(queryDosDevice("Q:")).rejects.toThrow("could not write the mapping");
    // With nothing on stderr the exit status stands in for the spawn message, which names the install path.
    fail(Object.assign(new Error(`Command failed: ${helper} Q:`), { code: 4 }));
    const exit = await rejection();
    expect(exit.message).toBe("the Windows folder classifier failed for Q: (exit 4). Reinstall Ave; in a development checkout, build it with bun run build:windows-path-kind.");
    expect(isWindowsPathKindHelperUnavailable(exit)).toBe(false);
    expect(exit).not.toHaveProperty("cause");
    mocks.execFile.mockImplementationOnce(helperReply());
    await expect(queryDosDevice("Q:")).rejects.toThrow("not one mapping");
    mocks.execFile.mockImplementationOnce(helperReply("a\nb\n"));
    await expect(queryDosDevice("Q:")).rejects.toThrow("not one mapping");
  });
});

describe("native Documents directory launcher", () => {
  beforeEach(() => {
    configureHostResources({ resourcePath: "/trusted/resources", isPackaged: true });
    mocks.execFile.mockReset();
    mocks.execFileSync.mockReset().mockReturnValue(Buffer.from("D:\\Documents\r\n"));
    mocks.accessSync.mockReset();
    vi.stubGlobal("process", { ...process, platform: "win32", arch: "x64" });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("lets the event loop run while the Documents helper stalls and settles on cancellation", async () => {
    const abort = new AbortController();
    mocks.execFile.mockImplementation((_file, _args, options, callback) => {
      options.signal.addEventListener("abort", () => callback(options.signal.reason, Buffer.alloc(0), Buffer.alloc(0)), { once: true });
    });
    const pending = Promise.resolve(queryWindowsDocumentsDirectory(abort.signal));
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    abort.abort(new Error("cancel Documents lookup"));
    await expect(pending).rejects.toThrow("cancel Documents lookup");
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
  });

  it("names a Documents helper that does not answer within the policy bound as unavailable", async () => {
    mocks.execFile.mockImplementationOnce(sleepingReply());
    await unavailable(Promise.resolve(queryWindowsDocumentsDirectory()), "The Windows Documents lookup did not answer within 300 ms");
  });

  it("bounds the Documents lookup and rejects a helper timeout", async () => {
    mocks.execFile.mockImplementation(helperReply("", "", new Error("Documents helper timed out")));
    await expect(Promise.resolve(queryWindowsDocumentsDirectory())).rejects.toThrow("Documents helper timed out");
    expect(mocks.execFile).toHaveBeenCalledWith(expect.any(String), ["--documents-directory"], expect.objectContaining({
      timeout: expect.any(Number), windowsHide: true, encoding: "buffer",
    }), expect.any(Function));
  });
});

describe("native system directory launcher", () => {
  beforeEach(() => {
    configureHostResources({ resourcePath: "/trusted/resources", isPackaged: true });
    mocks.execFile.mockReset();
    mocks.access.mockReset().mockResolvedValue(undefined);
    mocks.readFileSync.mockReset();
    mocks.lockWindowsExecutableAsync.mockReset();
    vi.stubGlobal("process", { ...process, platform: "win32", arch: "x64" });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it.each([7, 10])("counts %i ms of helper access against the launch deadline", async (elapsed) => {
    const access = deferred<void>();
    mocks.access.mockReturnValueOnce(access.promise);
    mocks.execFile.mockImplementation(helperReply("D:\\OperatingSystem\\System32\n"));
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const pending = queryWindowsSystemDirectory(10, performance.now() + 10);
      expect(mocks.access).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(elapsed);
      access.resolve();
      if (elapsed === 10) {
        await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
        expect(mocks.execFile).not.toHaveBeenCalled();
      } else {
        await expect(pending).resolves.toBe("D:\\OperatingSystem\\System32");
        expect(mocks.execFile).toHaveBeenCalledWith(expect.any(String), ["--system-directory"], expect.objectContaining({ timeout: 3 }), expect.any(Function));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an expired deadline before opening the pinned helper", async () => {
    const image = helperImage("built output");
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(image));
    mocks.readFileSync.mockReturnValue(image);
    await expect(queryWindowsSystemDirectory(10, performance.now())).rejects.toMatchObject({ name: "TimeoutError" });
    expect(mocks.readFileSync).not.toHaveBeenCalled();
    expect(mocks.lockWindowsExecutableAsync).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it("lets the host run and refuses to spawn when pinned preparation outlasts the deadline", async () => {
    const bytes = helperImage("built output");
    const close = vi.fn();
    const prepare = deferred<{ path: string; bytes: Buffer; close: () => void }>();
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(bytes));
    mocks.lockWindowsExecutableAsync.mockReturnValueOnce(prepare.promise);
    mocks.execFile.mockImplementation(helperReply("D:\\OperatingSystem\\System32\n"));
    mocks.readFileSync.mockReturnValueOnce(bytes);
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      const hostTurn = vi.fn();
      setTimeout(hostTurn, 1);
      const pending = queryWindowsSystemDirectory(10, performance.now() + 10);
      const result = pending.catch((error: unknown) => error);
      expect(mocks.readFileSync).not.toHaveBeenCalled();
      expect(mocks.lockWindowsExecutableAsync).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(hostTurn).toHaveBeenCalledOnce();
      expect(mocks.execFile).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(9);
      expect(await result).toMatchObject({ name: "TimeoutError" });
      const checkDeadline = mocks.lockWindowsExecutableAsync.mock.calls[0]?.[1];
      expect(checkDeadline).toThrow(expect.objectContaining({ name: "TimeoutError" }));

      prepare.resolve({ path: "held.exe", bytes, close });
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledOnce();
      expect(mocks.execFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("simulates the OS answer through the packaged helper with no inherited environment", async () => {
    vi.stubEnv("SystemRoot", "Z:\\untrusted");
    vi.stubEnv("WINDIR", "Y:\\untrusted");
    vi.stubEnv("ANTHROPIC_API_KEY", "parent-secret");
    mocks.execFile.mockImplementation(helperReply("D:\\OperatingSystem\\System32\r\n"));
    await expect(queryWindowsSystemDirectory()).resolves.toBe("D:\\OperatingSystem\\System32");
    const helper = join("/trusted/resources", "windows-path-kind", "x64", "ave-path-kind.exe");
    expect(mocks.execFile).toHaveBeenCalledWith(
      helper,
      ["--system-directory"],
      { ...windowsSystemDirectorySpawnOptions(helper), encoding: "buffer", timeout: TOOL_TIMEOUT_POLICY.globalCeilingMs },
      expect.any(Function),
    );
  });

  it("refuses missing helpers and unsupported platforms without another lookup", async () => {
    mocks.access.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));
    await expect(queryWindowsSystemDirectory()).rejects.toThrow("classifier is missing");
    vi.stubGlobal("process", { ...process, platform: "linux" });
    await expect(queryWindowsSystemDirectory()).rejects.toThrow("requires Windows");
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it("names a system directory helper that does not answer within the caller's bound as unavailable", async () => {
    mocks.execFile.mockImplementationOnce(sleepingReply());
    await unavailable(queryWindowsSystemDirectory(300), "The Windows system directory query did not answer within 300 ms");
  });

  it("rejects malformed UTF-8 in a system directory", async () => {
    const directory = "D:\\OperatingSystem-\ufffd\\System32";
    mocks.execFile.mockImplementationOnce(helperReply(`${directory}\n`));
    await expect(queryWindowsSystemDirectory()).resolves.toBe(directory);
    mocks.execFile.mockImplementationOnce(helperReply(Buffer.concat([Buffer.from("D:\\OperatingSystem-"), Buffer.from([0xff]), Buffer.from("\\System32\n")])));
    await expect(queryWindowsSystemDirectory()).rejects.toThrow(/encoding utf-8/i);
  });

  it("does not treat helper failure as a missing mapping or return an environment-derived directory", async () => {
    mocks.execFile.mockImplementation(helperReply("C:\\Windows\\System32\n", "", Object.assign(new Error("Fixture helper failed"), { code: 1 })));
    await expect(queryWindowsSystemDirectory()).rejects.toThrow("Windows system directory query failed");
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
  });

  it.each(["", "relative", "C:\\", "C:\\Windows\\..\\untrusted", "C:\\Windows\\System32\nD:\\Other", "\\\\server\\Windows\\System32", "C:\\Windows\\System32:alternate", "C:\\Windows\\System32\0"])("refuses a malformed simulated native answer %j", async (answer) => {
    mocks.execFile.mockImplementation(helperReply(answer));
    await expect(queryWindowsSystemDirectory()).rejects.toThrow("invalid path");
  });

  it("fails on unexpected native diagnostics even with a plausible path", async () => {
    mocks.execFile.mockImplementation(helperReply("C:\\Windows\\System32\n", "Unexpected native diagnostic"));
    await expect(queryWindowsSystemDirectory()).rejects.toThrow("query failed");
  });

  it.each([512, 513])("preserves verifier command headroom for a simulated %i-character system root", async (length) => {
    const root = `C:\\${"a".repeat(250)}\\${"b".repeat(250)}\\${"c".repeat(length - 505)}`;
    expect(root).toHaveLength(length);
    const directory = `${root}\\System32`;
    mocks.execFile.mockImplementation(helperReply(`${directory}\n`));
    if (length === 512) await expect(queryWindowsSystemDirectory()).resolves.toBe(directory);
    else await expect(queryWindowsSystemDirectory()).rejects.toThrow("invalid path");
  });
});


it.skipIf(process.platform !== "win32").each([false, true])(
  "queries the OEM code page once per process, including failure %s",
  async (fails) => {
    vi.resetModules();
    const { configureHostResources } = await import("../host-resources.js");
    const { queryWindowsOemCodePage, windowsPathKindHelperIn } = await import("../windows-paths/path-kind-launcher.js");
    const resourcePath = resolve("trusted", "resources");
    configureHostResources({ resourcePath, isPackaged: false });
    const close = vi.fn();
    const image = helperImage("OEM query fixture");
    const binary = windowsPathKindHelperIn(resourcePath);
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(image));
    mocks.lockWindowsExecutableAsync.mockReset().mockResolvedValue({ path: binary, bytes: image, close });
    mocks.execFile.mockReset().mockImplementation(helperReply("949\r\n", "", fails ? new Error("lookup failed") : null));
    try {
      const first = queryWindowsOemCodePage();
      expect(queryWindowsOemCodePage()).toBe(first);
      await expect(first).resolves.toBe(fails ? undefined : 949);
      await expect(queryWindowsOemCodePage()).resolves.toBe(fails ? undefined : 949);
      expect(mocks.lockWindowsExecutableAsync).toHaveBeenCalledExactlyOnceWith(binary, expect.any(Function));
      expect(mocks.execFile).toHaveBeenCalledExactlyOnceWith(binary, ["--oem-code-page"], {
        encoding: "utf8", windowsHide: true, signal: expect.any(AbortSignal), maxBuffer: 1024,
      }, expect.any(Function));
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
