import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLinuxWrapperProgramFixtures } from "../../__tests__/support/linux-wrapper-programs.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { configureHostResources } from "../../main/host-resources.js";
import { buildSandboxConfig } from "../asrt-sandbox.js";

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
  });
});
