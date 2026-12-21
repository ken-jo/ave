// What a Linux holder start does when a step after its ready byte fails (review #764 P2-3): the holder is stopped
// before the error leaves, since the caller never received it; only a changed placeholder becomes the integrity refusal.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isHostGitWorkspaceAvailable } from "../../shared/host-git.js";
import { sandboxQuarantineRoot } from "../sandbox-quarantine.js";
import { snapshotSandboxGitControls } from "../sandbox-write-policy.js";

const fake = vi.hoisted(() => ({
  validate: vi.fn((): void => {}),
  releaseForeignClaims: vi.fn(async (): Promise<void> => {}),
  release: vi.fn(async (): Promise<void> => {}),
  dispose: vi.fn(async (_reason?: string) => ({ code: 0, signal: null })),
  runtimeRoot: vi.fn<() => string>(),
  built: vi.fn<(proxySocket: unknown) => void>(),
  argv: vi.fn<(args: readonly string[]) => void>(),
  image: vi.fn<(image: unknown) => void>(),
  writeRoots: [] as string[],
}));

vi.mock("../mxc-runtime-root.js", async (actual) => ({
  ...await actual<typeof import("../mxc-runtime-root.js")>(),
  requireMxcContainerStartRoot: fake.runtimeRoot,
}));
vi.mock("../mxc-linux-placeholders.js", async (actual) => ({
  ...await actual<typeof import("../mxc-linux-placeholders.js")>(),
  holdMxcLinuxPlaceholders: async () => ({
    grants: { readwrite: fake.writeRoots, readonly: [], denied: [], chainFolders: [], ungrantedDenies: [], watched: undefined },
    validate: fake.validate, releaseForeignClaims: fake.releaseForeignClaims, release: fake.release,
    recordHolder: () => {},
  }),
}));
vi.mock("../mxc-linux.js", async (actual) => ({
  ...await actual<typeof import("../mxc-linux.js")>(),
  buildBubblewrapHolderRequest: (input: { proxySocket: unknown; argv: readonly string[] }) => {
    fake.built(input.proxySocket);
    fake.argv(input.argv);
    return { process: { cwd: "/" } };
  },
}));
vi.mock("../mxc-linux-holder-launch.js", async (actual) => ({
  ...await actual<typeof import("../mxc-linux-holder-launch.js")>(),
  translateLinuxHolderRequest: async () => ({ options: [], command: ["sh", "-c", "true"], seccomp: Buffer.alloc(0) }),
  linuxHolderLaunchDigest: () => "digest",
  startLinuxHolder: async (_call: unknown, options: {
    sealedImage?: unknown;
    beforeRelease(): Promise<void>;
    afterVerifiedStop(): Promise<void>;
  }) => {
    fake.image(options.sealedImage);
    await options.beforeRelease();
    return {
      process: { pid: 1 }, confinement: "linux-container", dispose: async (reason?: string) => {
        const exit = await fake.dispose(reason);
        await options.afterVerifiedStop();
        return exit;
      },
    };
  },
}));

const { createLinuxHolderStaging, startLinuxContainerHolder } = await import("../holder-admission-linux.js");
const { ContainerPlaceholderChangedError } = await import("../mxc-linux-placeholders.js");

