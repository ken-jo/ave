import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLinuxWrapperProgramFixtures } from "../../__tests__/support/linux-wrapper-programs.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { configureHostResources } from "../../main/host-resources.js";
import {
  assertPerExecFilesystemSupported,
  buildPerCommandSandboxCustomConfig,
  buildSandboxConfig,
  getDefaultSensitiveReadDenyPaths,
  getDefaultSensitiveWriteDenyEntries,
} from "../asrt-sandbox.js";

vi.mock("../../shared/windows-path-facts.js", async original =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));

const HOST_PLATFORM = process.platform;
const HOST_RESOURCES = resolve("resources");

describe("shared sandbox filesystem policy", () => {
  registerLinuxWrapperProgramFixtures();
  let root: string;
  let home: string;
  let userData: string;
  let workspace: string;
  let secrets: string;
  let protectedWrite: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ave-filesystem-policy-")));
    home = join(root, "home");
    userData = join(root, "user-data");
    secrets = join(home, "secrets");
    protectedWrite = join(secrets, "project");
    workspace = join(root, "workspace");
    for (const dir of [protectedWrite, workspace, userData]) mkdirSync(dir, { recursive: true });
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("AVE_HOME", home);
    configureHostResources({ resourcePath: HOST_RESOURCES, isPackaged: false });
    setProcessPlatform("linux");
  });

  afterEach(() => {
    setProcessPlatform(HOST_PLATFORM);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps the workspace and withholds shared grants beneath the protected read floor", () => {
    const dataChild = join(userData, "Partitions");
    mkdirSync(dataChild);
    const requested = [workspace, protectedWrite, dataChild];
    const fs = buildSandboxConfig({ allowRead: requested, allowWrite: requested, userDataDir: userData }).filesystem;
    expect(fs.allowRead).toEqual([workspace]);
    expect(fs.allowWrite).toEqual([workspace]);
    expect(fs.denyRead).toEqual(expect.arrayContaining([secrets, userData]));
  });

  it("withholds Linux command grants beneath the protected floor and identifies the covering deny", () => {
    const requested = [workspace, protectedWrite];
    const debug = vi.spyOn(console, "log");
    try {
      const fs = buildPerCommandSandboxCustomConfig({
        allowRead: requested,
        allowWrite: requested,
        denyRead: getDefaultSensitiveReadDenyPaths(),
      })?.filesystem;
      expect(fs?.allowRead).toEqual([workspace]);
      expect(fs?.allowWrite).toEqual([workspace]);
      expect(fs?.denyRead).toContain(secrets);
      expect(debug).toHaveBeenCalledWith(expect.stringContaining("write root withheld"), { path: protectedWrite, deny: secrets });
      expect(debug).toHaveBeenCalledWith(expect.stringContaining("read grant withheld"), { path: protectedWrite, deny: secrets });
    } finally {
      debug.mockRestore();
    }
  });

  it.each(["linux", "darwin"] as const)("requires pinned write roots to restate the deny list on %s", (platform) => {
    setProcessPlatform(platform);
    expect(() => buildPerCommandSandboxCustomConfig({ allowWrite: [workspace], pinWriteRoots: true })).toThrow(
      "pinWriteRoots needs denyWrite restated; a per-command denyWrite replaces the shared deny floor",
    );
  });

  it.runIf(HOST_PLATFORM === "darwin")("pins the canonical macOS write root while withholding the protected read grant", () => {
    setProcessPlatform("darwin");
    const alias = join(root, "workspace-link");
    symlinkSync(workspace, alias, "dir");
    const fs = buildPerCommandSandboxCustomConfig({
      allowRead: [workspace, protectedWrite],
      allowWrite: [alias, protectedWrite],
      denyRead: getDefaultSensitiveReadDenyPaths(),
      denyWrite: getDefaultSensitiveWriteDenyEntries(),
      pinWriteRoots: true,
    })?.filesystem;
    expect(fs?.allowRead).toEqual([workspace]);
    expect(fs?.allowWrite).toEqual([workspace, protectedWrite]);
    expect(fs?.denyRead).toContain(secrets);
    expect(fs?.denyWrite).toContain(join(workspace, ".ave-pinned-write-root"));
    expect(fs?.denyWrite).not.toContain(join(alias, ".ave-pinned-write-root"));
    expect(fs?.denyWrite).toContain(join(root, ".zshenv"));
  });

  it("refuses a pinned per-command write grant on Windows", () => {
    setProcessPlatform("win32");
    expect(() => assertPerExecFilesystemSupported({
      allowWrite: [workspace],
      denyWrite: [],
      pinWriteRoots: true,
    }, "wrapToolCommand")).toThrow("only per-exec denyRead/denyWrite are supported");
  });

  it("keeps configured read and write denies alongside the deduplicated mandatory floor", () => {
    const readDeny = join(root, "private");
    const writeDeny = join(workspace, "locked");
    const startupPath = join(root, ".zshenv");
    mkdirSync(readDeny);
    mkdirSync(writeDeny);
    const settings = {
      allowWrite: [workspace],
      denyRead: [readDeny, secrets],
      denyWrite: [writeDeny, startupPath],
    };
    const shared = buildSandboxConfig(settings).filesystem;
    expect(shared.denyRead.filter(path => path === secrets)).toHaveLength(1);
    expect(shared.denyRead).toContain(readDeny);
    expect(shared.denyWrite.filter(path => path === startupPath)).toHaveLength(1);
    expect(shared.denyWrite).toEqual(expect.arrayContaining([writeDeny, join(root, ".zshrc")]));

    const command = buildPerCommandSandboxCustomConfig({
      ...settings,
      denyRead: [...getDefaultSensitiveReadDenyPaths(), ...settings.denyRead],
      pinWriteRoots: true,
    })?.filesystem;
    expect(command?.allowWrite).toEqual([workspace]);
    expect(command?.denyRead?.filter(path => path === secrets)).toHaveLength(1);
    expect(command?.denyRead).toContain(readDeny);
    expect(command?.denyWrite?.filter(path => path === startupPath)).toHaveLength(1);
    expect(command?.denyWrite).toEqual(expect.arrayContaining([writeDeny, join(root, ".zshrc")]));
    expect(command?.denyWrite).not.toContain(join(workspace, ".ave-pinned-write-root"));
  });

  it("materializes and names the plugin-owned read-deny roots on Linux", () => {
    const roots = [join(home, "plugins"), join(home, "agent-plugin-data"), join(home, "packages", "agent-plugin")];
    expect(roots.map(path => existsSync(path))).toEqual([false, false, false]);
    expect(buildPerCommandSandboxCustomConfig({ denyRead: [] })?.filesystem?.denyRead).toEqual([]);
    expect(buildPerCommandSandboxCustomConfig({ denyRead: [], denyPluginsRoot: true })?.filesystem?.denyRead).toEqual(roots);
    expect(roots.map(path => existsSync(path))).toEqual([true, true, true]);
    setProcessPlatform("darwin");
    expect(buildPerCommandSandboxCustomConfig({ denyRead: [], denyPluginsRoot: true })?.filesystem?.denyRead)
      .toEqual(roots.map(path => `${path.slice(0, -1)}[${path.slice(-1)}]`));
  });

  it.each([
    ["linux", "denyPluginsRoot needs denyRead restated"],
    ["win32", "denyPluginsRoot is refused on Windows"],
  ] as const)("reports the reason a plugin-deny configuration is refused on %s", (platform, reason) => {
    setProcessPlatform(platform);
    expect(() => buildPerCommandSandboxCustomConfig({ denyPluginsRoot: true })).toThrow(reason);
  });
});
