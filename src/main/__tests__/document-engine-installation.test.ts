// Exercise installation and admission independently of the runner's platform and filesystem permissions.
import { ok } from "node:assert/strict";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

const fixtures = vi.hoisted(() => ({
  extension: new TextEncoder().encode("pinned extension"),
  fetch: vi.fn(), verifyPlatform: vi.fn(), system: vi.fn(), linuxFilter: vi.fn(), privateLocation: vi.fn(),
}));

/**
 * A Windows host has no `O_NOFOLLOW`. These cases simulate macOS through `process.platform` on any host, so the suite
 * also runs them with that constant absent, which reproduces a Windows host on this one.
 */
const host = vi.hoisted(() => ({
  noFollow: true,
  inaccessibleExecutable: undefined as string | undefined,
  posixReceiptBirthtime: false,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const constants = { ...actual.constants };
  Object.defineProperty(constants, "O_NOFOLLOW", { enumerable: true,
    get: () => host.noFollow ? actual.constants.O_NOFOLLOW : undefined });
  return { ...actual, constants, default: { ...actual, constants },
    fstatSync: (fd: number, options?: Parameters<typeof actual.fstatSync>[1]) => {
      const stat = actual.fstatSync(fd, options);
      if (host.posixReceiptBirthtime) setReceiptFixtureBirthtime(stat);
      return stat;
    },
    lstatSync: (path: Parameters<typeof actual.lstatSync>[0], options?: Parameters<typeof actual.lstatSync>[1]) => {
      if (typeof path === "string" && isLinuxFixturePath(path)) return linuxStat(path, false, options?.bigint);
      const stat = actual.lstatSync(path, options);
      if (stat && path === join(home, "document-engine")) setNamespaceFixtureMode(stat, path === writableNamespace);
      if (stat && host.posixReceiptBirthtime && path === join(home, "document-engine", "installation.json")) {
        setReceiptFixtureBirthtime(stat);
      }
      return stat;
    },
    statSync: (path: Parameters<typeof actual.statSync>[0], options?: Parameters<typeof actual.statSync>[1]) => {
      if (typeof path === "string" && isLinuxFixturePath(path)) return linuxStat(path, true, options?.bigint);
      const stat = actual.statSync(path, options);
      if (stat && path === join(home, "document-engine")) setNamespaceFixtureMode(stat, path === writableNamespace);
      return stat;
    },
    readlinkSync: (path: Parameters<typeof actual.readlinkSync>[0], options?: Parameters<typeof actual.readlinkSync>[1]) =>
      typeof path === "string" && isLinuxFixturePath(path) ? linuxLink(path) : Reflect.apply(actual.readlinkSync, actual, [path, options]),
    accessSync: (...args: Parameters<typeof actual.accessSync>) => {
      if (args[0] === host.inaccessibleExecutable && args[1] === constants.X_OK) throw new Error("Execute access denied");
      if (typeof args[0] === "string" && isLinuxFixturePath(args[0])) return linuxAccess(args[0]);
      return actual.accessSync(...args);
    },
  };
});
// With macOS simulated on a host without no-follow opens, the production opener refuses, fail-closed. The installer's
// opener is therefore replaced on such a host only, by one doing what the opener does on Windows: links refused by
// lstat, then the opened handle's identity checked against it. Everywhere else the production opener runs.
vi.mock("../codex-executable-artifact.js", async (original) => {
  const actual = await original<typeof import("../codex-executable-artifact.js")>();
  const { constants, promises: fs } = await import("node:fs");
  return { ...actual, openExecutableFile: async (path: string) => {
    if (typeof constants.O_NOFOLLOW === "number") return actual.openExecutableFile(path);
    const before = await fs.lstat(path, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) throw new actual.CodexExecutableArtifactError();
    const handle = await fs.open(path, constants.O_RDONLY);
    const opened = await handle.stat({ bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      await handle.close();
      throw new actual.CodexExecutableArtifactError("Executable changed while opening");
    }
    return handle;
  } };
});
vi.mock("../../permissions/mxc-linux.js", () => ({ isLinuxSocketFilterProven: fixtures.linuxFilter }));
vi.mock("../../core/network-guard.js", () => ({ fetchPublicHttpResponse: fixtures.fetch }));
vi.mock("../codex-executable-location.js", async (original) => ({ ...await original<typeof import("../codex-executable-location.js")>(), assertCodexLocations: async (...args: Parameters<typeof import("../codex-executable-location.js").assertCodexLocations>) => {
  if (args[1]?.requireRootOwnership) {
    await (await original<typeof import("../codex-executable-location.js")>()).assertCodexLocations(...args);
  } else await fixtures.privateLocation(...args);
}, createPrivateTempDirectory: () => mkdtemp(join(home, "conversion-")) }));
vi.mock("../managed-child-processes.js", async original => ({
  ...await original<typeof import("../managed-child-processes.js")>(),
  spawnManaged: vi.fn(() => { throw new Error("Unexpected conversion launch"); }),
}));
vi.mock("../document-engine-release-pins.js", async () => {
  const { createHash } = await import("node:crypto");
  return { DOCUMENT_ENGINE_IMPORT_EXTENSION: { filename: "H2Orestart.oxt", bytes: fixtures.extension.length,
    sha256: createHash("sha256").update(fixtures.extension).digest("hex"),
    url: "https://github.com/ebandal/H2Orestart/releases/download/v0.8.0/H2Orestart.oxt" } };
});
vi.mock("../document-engine-signature.js", () => ({ verifyDocumentEngineAppSignature: fixtures.verifyPlatform }));
vi.mock("../document-engine-system-command.js", () => ({ runDocumentEngineSystemCommand: fixtures.system }));

withSourceHostResources();

const HOST_PLATFORM = process.platform;
let home: string;
let apps: string;
let previousHome: string | undefined;
let installer: typeof import("../document-engine-installation.js");
let writableNamespace: string | undefined;

function setNamespaceFixtureMode(stat: { mode: number | bigint }, writable: boolean): void {
  const mode = writable ? 0o770 : 0o700;
  stat.mode = typeof stat.mode === "bigint" ? (stat.mode & ~0o777n) | BigInt(mode) : (stat.mode & ~0o777) | mode;
}

function setReceiptFixtureBirthtime(stat: { ino: number | bigint; birthtimeNs?: bigint }): void {
  if (typeof stat.ino === "bigint") stat.birthtimeNs = stat.ino;
}

async function modelPosixReceiptBirthtime(): Promise<void> {
  // Reusing a deleted name can inherit its creation time. Model birth time as a property of the inode.
  host.posixReceiptBirthtime = true;
  const receipt = join(home, "document-engine", "installation.json");
  const { promises: fs } = await import("node:fs");
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === receipt) {
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, "stat").mockImplementation((async (options) => {
        const info = options?.bigint ? await stat({ bigint: true }) : await stat();
        setReceiptFixtureBirthtime(info);
        return info;
      }) as typeof handle.stat);
    }
    return handle;
  });
}

