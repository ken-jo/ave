import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { WriteFileTool, EditFileTool } from "../file-tools.js";
import { ensureFileAccess } from "../file-access-policy.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { seedableSettingsFile } from "../../__tests__/support/settings-file.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { validateShellCommandPathPolicy } from "../shell-path-policy.js";
import { shellQuote } from "../../lib/shell-resolver.js";
import { createSensitivePathMatcher, protectRuntimeSettingsPath } from "../../permissions/sensitive-paths.js";
import { secretsFilePath, settingsFilePath } from "../../data/settings-file-path.js";

let directory: string;
let path: string;
const releases: Array<() => void> = [];
function writeDecision(path: string) {
  const manager = new PermissionManager(join(directory, "permissions.json"));
  manager.setMode("allow");
  return manager.checkDetailed("write_file", "builtin", "write", undefined, { paths: [{ lexical: path, canonical: path, effect: "write" }] });
}
async function attemptSettingsMutation(name: "write_file" | "edit_file", input: Record<string, unknown>) {
  const manager = new PermissionManager(join(directory, "permissions.json"));
  manager.setMode("allow");
  const registry = new ToolRegistry();
  registry.register(new WriteFileTool());
  registry.register(new EditFileTool());
  const [result] = await new ToolExecutor(registry, undefined, manager).executeAll(
    [{ id: "settings-mutation", name, input }],
    { executionCwd: directory, sessionId: "settings-mutation", permissionContext: { trustOrigin: "user-keyboard", headless: true } },
  );
  return result!;
}
function protect(path: string): void {
  const release = protectRuntimeSettingsPath(path);
  if (typeof release === "function") releases.push(release);
}
const original = JSON.stringify({ documents: { openMode: "link" }, chat: { autoCompact: true } });
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "document-settings-floor-"));
  vi.stubEnv("AVE_HOME", join(directory, "ave"));
  path = seedableSettingsFile();
  writeFileSync(path, original);
});
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await cleanupTmpDir(directory);
});