it.skipIf(process.platform === "win32")("removes holder staging even if the short socket directory cannot be removed", async () => {
  const base = mkdtempSync(join(tmpdir(), "ave-admission-linux-"));
  fake.runtimeRoot.mockReturnValue(base);
  const run = await createLinuxHolderStaging();
  const socketDir = dirname(run.socketPath);
  const leftover = join(socketDir, "leftover");
  try {
    writeFileSync(leftover, "");
    await expect(run.remove()).rejects.toMatchObject({
      name: "AggregateError", errors: [expect.objectContaining({ code: "ENOTEMPTY" })],
    });
    expect(existsSync(run.folder)).toBe(false);
    expect(existsSync(leftover)).toBe(true);
  } finally {
    rmSync(leftover, { force: true });
    await run.remove();
    rmSync(base, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("keeps an online holder's proxy path within budget with a long runtime root", async () => {
  const base = mkdtempSync(join(tmpdir(), "ave-admission-linux-"));
  const runtime = join(base, "deep-cache-".repeat(12));
  mkdirSync(runtime);
  fake.runtimeRoot.mockReturnValue(runtime);
  const runs: Awaited<ReturnType<typeof createLinuxHolderStaging>>[] = [];
  try {
    const first = await createLinuxHolderStaging();
    runs.push(first);
    const second = await createLinuxHolderStaging();
    runs.push(second);
    expect(first.socketPath).not.toBe(second.socketPath);
    for (const run of runs) {
      expect(dirname(run.folder)).toBe(runtime);
      expect(Buffer.byteLength(run.socketPath)).toBeLessThanOrEqual(103);
      expect(statSync(dirname(run.socketPath)).mode & 0o777).toBe(0o700);
    }
    await first.remove();
    expect(existsSync(dirname(second.socketPath))).toBe(true);
  } finally {
    for (const run of runs) await run.remove();
    rmSync(base, { recursive: true, force: true });
  }
  for (const run of runs) expect(existsSync(dirname(run.socketPath))).toBe(false);
});

describe("a Linux holder start that fails after its ready byte", () => {
  let folder: string;
  beforeEach(() => { folder = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-admission-linux-"))); });
  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
    fake.writeRoots.length = 0;
    for (const spy of Object.values(fake)) if (vi.isMockFunction(spy)) spy.mockClear();
    vi.unstubAllEnvs();
    fake.validate.mockImplementation(() => {});
    fake.releaseForeignClaims.mockImplementation(async () => {});
  });

  const start = (sealedImageIdentity?: string, executable = "/bin/sh") => startLinuxContainerHolder({
    ...(sealedImageIdentity ? { sealedImageIdentity } : {}),
    label: "test", route: { programs: { launcher: "/l", helper: "/h", env: {}, validate: () => {} }, helperSha256: "0", captureFolder: "/c",
      bwrap: { path: "/usr/bin/bwrap", identity: "1" } } as never,
    rows: { model: {} as never, lookups: { canonical: (path: string) => path } as never,
      gitControlSnapshot: fake.writeRoots.length === 0 ? undefined : snapshotSandboxGitControls(fake.writeRoots), writeRoots: fake.writeRoots },
    staging: { folder },
    argv: [executable], cwd: "/", env: {}, proxySocket: "offline", commandId: "c", assertGrants: () => {}, recheck: () => {},
    signal: new AbortController().signal,
  });

  it("keeps the descriptor mount at the executable so $ORIGIN/../lib resolves inside the package", async () => {
    const executable = "/sealed/encoder/bin/worker";
    const holder = await start("verified", executable);
    try {
      const command = fake.argv.mock.calls[0]?.[0][0];
      if (!command) throw new Error("Missing worker command");
      expect(command).toBe(executable);
      expect(fake.image).toHaveBeenCalledWith({ path: executable, identity: "verified" });
      expect(posix.resolve(posix.dirname(command), "../lib")).toBe("/sealed/encoder/lib");
    } finally {
      await holder.dispose();
    }
  });

  it.skipIf(process.platform === "win32").each(["directory", "symlink"] as const)(
    "releases a stopped holder and sweeps the unchanged root when another root is replaced by a %s", async (replacementKind) => {
      vi.stubEnv("AVE_HOME", join(folder, "host"));
      const root = join(folder, "write");
      const retired = join(folder, "retired");
      const unchanged = join(folder, "unchanged");
      mkdirSync(root);
      mkdirSync(unchanged);
      fake.writeRoots.push(root, unchanged);
      const holder = await start();
      expect(isHostGitWorkspaceAvailable(root)).toBe(false);
      expect(isHostGitWorkspaceAvailable(unchanged)).toBe(false);
      writeFileSync(join(root, "config"), "retired contents");
      writeFileSync(join(unchanged, "config"), "quarantine contents");
      renameSync(root, retired);
      const replacement = replacementKind === "directory" ? root : join(folder, "replacement");
      mkdirSync(replacement);
      writeFileSync(join(replacement, "config"), "replacement contents");
      if (replacementKind === "symlink") symlinkSync(replacement, root, "dir");

      await expect(holder.dispose()).resolves.toEqual({ code: 0, signal: null });
      expect(fake.dispose).toHaveBeenCalledOnce();
      expect(fake.release).toHaveBeenCalledOnce();
      expect(fake.dispose.mock.invocationCallOrder[0]).toBeLessThan(fake.release.mock.invocationCallOrder[0] ?? 0);
      expect(readFileSync(join(root, "config"), "utf8")).toBe("replacement contents");
      expect(readFileSync(join(retired, "config"), "utf8")).toBe("retired contents");
      expect(existsSync(join(unchanged, "config"))).toBe(false);
      expect(isHostGitWorkspaceAvailable(unchanged)).toBe(true);
      expect(isHostGitWorkspaceAvailable(root)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32").each(["unchanged", "directory", "symlink"] as const)(
    "sweeps cross-root Git metadata before releasing holds when the store root is %s", async (storeRootState) => {
      vi.stubEnv("AVE_HOME", join(folder, "host"));
      const checkout = join(folder, "checkout");
      const storage = join(folder, "storage");
      const store = join(storage, "metadata");
      mkdirSync(checkout);
      mkdirSync(store, { recursive: true });
      const marker = join(checkout, ".git");
      writeFileSync(marker, `gitdir: ${store}\n`);
      writeFileSync(join(store, "HEAD"), "ref: refs/heads/main\n");
      fake.writeRoots.push(checkout, storage);
      const holder = await start();
      expect(isHostGitWorkspaceAvailable(checkout)).toBe(false);
      expect(isHostGitWorkspaceAvailable(storage)).toBe(false);

      const storeControl = join(store, "config.worktree");
      writeFileSync(storeControl, "new store control");
      const nestedMarker = join(checkout, "nested", ".git");
      mkdirSync(nestedMarker, { recursive: true });
      const retired = join(folder, "retired");
      if (storeRootState !== "unchanged") {
        renameSync(storage, retired);
        const replacement = storeRootState === "directory" ? storage : join(folder, "replacement");
        mkdirSync(join(replacement, "metadata"), { recursive: true });
        writeFileSync(join(replacement, "metadata", "config.worktree"), "replacement control");
        if (storeRootState === "symlink") symlinkSync(replacement, storage, "dir");
      }

      await expect(holder.dispose()).resolves.toEqual({ code: 0, signal: null });
      expect(fake.release).toHaveBeenCalledOnce();
      expect(existsSync(nestedMarker)).toBe(false);
      expect(readFileSync(marker, "utf8")).toBe(`gitdir: ${store}\n`);
      if (storeRootState === "unchanged") {
        expect(existsSync(storeControl)).toBe(false);
        expect(isHostGitWorkspaceAvailable(checkout)).toBe(true);
        expect(isHostGitWorkspaceAvailable(storage)).toBe(true);
      } else {
        expect(readFileSync(storeControl, "utf8")).toBe("replacement control");
        expect(readFileSync(join(retired, "metadata", "config.worktree"), "utf8")).toBe("new store control");
        expect(isHostGitWorkspaceAvailable(checkout)).toBe(false);
        expect(isHostGitWorkspaceAvailable(storage)).toBe(false);
      }
    },
  );

  it.skipIf(process.platform === "win32")("keeps an unchanged root held if its quarantine fails after verified exit", async () => {
    vi.stubEnv("AVE_HOME", join(folder, "host"));
    const root = join(folder, "write");
    mkdirSync(root);
    fake.writeRoots.push(root);
    const holder = await start();
    const quarantine = sandboxQuarantineRoot();
    const [slot] = readdirSync(quarantine);
    if (slot === undefined) throw new Error("Expected a holder quarantine slot");
    renameSync(join(quarantine, slot), join(quarantine, "retired-slot"));
    mkdirSync(join(quarantine, slot));
    const config = join(root, "config");
    writeFileSync(config, "retained contents");

    await expect(holder.dispose()).resolves.toEqual({ code: 0, signal: null });
    expect(fake.release).toHaveBeenCalledOnce();
    expect(readFileSync(config, "utf8")).toBe("retained contents");
    expect(isHostGitWorkspaceAvailable(root)).toBe(false);
  });

  it("stops the holder and keeps the error when releasing the other runs' claims fails", async () => {
    fake.releaseForeignClaims.mockRejectedValue(new Error("journal lock timed out"));
    await expect(start()).rejects.toThrow("journal lock timed out");
    expect(fake.dispose).toHaveBeenCalledTimes(1);
    expect(fake.dispose.mock.invocationCallOrder[0]).toBeLessThan(fake.release.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY);
  });

  it("stops the holder and keeps the error when the ready-byte validation fails for another reason", async () => {
    fake.validate.mockImplementation(() => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); });
    await expect(start()).rejects.toThrow("EACCES");
    expect(fake.dispose).toHaveBeenCalledTimes(1);
    expect(fake.releaseForeignClaims).not.toHaveBeenCalled();
  });

  it("stops the holder and refuses by name as integrity when a placeholder changed", async () => {
    fake.validate.mockImplementation(() => { throw new ContainerPlaceholderChangedError("/w/.vscode"); });
    await expect(start()).rejects.toMatchObject({ reason: "integrity" });
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  // Row O-01 (round 10): the online endpoint is read from the staging, so only what was created together is paired.
  it.skipIf(process.platform === "win32")("O-01 takes an online holder's proxy socket from its own staging, and refuses a staging paired with another's socket", async () => {
    fake.runtimeRoot.mockReturnValue(folder);
    const own = await createLinuxHolderStaging();
    const other = await createLinuxHolderStaging();
    const online = (staging: Parameters<typeof startLinuxContainerHolder>[0]["staging"]) => startLinuxContainerHolder({
      label: "test", route: { programs: { launcher: "/l", helper: "/h", env: {}, validate: () => {} }, helperSha256: "0", captureFolder: "/c",
        bwrap: { path: "/usr/bin/bwrap", identity: "1" } } as never,
      rows: { model: {} as never, lookups: {} as never, gitControlSnapshot: undefined, writeRoots: [] },
      staging, argv: ["/bin/sh"], cwd: "/", env: {}, proxySocket: "staging", commandId: "c", assertGrants: () => {}, recheck: () => {},
      signal: new AbortController().signal,
    });
    try {
      const refusal = "the holder's staging is not one this process created with a proxy socket";
      // A genuine, live allocation of another staging, beside this staging's folder.
      await expect(online({ ...own, sockets: other.sockets, socketPath: other.socketPath })).rejects.toThrow(refusal);
      await expect(online({ folder: own.folder })).rejects.toThrow(refusal);
      expect(fake.built).not.toHaveBeenCalled();
      expect(fake.dispose).not.toHaveBeenCalled();
      // The staging itself: the request is built with the allocation that staging owns.
      await expect(online(own)).resolves.toMatchObject({ confinement: "linux-container" });
      expect(fake.built.mock.calls).toEqual([[own.sockets]]);
    } finally {
      await own.remove();
      await other.remove();
    }
  });

  it("returns the holder when both steps pass (control)", async () => {
    await expect(start()).resolves.toMatchObject({ confinement: "linux-container" });
    expect(fake.dispose).not.toHaveBeenCalled();
  });
});