type LinuxEntry = { ino: number; mode: number; kind: "directory" | "file" | "link"; target?: string };
const LINUX_SYSTEM = "/system";
let linuxEntries: Map<string, LinuxEntry> | undefined;
let linuxInode = 0;

function isLinuxFixturePath(path: string): boolean {
  return linuxEntries !== undefined
    && (path === "/" || path === LINUX_SYSTEM || path.startsWith(`${LINUX_SYSTEM}/`));
}

function linuxEntry(path: string): LinuxEntry {
  const entry = linuxEntries?.get(path);
  if (!entry) throw Object.assign(new Error("Fixture path does not exist"), { code: "ENOENT" });
  return entry;
}

function linuxLink(path: string): string {
  const { target } = linuxEntry(path);
  ok(target);
  return target;
}

function linuxRealpath(path: string): string {
  while (linuxEntry(path).kind === "link") path = posix.resolve(posix.dirname(path), linuxLink(path));
  return path;
}

function linuxStat(path: string, follow: boolean, bigint = false) {
  const { ino, mode, kind } = linuxEntry(follow ? linuxRealpath(path) : path);
  const number = bigint ? BigInt : (value: number) => value;
  return {
    dev: number(1), ino: number(ino), mode: number(mode), uid: number(0), gid: number(0), nlink: number(1),
    size: number(1), mtimeNs: 1n, ctimeNs: 1n,
    isDirectory: () => kind === "directory",
    isFile: () => kind === "file",
    isSymbolicLink: () => kind === "link",
  };
}

function linuxAccess(path: string): void {
  if ((linuxEntry(linuxRealpath(path)).mode & 0o111) === 0) throw new Error("Execute access denied");
}

function putLinuxEntry(path: string, kind: LinuxEntry["kind"], mode = 0o755, target?: string): void {
  ok(linuxEntries);
  linuxEntries.set(path, { ino: ++linuxInode, kind, mode, target });
}

function moveLinuxEntry(from: string, to: string): void {
  ok(linuxEntries);
  linuxEntries.set(to, linuxEntry(from));
  linuxEntries.delete(from);
}

/** A LibreOffice.app the way the user installs it: the engine and its package tool, executable. */
async function installApp(layout = "Contents/MacOS") {
  const root = join(apps, "LibreOffice.app");
  const executable = join(root, layout, "soffice");
  const unopkg = join(root, layout, "unopkg");
  await mkdir(join(root, layout), { recursive: true });
  if (layout === "Contents/MacOS") await writeFile(join(root, "Contents", "Info.plist"), "26.8.3.1");
  for (const [path, text] of [[executable, "engine"], [unopkg, "package manager"]] as const) {
    await writeFile(path, text);
    await chmod(path, 0o755);
  }
  // What admission sees: the canonical paths of the bundle and of its two executables.
  return { root: await realpath(root), executable: await realpath(executable), unopkg: await realpath(unopkg) };
}


beforeEach(async () => {
  host.noFollow = true;
  host.inaccessibleExecutable = undefined;
  host.posixReceiptBirthtime = false;
  vi.resetModules();
  vi.clearAllMocks();
  fixtures.linuxFilter.mockReturnValue(false);
  setProcessPlatform("darwin");
  fixtures.verifyPlatform.mockResolvedValue(undefined);
  fixtures.privateLocation.mockResolvedValue(undefined);
  fixtures.system.mockResolvedValue("26.8.3.1\n");
  previousHome = process.env.AVE_HOME;
  home = await mkdtemp(join(tmpdir(), "ave-document-install-"));
  apps = await mkdtemp(join(tmpdir(), "ave-document-apps-"));
  process.env.AVE_HOME = home;
  fixtures.fetch.mockImplementation(async (url: string, options: { authorizeTarget: (url: URL) => Promise<void> }) => {
    await options.authorizeTarget(new URL(url));
    return new Response(fixtures.extension);
  });
  installer = await import("../document-engine-installation.js");
  installer.initializeDocumentEngineInstallationNetwork(vi.fn());
  const root = join(apps, "LibreOffice.app");
  installer._setDocumentEngineAppCandidatesForTest([{ root, executable: join(root, "Contents", "MacOS", "soffice"), unopkg: join(root, "Contents", "MacOS", "unopkg") }]);
});

afterEach(async () => {
  linuxEntries = undefined;
  writableNamespace = undefined;
  installer._setDocumentEngineAppCandidatesForTest(undefined);
  setProcessPlatform(HOST_PLATFORM);
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.AVE_HOME; else process.env.AVE_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
  await rm(apps, { recursive: true, force: true });
});