describe("document settings user-only write floor", () => {
  it("protects the entire file with the existing sensitive-path policy", () => {
    expect(ensureFileAccess(path, { cwd: directory, extraAllowedDirectories: [], metadata: {} }, "write"))
      .toMatchObject({ isError: true, output: expect.stringContaining("Sensitive path:") });
  });

  it.each([
    { documents: { openMode: "direct" } },
    { documents: {} },
    { documents: null },
    {},
  ])("denies whole-file replacement with %j", async (replacement) => {
    const result = await new WriteFileTool().execute(
      { path, content: JSON.stringify(replacement) },
      { cwd: directory, extraAllowedDirectories: [], metadata: {} },
    );
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("Sensitive path:") });
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("denies an agent's nested mode edit", async () => {
    const result = await new EditFileTool().execute(
      { path, oldText: '"openMode":"link"', newText: '"openMode":"direct"' },
      { cwd: directory, extraAllowedDirectories: [], metadata: {} },
    );
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("Sensitive path:") });
    expect(readFileSync(path, "utf8")).toBe(original);
  });
  it("protects the key file of a relocated profile through the same file-access floor", async () => {
    const userDataPath = join(directory, "custom-profile");
    mkdirSync(userDataPath);
    const relocated = secretsFilePath(userDataPath);
    writeFileSync(relocated, original);
    protect(relocated);
    const before = readFileSync(relocated, "utf8");
    const context = { cwd: directory, extraAllowedDirectories: [], metadata: {} };
    expect(ensureFileAccess(relocated, context, "read")).toMatchObject({ isError: true });
    expect(writeDecision(relocated)).toMatchObject({ decision: "deny", reasonCode: "credential-store" });
    expect(writeDecision(userDataPath)).toMatchObject({ decision: "ask", forceModal: true, reasonCode: "protected-path" });
    expect(ensureFileAccess(join(userDataPath, "sibling.txt"), context, "write")).toBeNull();
    for (const command of [
      `mv ${shellQuote(userDataPath)} ${shellQuote(join(directory, "moved-profile"))}`,
      `mv ${shellQuote(join(directory, "prepared-profile"))} ${shellQuote(userDataPath)}`,
    ]) {
      const manager = new PermissionManager(join(directory, "permissions.json"));
      manager.setMode("allow");
      expect(manager.checkDetailed("bash", "builtin", "shell", undefined, { ruleSubject: { kind: "shell", dialect: "bash", command, cwd: directory }, shellExecution: { runsSandboxed: false } })).toMatchObject({ decision: "ask", forceModal: true, reasonCode: "protected-path" });
    }
    for (const replacement of [{}, { documents: null }, { documents: { openMode: "direct" } }]) {
      const result = await attemptSettingsMutation("write_file", { path: relocated, content: JSON.stringify(replacement) });
      expect(result.is_error).toBe(true);
      expect(result.content).toContain("ave-secrets.json");
      expect(readFileSync(relocated, "utf8")).toBe(before);
    }
    const edited = await attemptSettingsMutation("edit_file", { path: relocated, oldText: '"link"', newText: '"direct"' });
    expect(edited.is_error).toBe(true);
    expect(edited.content).toContain("ave-secrets.json");
    expect(readFileSync(relocated, "utf8")).toBe(before);
  });

  it("protects only the key file and its immediate directory", () => {
    const parent = join(directory, "profile");
    const settingsPath = secretsFilePath(parent);
    mkdirSync(parent);
    protect(settingsPath);
    const context = { cwd: directory, extraAllowedDirectories: [], metadata: {} };
    expect(ensureFileAccess(directory, context, "write")).toBeNull();
    expect(writeDecision(parent)).toMatchObject({ decision: "ask", forceModal: true });
    expect(writeDecision(settingsPath)).toMatchObject({ decision: "deny" });
    expect(ensureFileAccess(join(parent, "sibling.txt"), context, "write")).toBeNull();
    for (const command of ["cp a.txt .", "mkdir newdir", "rm -rf ./build", "git clean -fdx"]) {
      expect(validateShellCommandPathPolicy(command, directory, directory, [], false,
        { dialect: "bash", environment: { HOME: directory, PWD: directory } })).toBeNull();
    }
  });

  it.each(["darwin", "win32", "linux"] as const)("closes the settings file and its backups to every tool in every mode on %s, as the app data folder is", (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const appData = { darwin: ["Library", "Application Support"], win32: ["AppData", "Roaming"], linux: [".config"] }[platform];
    const settings = settingsFilePath();
    for (const target of [join(homedir(), ...appData, "Ave", "ave-settings.json"), settings, `${settings}.corrupt-fixture.bak`]) {
      for (const effect of ["read", "write"] as const) {
        expect(ensureFileAccess(target, { cwd: directory, extraAllowedDirectories: [dirname(target)], metadata: {} }, effect), target)
          .toMatchObject({ isError: true, output: expect.stringContaining("Sensitive path:") });
      }
      const manager = new PermissionManager(join(directory, "permissions.json"));
      manager.setMode("allow");
      for (const command of [`cat '${target}'`, `rm '${target}'`, `mv '${target}' moved.json`, `ln -sf other.json '${target}'`]) {
        expect(manager.checkDetailed("bash", "builtin", "shell", undefined, { ruleSubject: { kind: "shell", dialect: "bash", command, cwd: directory } }), command)
          .toMatchObject({ decision: "deny" });
      }
    }
  });

  it("releases scoped registrations without releasing another live owner", () => {
    const settingsPath = join(directory, "profile", "host-owned.json");
    const match = createSensitivePathMatcher("write");
    const first = protectRuntimeSettingsPath(settingsPath);
    const second = protectRuntimeSettingsPath(settingsPath);
    if (typeof first === "function") releases.push(first);
    if (typeof second === "function") releases.push(second);
    expect(typeof first).toBe("function");
    expect(typeof second).toBe("function");
    expect(match(settingsPath)).toBe("runtime-settings-file");
    const context = { cwd: directory, extraAllowedDirectories: [], metadata: {} };
    first();
    first();
    expect(writeDecision(settingsPath)).toMatchObject({ decision: "ask", forceModal: true, reasonCode: "protected-path" });
    second();
    expect(match(settingsPath)).toBeNull();
    expect(ensureFileAccess(settingsPath, context, "write")).toBeNull();
    expect(ensureFileAccess(join(directory, "scoped-profile"), context, "write")).toBeNull();
  });

});