describe.each([
  { hostKind: "a host with no-follow opens", noFollow: true },
  { hostKind: "a host without them, as Windows", noFollow: false },
])("the document engine the user installed, on $hostKind", ({ noFollow }) => {
  beforeEach(() => { host.noFollow = noFollow; });

  it("reports a missing app, downloads nothing and writes nothing", async () => {
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({ phase: "app-missing" });
    expect(await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
    await expect(installer.installDocumentEngine(() => {}, new AbortController().signal)).rejects.toMatchObject({ code: "app-missing" });
    expect(fixtures.fetch).not.toHaveBeenCalled();
    expect(await readdir(home)).toEqual([]);
  });

  it("reports an installed app without Ave's extension as absent, read-only, with only the extension to download", async () => {
    await installApp();
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({ phase: "absent", downloadBytes: fixtures.extension.length });
    expect(await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
    expect(fixtures.fetch).not.toHaveBeenCalled();
    expect(fixtures.verifyPlatform).not.toHaveBeenCalled();
  });

  it("installs only the pinned extension, verifies the app's publisher, and hands out the app itself", async () => {
    const app = await installApp();
    const phases: string[] = [];
    await installer.installDocumentEngine(state => phases.push(state.phase), new AbortController().signal);
    expect(phases.at(-1)).toBe("ready");
    expect(fixtures.fetch).toHaveBeenCalledOnce();
    const [call] = fixtures.fetch.mock.calls;
    ok(call);
    const options = call[1];
    expect(options).toMatchObject({ credentials: "omit" });
    await expect(options.authorizeTarget(new URL("https://download.documentfoundation.org/libreoffice/stable/26.8.1/x.dmg"))).rejects.toMatchObject({ code: "download-failed" });
    expect(fixtures.verifyPlatform).toHaveBeenNthCalledWith(1, app.root, expect.anything(), "admission", undefined);
    expect(fixtures.verifyPlatform).toHaveBeenNthCalledWith(2, app.root, expect.anything(), "readiness", undefined);
    const installation = await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal);
    ok(installation);
    expect(installation).toMatchObject({ executable: app.executable, unopkg: app.unopkg, version: "26.8.3.1" });
    expect(await readFile(installation.extensionPath)).toEqual(Buffer.from(fixtures.extension));
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({ phase: "ready", version: "26.8.3.1" });
    const signal = new AbortController().signal;
    const timing = {};
    await expect(installation.verifyBeforeSpawn(signal, timing)).resolves.toBeUndefined();
    expect(fixtures.verifyPlatform).toHaveBeenLastCalledWith(app.root, signal, "launch", timing);
  });

  it("refuses an app whose publisher signature fails, publishing nothing", async () => {
    await installApp();
    fixtures.verifyPlatform.mockRejectedValue(new Error("Document engine signature is invalid"));
    await expect(installer.installDocumentEngine(() => {}, new AbortController().signal)).rejects.toMatchObject({ code: "signature-failed" });
    expect(await readdir(join(home, "document-engine"))).toEqual([]);
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({ phase: "error", error: "signature-failed" });
    expect(await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
  });

  // Host-skipped on Windows: creating a file symlink there needs elevated rights or developer mode.
  it.skipIf(HOST_PLATFORM === "win32")("refuses an engine whose executable resolves outside the signed bundle, before any signature check", async () => {
    const app = await installApp();
    // A genuine-looking bundle whose package tool is a link to a binary elsewhere: the seal does not cover that binary.
    const elsewhere = join(apps, "elsewhere-unopkg");
    await writeFile(elsewhere, "other tool");
    await chmod(elsewhere, 0o755);
    await rm(app.unopkg);
    await symlink(elsewhere, app.unopkg);
    await expect(installer.installDocumentEngine(() => {}, new AbortController().signal)).rejects.toMatchObject({ code: "signature-failed" });
    expect(fixtures.verifyPlatform).not.toHaveBeenCalled();
  });

  it("refuses an extension that does not match its pin", async () => {
    await installApp();
    fixtures.fetch.mockImplementation(async () => new Response(new TextEncoder().encode("other extension")));
    await expect(installer.installDocumentEngine(() => {}, new AbortController().signal)).rejects.toMatchObject({ code: "integrity-failed" });
    expect(await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
  });

  it("removes only Ave's part on uninstall and leaves the app the user installed", async () => {
    const app = await installApp();
    await installer.installDocumentEngine(() => {}, new AbortController().signal);
    const installation = await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal);
    ok(installation);
    const marker = join(home, "document-engine", "keep.txt");
    await writeFile(marker, "unrelated");
    await installer.uninstallDocumentEngine();
    expect(await readFile(marker, "utf8")).toBe("unrelated");
    expect(await readFile(app.executable, "utf8")).toBe("engine");
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({ phase: "absent" });
    expect(() => installation.assertCurrent()).toThrow("no longer current");
  });

  it("replaces an engine an earlier Ave installed into its namespace with the user's app", async () => {
    await installApp();
    const legacy = "slot-00000000-0000-4000-8000-000000000000";
    await mkdir(join(home, "document-engine", legacy, "payload"), { recursive: true, mode: 0o700 });
    await writeFile(join(home, "document-engine", "installation.json"), JSON.stringify({ schema: 2, version: "26.8.1", platform: "darwin",
      arch: "arm64", slot: legacy, treeDigest: "a".repeat(64), identityDigest: "b".repeat(64) }));
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({ phase: "absent" });
    expect(await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
    await modelPosixReceiptBirthtime();
    await installer.installDocumentEngine(() => {}, new AbortController().signal);
    expect(await readdir(join(home, "document-engine"))).not.toContain(legacy);
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({ phase: "ready" });
  });

  it("stops trusting an app replaced after admission, and admits the new one afresh", async () => {
    const app = await installApp();
    await installer.installDocumentEngine(() => {}, new AbortController().signal);
    const installation = await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal);
    ok(installation);
    // An update in place: new bytes under the same name.
    await rm(app.executable);
    await writeFile(app.executable, "engine, updated");
    await chmod(app.executable, 0o755);
    expect(() => installation.assertCurrent()).toThrow(expect.objectContaining({ code: "integrity-failed" }));
    fixtures.system.mockResolvedValue("26.8.4.1\n");
    const updated = await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal);
    expect(updated).toMatchObject({ executable: app.executable, version: "26.8.4.1" });
    expect(fixtures.verifyPlatform).toHaveBeenCalledTimes(3);
  });

  it("refuses a spawn once Ave's extension bytes changed, and reports it", async () => {
    await installApp();
    await installer.installDocumentEngine(() => {}, new AbortController().signal);
    const installation = await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal);
    ok(installation);
    await writeFile(installation.extensionPath, "changed extension bytes");
    await expect(installation.verifyBeforeSpawn(new AbortController().signal)).rejects.toMatchObject({ code: "integrity-failed" });
    await vi.waitFor(async () => {
      await expect(installer.getDocumentEngineInstallationState()).rejects.toMatchObject({ code: "integrity-failed" });
    });
  });

  it("does not treat a corrupt receipt as absence", async () => {
    await installApp();
    await mkdir(join(home, "document-engine"), { recursive: true, mode: 0o700 });
    await writeFile(join(home, "document-engine", "installation.json"), "{");
    await expect(installer.getDocumentEngineInstallationState()).rejects.toMatchObject({ code: "integrity-failed" });
  });
});

it("refuses a macOS version file replaced after signature verification", async () => {
  const app = await installApp();
  const plist = join(app.root, "Contents", "Info.plist");
  fixtures.verifyPlatform.mockImplementationOnce(async () => {
    const replacement = join(apps, "replacement.plist");
    await writeFile(replacement, "99.1");
    await rename(replacement, plist);
  });
  fixtures.system.mockImplementation(async () => readFile(plist, "utf8"));
  const phases: string[] = [];
  await expect.soft(installer.installDocumentEngine(state => phases.push(state.phase), new AbortController().signal))
    .rejects.toMatchObject({ code: "integrity-failed" });
  expect.soft(phases).not.toContain("ready");
  expect(await readdir(join(home, "document-engine"))).toEqual([]);
});

it("rechecks the macOS bundle seal before publishing a committed installation", async () => {
  const app = await installApp();
  const sealed = join(app.root, "Contents", "sealed-resource");
  await writeFile(sealed, "signed");
  fixtures.verifyPlatform.mockImplementation(async () => {
    if (await readFile(sealed, "utf8") !== "signed") throw new Error("Invalid bundle seal");
  });
  const namespace = join(home, "document-engine");
  const receipt = join(namespace, "installation.json");
  const { setAtomicWriteGuard } = await import("../../lib/atomic-file.js");
  setAtomicWriteGuard(path => path === receipt ? {
    committed() { writeFileSync(sealed, "changed"); },
    failed() {},
  } : undefined);
  try {
    const phases: string[] = [];
    await expect.soft(installer.installDocumentEngine(state => phases.push(state.phase), new AbortController().signal))
      .rejects.toMatchObject({ code: "signature-failed" });
    expect.soft(phases).not.toContain("ready");
    expect(await readdir(namespace)).toEqual([]);
  } finally {
    setAtomicWriteGuard(undefined);
  }
});

it.each([true, false])("reports an engine integrity error on the first conversion after a seal failure (status read: %s)", async (readStatus) => {
  const app = await installApp();
  const sealed = join(app.root, "Contents", "sealed-resource");
  await writeFile(sealed, "signed");
  fixtures.verifyPlatform.mockImplementation(async () => {
    if (await readFile(sealed, "utf8") !== "signed") throw new Error("Invalid bundle seal");
  });
  const signal = new AbortController().signal;
  await installer.installDocumentEngine(() => {}, signal);
  const admitted = await installer.getVerifiedDocumentEngineInstallation(signal);
  ok(admitted);
  await writeFile(sealed, "changed");
  // The sealed resource has its own identity, outside the recorded path anchors.
  expect(() => admitted.assertCurrent()).not.toThrow();
  if (readStatus) {
    await expect(installer.getDocumentEngineInstallationState()).rejects.toMatchObject({ code: "signature-failed" });
  }

  const { createDocumentObservationEngine } = await import("../../observation/libreoffice-engine.js");
  const { spawnManaged } = await import("../managed-child-processes.js");
  const engine = createDocumentObservationEngine();
  // The simulated macOS resident needs a UID to derive its instance pipe before launch verification.
  const lentUid = process.getuid === undefined;
  if (lentUid) process.getuid = () => 501;
  try {
    await expect.soft(engine.parse(Buffer.from("table"), "xlsx", 0, signal, { sessionId: "conversion" })).rejects.toMatchObject({
      name: "TableDocumentError", code: "engine-integrity-failed", cause: { code: "signature-failed" },
    });
    expect.soft(spawnManaged).not.toHaveBeenCalled();
    await expect.soft(installer.getVerifiedDocumentEngineInstallation(signal)).rejects.toMatchObject({ code: "signature-failed" });
    expect(() => admitted.assertCurrent()).toThrow(expect.objectContaining({ code: "signature-failed" }));
  } finally {
    if (lentUid) delete (process as { getuid?: () => number }).getuid;
    await engine.dispose?.();
  }
});

it("refuses macOS readiness when a sealed resource changes during the private slot ACL check", async () => {
  const app = await installApp();
  const sealed = join(app.root, "Contents", "sealed-resource");
  await writeFile(sealed, "signed");
  fixtures.verifyPlatform.mockImplementation(async () => {
    if (await readFile(sealed, "utf8") !== "signed") throw new Error("Invalid bundle seal");
  });
  const signal = new AbortController().signal;
  await installer.installDocumentEngine(() => {}, signal);
  const admitted = await installer.getVerifiedDocumentEngineInstallation(signal);
  ok(admitted);
  const slot = join(home, "document-engine", "slot-");
  fixtures.privateLocation.mockImplementation(async ([entry]: [{ path: string }]) => {
    if (entry.path.startsWith(slot)) {
      await writeFile(sealed, "changed");
      admitted.assertCurrent();
    }
  });

  const publish = vi.fn();
  await expect.soft(installer.readDocumentEngineInstallationState(publish)).rejects.toMatchObject({ code: "signature-failed" });
  expect(publish).not.toHaveBeenCalled();
});

it("waits for one async private slot ACL check before verifying the macOS seal and publishing status", async () => {
  await installApp();
  const signal = new AbortController().signal;
  await installer.installDocumentEngine(() => {}, signal);
  const slot = join(home, "document-engine", "slot-");
  const steps: string[] = [];
  fixtures.privateLocation.mockImplementation(async (entries: { path: string }[]) => {
    if (entries.some(entry => entry.path.startsWith(slot))) {
      await Promise.resolve();
      steps.push("slot ACL checked");
    }
  });
  fixtures.verifyPlatform.mockImplementationOnce(async () => {
    steps.push("seal verified");
  });

  const state = await installer.readDocumentEngineInstallationState(state => {
    steps.push("status published");
    return state;
  });
  expect(state.phase).toBe("ready");
  expect(steps).toEqual(["slot ACL checked", "seal verified", "status published"]);
});

it.each(["namespace mode", "route ACL"])("refuses macOS publication when the private %s changes after the receipt read", async (change) => {
  await installApp();
  await installer.installDocumentEngine(() => {}, new AbortController().signal);
  const namespace = join(home, "document-engine");
  const receipt = join(namespace, "installation.json");
  const { promises: fs } = await import("node:fs");
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === receipt) {
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementationOnce(async () => {
        await close();
        if (change === "namespace mode") fixtures.verifyPlatform.mockImplementationOnce(async () => { writableNamespace = namespace; });
        else fixtures.privateLocation.mockImplementation(async ([entry]: [{ path: string }]) => {
          if (entry.path.startsWith(join(namespace, "slot-"))) throw new Error("Private route access rules changed");
        });
      });
    }
    return handle;
  });

  const publish = vi.fn();
  await expect.soft(installer.readDocumentEngineInstallationState(publish)).rejects.toMatchObject({ code: "integrity-failed" });
  expect(publish).not.toHaveBeenCalled();
});

it.each([false, true])("rolls back its receipt on cancellation during the committed read (replacement: %s)", async (replaced) => {
  await installApp();
  const controller = new AbortController();
  const namespace = join(home, "document-engine");
  const receipt = join(namespace, "installation.json");
  const replacement = join(home, "replacement.json");
  const { promises: fs } = await import("node:fs");
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === receipt) {
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementationOnce(async () => {
        await close();
        controller.abort();
        if (replaced) {
          await writeFile(replacement, await readFile(receipt));
          await rename(replacement, receipt);
        }
      });
    }
    return handle;
  });

  const phases: string[] = [];
  await expect.soft(installer.installDocumentEngine(state => phases.push(state.phase), controller.signal))
    .rejects.toMatchObject({ code: "cancelled" });
  expect.soft(phases).not.toContain("ready");
  expect(await readdir(namespace)).toEqual(replaced ? ["installation.json"] : []);
});

// Windows and Linux are not offered. Windows behaves exactly as main did. Linux (lead decision 2026-11-28, pending the
// owner) loses the engine main offered until the slice 8 flip: it is refused like Windows before any discovery,
// download or signature check, except that the confined payload main installed can still be removed.
const HOST_ARCH = process.arch;
const LEGACY_SLOT = "slot-00000000-0000-4000-8000-000000000000";
/** The receipt main wrote for its confined Linux x64 payload. */
const legacyReceipt = (overrides: Record<string, unknown> = {}): string => JSON.stringify({ schema: 2, version: "26.8.1",
  platform: "linux", arch: "x64", slot: LEGACY_SLOT, treeDigest: "a".repeat(64), identityDigest: "b".repeat(64), ...overrides });

async function placeLegacyPayload(receipt: string): Promise<string> {
  const slot = join(home, "document-engine", LEGACY_SLOT);
  await mkdir(join(slot, "program"), { recursive: true, mode: 0o700 });
  await writeFile(join(slot, "program", "soffice.bin"), "payload");
  await writeFile(join(home, "document-engine", "installation.json"), receipt);
  return slot;
}

describe("the production executable opener", () => {
  it("still refuses, fail-closed, on macOS without a no-follow open", async () => {
    const actual = await vi.importActual<typeof import("../codex-executable-artifact.js")>("../codex-executable-artifact.js");
    const app = await installApp();
    host.noFollow = false;
    await expect(actual.openExecutableFile(app.executable)).rejects.toThrow("No-follow open is unavailable");
    // Control: with the flag present the same open succeeds. A Windows host has no such flag, so the control runs elsewhere.
    host.noFollow = true;
    if (HOST_PLATFORM !== "win32") await (await actual.openExecutableFile(app.executable)).close();
  });
});

describe.each(["win32", "linux"] as const)("the document engine on %s", (platform) => {
  beforeEach(() => {
    installer._setDocumentEngineAppCandidatesForTest(undefined);
    setProcessPlatform(platform);
    Object.defineProperty(process, "arch", { value: "x64", configurable: true });
  });
  afterEach(() => { Object.defineProperty(process, "arch", { value: HOST_ARCH, configurable: true }); });

  const unsupportedError = platform === "linux" ? "linux-socket-filter-unavailable" : "unsupported-platform";
  const unsupportedReason = platform === "linux" ? { error: unsupportedError } : {};

  it("reports main's unsupported payload and offers nothing", async () => {
    expect(await installer.getDocumentEngineInstallationState()).toEqual({ phase: "unsupported", ...unsupportedReason, version: "26.8.1",
      downloadBytes: fixtures.extension.length, downloadedBytes: 0, installedBytes: 0 });
    expect(await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
    expect(await installer.isDocumentEngineAppInstalled()).toBe(false);
  });

  it("refuses the install before any network step, signature check or write", async () => {
    await expect(installer.installDocumentEngine(() => {}, new AbortController().signal)).rejects.toMatchObject({ code: unsupportedError });
    expect(fixtures.fetch).not.toHaveBeenCalled();
    expect(fixtures.verifyPlatform).not.toHaveBeenCalled();
    expect(fixtures.system).not.toHaveBeenCalled();
    expect(await readdir(home)).toEqual([]);
  });

});

describe("a payload main installed", () => {
  beforeEach(() => {
    installer._setDocumentEngineAppCandidatesForTest(undefined);
    Object.defineProperty(process, "arch", { value: "x64", configurable: true });
  });
  afterEach(() => { Object.defineProperty(process, "arch", { value: HOST_ARCH, configurable: true }); });

  it("on Linux is offered for removal, removed by uninstall, and the engine stays unsupported", async () => {
    setProcessPlatform("linux");
    const slot = await placeLegacyPayload(legacyReceipt());
    expect(await installer.getDocumentEngineInstallationState()).toEqual({ phase: "unsupported", error: "linux-socket-filter-unavailable", version: "26.8.1",
      downloadBytes: fixtures.extension.length, downloadedBytes: 0, installedBytes: 0, legacyPayload: true });
    expect(await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
    await installer.uninstallDocumentEngine();
    expect(await readdir(join(home, "document-engine"))).toEqual([]);
    await expect(readFile(join(slot, "program", "soffice.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await installer.getDocumentEngineInstallationState()).toEqual({ phase: "unsupported", error: "linux-socket-filter-unavailable", version: "26.8.1",
      downloadBytes: fixtures.extension.length, downloadedBytes: 0, installedBytes: 0 });
    expect(fixtures.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["another arch", { arch: "arm64" }],
    ["another version", { version: "26.8.2" }],
    ["an extra key", { extra: true }],
    ["a path in the slot name", { slot: "../outside" }],
  ])("on Linux with %s is refused, kept, and not offered", async (_case, overrides) => {
    setProcessPlatform("linux");
    await placeLegacyPayload(legacyReceipt(overrides));
    expect(await installer.getDocumentEngineInstallationState()).not.toHaveProperty("legacyPayload");
    await expect(installer.uninstallDocumentEngine()).rejects.toMatchObject({ code: "integrity-failed" });
    expect(await readdir(join(home, "document-engine"))).toEqual(expect.arrayContaining([LEGACY_SLOT, "installation.json"]));
  });

  it("on a supported boot can be removed before LibreOffice is installed", async () => {
    setProcessPlatform("linux");
    fixtures.linuxFilter.mockReturnValue(true);
    installer._setDocumentEngineAppCandidatesForTest([]);
    await placeLegacyPayload(legacyReceipt());
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({ phase: "app-missing", legacyPayload: true });
    await installer.uninstallDocumentEngine();
    expect(await readdir(join(home, "document-engine"))).toEqual([]);
  });

  it.each([true, false])("offers and removes the installed extension with boot proof=%s", async (proof) => {
    setProcessPlatform("linux");
    fixtures.linuxFilter.mockReturnValue(proof);
    installer._setDocumentEngineAppCandidatesForTest([]);
    await placeLegacyPayload(JSON.stringify({ schema: 3, slot: LEGACY_SLOT }));
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({
      phase: proof ? "app-missing" : "unsupported", removableExtension: true,
    });
    expect(await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
    await installer.uninstallDocumentEngine();
    expect(await readdir(join(home, "document-engine"))).toEqual([]);
  });

  it.each([true, false])("refuses a schema 3 receipt with extra fields with boot proof=%s", async (proof) => {
    setProcessPlatform("linux");
    fixtures.linuxFilter.mockReturnValue(proof);
    installer._setDocumentEngineAppCandidatesForTest([]);
    await placeLegacyPayload(JSON.stringify({ schema: 3, slot: LEGACY_SLOT, extra: true }));
    expect(await installer.getDocumentEngineInstallationState()).not.toHaveProperty("removableExtension");
    await expect(installer.uninstallDocumentEngine()).rejects.toMatchObject({ code: "integrity-failed" });
  });

  it("on Windows refuses a current receipt and keeps its files", async () => {
    setProcessPlatform("win32");
    await placeLegacyPayload(JSON.stringify({ schema: 3, slot: LEGACY_SLOT }));
    await expect(installer.uninstallDocumentEngine()).rejects.toMatchObject({ code: "integrity-failed" });
    expect(await readdir(join(home, "document-engine"))).toEqual(expect.arrayContaining([LEGACY_SLOT, "installation.json"]));
    expect(await installer.getDocumentEngineInstallationState()).toEqual({ phase: "unsupported", version: "26.8.1",
      downloadBytes: fixtures.extension.length, downloadedBytes: 0, installedBytes: 0 });
  });

  it("on Windows is refused and kept, exactly as main refused any receipt", async () => {
    setProcessPlatform("win32");
    await placeLegacyPayload(legacyReceipt({ platform: "win32" }));
    await expect(installer.uninstallDocumentEngine()).rejects.toMatchObject({ code: "integrity-failed" });
    expect(await readdir(join(home, "document-engine"))).toEqual(expect.arrayContaining([LEGACY_SLOT, "installation.json"]));
    await placeLegacyPayload(legacyReceipt());
    await expect(installer.uninstallDocumentEngine()).rejects.toMatchObject({ code: "integrity-failed" });
    expect(await installer.getDocumentEngineInstallationState()).not.toHaveProperty("legacyPayload");
  });
});

describe("Linux document engine availability", () => {
  it("offers installation only while each Linux confinement route in use has a current filter proof", async () => {
    setProcessPlatform("linux");
    await installApp();
    fixtures.linuxFilter.mockReturnValue(true);
    expect((await installer.getDocumentEngineInstallationState()).phase).toBe("absent");
    fixtures.linuxFilter.mockReturnValue(false);
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({
      phase: "unsupported", error: "linux-socket-filter-unavailable",
    });
    await expect(installer.installDocumentEngine(() => {}, new AbortController().signal))
      .rejects.toMatchObject({ code: "linux-socket-filter-unavailable" });
    expect(fixtures.fetch).not.toHaveBeenCalled();
    expect(fixtures.system).not.toHaveBeenCalled();
  });
});

describe("Linux document engine admission", () => {
  async function linuxApp(protectedPath = true) {
    const root = posix.join(LINUX_SYSTEM, "office");
    const program = posix.join(root, "program");
    const app = { root, executable: posix.join(program, "soffice"), unopkg: posix.join(program, "unopkg") };
    linuxEntries = new Map();
    for (const directory of ["/", LINUX_SYSTEM, program]) putLinuxEntry(directory, "directory");
    putLinuxEntry(root, "directory", protectedPath ? 0o755 : 0o777);
    putLinuxEntry(app.executable, "file");
    putLinuxEntry(app.unopkg, "file");
    installer._setDocumentEngineAppCandidatesForTest([app]);
    const { promises: fs } = await import("node:fs");
    const { lstat, stat, realpath, readlink, access } = fs;
    vi.spyOn(fs, "lstat").mockImplementation((async (path, options) =>
      typeof path === "string" && isLinuxFixturePath(path) ? linuxStat(path, false, options?.bigint) : lstat(path, options)) as typeof fs.lstat);
    vi.spyOn(fs, "stat").mockImplementation((async (path, options) =>
      typeof path === "string" && isLinuxFixturePath(path) ? linuxStat(path, true, options?.bigint) : stat(path, options)) as typeof fs.stat);
    vi.spyOn(fs, "realpath").mockImplementation((async (path, options) =>
      typeof path === "string" && isLinuxFixturePath(path) ? linuxRealpath(path) : Reflect.apply(realpath, fs, [path, options])) as typeof fs.realpath);
    vi.spyOn(fs, "readlink").mockImplementation((async (path, options) =>
      typeof path === "string" && isLinuxFixturePath(path) ? linuxLink(path) : Reflect.apply(readlink, fs, [path, options])) as typeof fs.readlink);
    vi.spyOn(fs, "access").mockImplementation(async (path, mode) =>
      typeof path === "string" && isLinuxFixturePath(path) ? linuxAccess(path) : access(path, mode));
    setProcessPlatform("linux");
    fixtures.linuxFilter.mockReturnValue(true);
    fixtures.system.mockResolvedValue("LibreOffice 24.2.7.2 420(Build:2)\n");
    return app;
  }

  it("publishes the filter refusal if proof clears during app discovery", async () => {
    const app = await linuxApp();
    const { promises: fs } = await import("node:fs");
    vi.mocked(fs.stat).mockImplementationOnce((async path => {
      expect(path).toBe(app.executable);
      fixtures.linuxFilter.mockReturnValue(false);
      return linuxStat(app.executable, true);
    }) as typeof fs.stat);
    expect(await installer.getDocumentEngineInstallationState()).toMatchObject({
      phase: "unsupported", error: "linux-socket-filter-unavailable",
    });
  });

  it("refuses Linux admission when unopkg loses execute mode during download", async () => {
    const app = await linuxApp();
    fixtures.fetch.mockImplementationOnce(async () => {
      linuxEntry(app.unopkg).mode = 0o644;
      return new Response(fixtures.extension);
    });
    const phases: string[] = [];
    await expect.soft(installer.installDocumentEngine(state => phases.push(state.phase), new AbortController().signal))
      .rejects.toMatchObject({ code: "integrity-failed" });
    expect.soft(phases).not.toContain("ready");
    expect(fixtures.system).not.toHaveBeenCalled();
  });

  it("rechecks Linux execute access at publication with unchanged identity metadata", async () => {
    const app = await linuxApp();
    const namespace = join(home, "document-engine");
    const receipt = join(namespace, "installation.json");
    const { promises: fs } = await import("node:fs");
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === receipt) {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "close").mockImplementationOnce(async () => {
          await close();
          host.inaccessibleExecutable = app.unopkg;
        });
      }
      return handle;
    });
    const phases: string[] = [];
    await expect.soft(installer.installDocumentEngine(state => phases.push(state.phase), new AbortController().signal))
      .rejects.toMatchObject({ code: "integrity-failed" });
    expect.soft(phases).not.toContain("ready");
    expect(await readdir(namespace)).toEqual([]);
  });

  it("refuses to publish an extension replaced during the app version probe", async () => {
    await linuxApp();
    const namespace = join(home, "document-engine");
    fixtures.system.mockImplementationOnce(async () => {
      const [slot] = await readdir(namespace);
      ok(slot);
      const replacement = join(home, "replacement.oxt");
      await writeFile(replacement, "other extension!");
      await rename(replacement, join(namespace, slot, "H2Orestart.oxt"));
      return "LibreOffice 24.2.7.2 420(Build:2)\n";
    });

    const phases: string[] = [];
    await expect.soft(installer.installDocumentEngine(state => phases.push(state.phase), new AbortController().signal))
      .rejects.toMatchObject({ code: "integrity-failed" });
    expect.soft(phases).not.toContain("ready");
    expect(await readdir(namespace)).toEqual([]);
  });

  it("refuses publication when the slot namespace loses protection after receipt rename", async () => {
    await linuxApp();
    const namespace = join(home, "document-engine");
    const receipt = join(namespace, "installation.json");
    const { setAtomicWriteGuard } = await import("../../lib/atomic-file.js");
    const phases: string[] = [];
    setAtomicWriteGuard(path => path === receipt ? {
      committed() { writableNamespace = namespace; },
      failed() {},
    } : undefined);
    try {
      await expect.soft(installer.installDocumentEngine(state => phases.push(state.phase), new AbortController().signal))
        .rejects.toMatchObject({ code: "integrity-failed" });
      expect.soft(phases).not.toContain("ready");
      expect(await readdir(namespace)).toEqual([]);
    } finally {
      setAtomicWriteGuard(undefined);
    }
  });

  it("refuses receipt publication when proof clears during the atomic write", async () => {
    await linuxApp();
    const { setAtomicWriteGuard } = await import("../../lib/atomic-file.js");
    const phases: string[] = [];
    setAtomicWriteGuard((path) => {
      if (path === join(home, "document-engine", "installation.json")) fixtures.linuxFilter.mockReturnValue(false);
      return undefined;
    });
    try {
      await expect(installer.installDocumentEngine(state => phases.push(state.phase), new AbortController().signal))
        .rejects.toMatchObject({ code: "linux-socket-filter-unavailable" });
      expect(phases).not.toContain("ready");
      expect(await readdir(join(home, "document-engine"))).toEqual([]);
    } finally {
      setAtomicWriteGuard(undefined);
    }
  });

  it("invalidates an admitted app when an intermediate directory loses protection", async () => {
    const app = await linuxApp();
    const signal = new AbortController().signal;
    await installer.installDocumentEngine(() => {}, signal);
    const installation = await installer.getVerifiedDocumentEngineInstallation(signal);
    ok(installation);
    expect(installation.version).toBe("24.2.7.2");

    linuxEntry(posix.join(app.root, "program")).mode = 0o775;

    expect.soft(() => installation.assertCurrent()).toThrow(expect.objectContaining({ code: "integrity-failed" }));
    await vi.waitFor(async () => {
      await expect(installer.getDocumentEngineInstallationState()).rejects.toMatchObject({ code: "integrity-failed" });
    });
  });

  it("refuses receipt publication when the executable target changes during the atomic write", async () => {
    const app = await linuxApp();
    const target = posix.join(app.root, "program", "engine");
    moveLinuxEntry(app.executable, target);
    putLinuxEntry(app.executable, "link", 0o777, "engine");

    const { setAtomicWriteGuard } = await import("../../lib/atomic-file.js");
    const phases: string[] = [];
    setAtomicWriteGuard((path) => {
      if (path === join(home, "document-engine", "installation.json")) putLinuxEntry(target, "file");
      return undefined;
    });
    try {
      await expect.soft(installer.installDocumentEngine(state => phases.push(state.phase), new AbortController().signal))
        .rejects.toMatchObject({ code: "integrity-failed" });
      expect.soft(phases).not.toContain("ready");
      expect(await readdir(join(home, "document-engine"))).toEqual([]);
    } finally {
      setAtomicWriteGuard(undefined);
    }
  });

  it.each([false, true])("rolls back only its own receipt after a post-rename identity change (replacement: %s)", async (replaced) => {
    const app = await linuxApp();
    await modelPosixReceiptBirthtime();
    const namespace = join(home, "document-engine");
    const receipt = join(namespace, "installation.json");
    const replacementReceipt = join(home, "replacement.json");
    const replacement = JSON.stringify({ schema: 3, slot: "slot-12345678-1234-1234-1234-123456789abc" });
    if (replaced) await writeFile(replacementReceipt, replacement);

    const { setAtomicWriteGuard } = await import("../../lib/atomic-file.js");
    const phases: string[] = [];
    const signal = new AbortController().signal;
    const publish = (state: { phase: string }): void => { phases.push(state.phase); };
    setAtomicWriteGuard(path => path === receipt ? {
      committed() {
        putLinuxEntry(app.executable, "file");
        if (replaced) renameSync(replacementReceipt, receipt);
      },
      failed() {},
    } : undefined);
    try {
      await expect(installer.installDocumentEngine(publish, signal)).rejects.toMatchObject({ code: "integrity-failed" });
      expect(phases).not.toContain("ready");
    } finally {
      setAtomicWriteGuard(undefined);
    }

    if (replaced) {
      expect(await readFile(receipt, "utf8")).toBe(replacement);
      expect(await readdir(namespace)).toEqual(["installation.json"]);
    } else {
      expect.soft(await readdir(namespace)).toEqual([]);
      fixtures.system.mockResolvedValue("LibreOffice 24.2.7.3 420(Build:3)\n");
      await expect(installer.installDocumentEngine(publish, signal)).resolves.toBeUndefined();
      expect(await installer.getDocumentEngineInstallationState()).toMatchObject({ phase: "ready", version: "24.2.7.3" });
    }
  });

  it.each(["removed", "replaced", "rewritten"])("refuses install publication when its committed receipt is %s", async (change) => {
    await linuxApp();
    const namespace = join(home, "document-engine");
    const receipt = join(namespace, "installation.json");
    const replacement = join(home, "replacement.json");
    const { setAtomicWriteGuard } = await import("../../lib/atomic-file.js");
    const phases: string[] = [];
    const otherReceipt = JSON.stringify({ schema: 3, slot: LEGACY_SLOT });
    setAtomicWriteGuard(path => path === receipt ? {
      committed() {
        if (change === "removed") unlinkSync(receipt);
        else if (change === "rewritten") writeFileSync(receipt, otherReceipt);
        else {
          // A different inode selecting the very same slot must still invalidate this publication.
          writeFileSync(replacement, readFileSync(receipt));
          renameSync(replacement, receipt);
        }
      },
      failed() {},
    } : undefined);
    try {
      await expect.soft(installer.installDocumentEngine(state => phases.push(state.phase), new AbortController().signal))
        .rejects.toMatchObject({ code: "integrity-failed" });
      expect.soft(phases).not.toContain("ready");
      expect(await readdir(namespace)).toEqual(change === "replaced" ? ["installation.json"] : []);
    } finally {
      setAtomicWriteGuard(undefined);
    }
  });

  it("refuses status publication when the receipt is replaced after its descriptor was read", async () => {
    await linuxApp();
    await installer.installDocumentEngine(() => {}, new AbortController().signal);
    const receipt = join(home, "document-engine", "installation.json");
    const replacement = join(home, "replacement.json");
    await writeFile(replacement, await readFile(receipt));
    const { promises: fs } = await import("node:fs");
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === receipt) {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "close").mockImplementationOnce(async () => {
          await close();
          await rename(replacement, receipt);
        });
      }
      return handle;
    });
    const publish = vi.fn();
    await expect.soft(installer.readDocumentEngineInstallationState(publish)).rejects.toMatchObject({ code: "integrity-failed" });
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([true, false])("admits a system-owned Linux installation only if its path is protected (%s)", async (protectedPath) => {
    const app = await linuxApp(protectedPath);
    const install = installer.installDocumentEngine(() => {}, new AbortController().signal);
    if (!protectedPath) {
      await expect(install).rejects.toMatchObject({ code: "integrity-failed" });
      expect(fixtures.system).not.toHaveBeenCalled();
      return;
    }
    await install;
    expect(fixtures.verifyPlatform).not.toHaveBeenCalled();
    expect(fixtures.system).toHaveBeenCalledWith(app.executable, ["--version"], expect.any(AbortSignal), expect.any(Function));
    const installed = await installer.getVerifiedDocumentEngineInstallation(new AbortController().signal);
    ok(installed);
    expect(installed.version).toBe("24.2.7.2");
    fixtures.linuxFilter.mockReturnValue(false);
    expect(() => installed.assertCurrent()).toThrow(expect.objectContaining({ code: "linux-socket-filter-unavailable" }));
  });

  it.each(["target", "intermediate link"])(
    "readmits after replacing the symlink %s and refuses the old launch", async (replaced) => {
      const app = await linuxApp();
      const target = posix.join(app.root, "program", "engine");
      const hop = posix.join(app.root, "program", "engine-link");
      moveLinuxEntry(app.executable, target);
      putLinuxEntry(hop, "link", 0o777, "engine");
      putLinuxEntry(app.executable, "link", 0o777, "engine-link");
      const link = linuxStat(app.executable, false, true);
      const signal = new AbortController().signal;
      await installer.installDocumentEngine(() => {}, signal);
      const previous = await installer.getVerifiedDocumentEngineInstallation(signal);
      ok(previous);
      expect(previous.version).toBe("24.2.7.2");

      if (replaced === "target") {
        putLinuxEntry(target, "file");
      } else {
        putLinuxEntry(hop, "link", 0o777, "engine");
      }
      expect(linuxStat(app.executable, false, true)).toMatchObject({ ino: link.ino, ctimeNs: link.ctimeNs });
      fixtures.system.mockResolvedValue("LibreOffice 24.2.7.3 420(Build:3)\n");

      await expect.soft(previous.verifyBeforeSpawn(signal)).rejects.toMatchObject({ code: "integrity-failed" });
      const updated = await installer.getVerifiedDocumentEngineInstallation(signal);
      ok(updated);
      expect(updated.version).toBe("24.2.7.3");
      expect(fixtures.system).toHaveBeenCalledTimes(2);
      await expect(updated.verifyBeforeSpawn(signal)).resolves.toBeUndefined();
    },
  );
});
