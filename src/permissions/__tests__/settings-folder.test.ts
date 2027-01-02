import "../../__tests__/support/trusted-powershell.js";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { PermissionManager } from "../permission-manager.js";
import { canonicalizePathForMatch } from "../sensitive-paths.js";

// The disk below is this computer's, so a Windows host keeps its own rules and a POSIX host plays both POSIX systems.
const HOST = process.platform;
const SYSTEMS = HOST === "win32" ? ["win32"] as const : ["darwin", "linux"] as const;
const MODES = ["strict", "auto", "allow"] as const;

describe.each(SYSTEMS)("operations on the settings folder get the answer of the settings file on %s", (system) => {
  let root: string;
  let cwd: string;
  let config: string;
  let manager: PermissionManager;
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "settings-folder-"))).replaceAll("\\", "/");
    cwd = `${root}/project`;
    config = `${root}/.ave/config`;
    mkdirSync(cwd);
    mkdirSync(config, { recursive: true });
    for (const file of ["ave-settings.json", ".ave-settings.json.12.ab.tmp", "settings.json", "policy.json"]) writeFileSync(`${config}/${file}`, "{}");
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, root);
    vi.stubEnv("AVE_HOME", join(root, ".ave"));
    setProcessPlatform(system);
    manager = new PermissionManager(join(root, "permissions.json"));
  });
  afterEach(async () => {
    setProcessPlatform(HOST);
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  });

  /** The answer in each mode, without a container. */
  const shell = (written: string, dialect: "bash" | "powershell") => MODES.map((mode) => {
    manager.setMode(mode);
    const { decision, reasonCode } = manager.checkDetailed(dialect, "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect, command: written.replaceAll("CONFIG", config).replaceAll("HOME", `${root}/.ave`), cwd },
      sessionId: "settings-folder", headless: false, shellExecution: { runsSandboxed: false, environmentSnapshot: { HOME: root, PWD: cwd } },
    });
    return `${decision} ${reasonCode}`;
  });
  const REFUSED = MODES.map(() => "deny credential-store");
  const READ = ["ask secret-read", "ask review-required", "allow allow-mode"];
  const CARD = MODES.map(() => "ask protected-path");

  it.runIf(system !== "win32").each([
    "cat CONFIG/ave-settings.json", "cat CONFIG/.ave-settings.json.12.ab.tmp", "cat CONFIG/*.json",
    "grep -r X CONFIG", "cd CONFIG && grep -r X .", "rg X CONFIG/", "grep -r X HOME/c*", "find CONFIG -type f", "ls CONFIG",
    "tar cf x.tar CONFIG", "cp -r CONFIG x", "rsync -a CONFIG x", "zip -r x.zip CONFIG",
    "mv CONFIG x", "rm -rf CONFIG", "rm -rf HOME/c*", "chmod -R 777 CONFIG", "ln -s CONFIG x", "rm -rf HOME", "mv HOME x",
  ])("bash: %s", (command) => { expect(shell(command, "bash")).toEqual(REFUSED); });

  it.each([
    "Get-Content CONFIG/ave-settings.json", "Get-Content CONFIG/.ave-settings.json.12.ab.tmp", "Get-ChildItem -Recurse CONFIG | Select-String X",
    "Copy-Item -Recurse CONFIG x", "Compress-Archive CONFIG x.zip", "Move-Item CONFIG x", "Remove-Item -Recurse CONFIG", "Remove-Item -Recurse HOME",
    "New-Item -ItemType SymbolicLink -Path x -Target CONFIG",
  ])("PowerShell: %s", (command) => { expect(shell(command, "powershell")).toEqual(REFUSED); });

  it("leaves the other files in the folder to their own answers", () => {
    if (system !== "win32") {
      for (const command of ["cat CONFIG/settings.json", "cat CONFIG/policy.json", "cp CONFIG/settings.json x", "cd CONFIG", "cd CONFIG && cat settings.json"]) {
        expect(shell(command, "bash"), command).toEqual(READ);
      }
      for (const command of ["rm CONFIG/settings.json", "mv CONFIG/policy.json x", "echo a > CONFIG/new.txt"]) expect(shell(command, "bash"), command).toEqual(CARD);
    }
    for (const command of ["Get-Content CONFIG/settings.json", "Set-Location CONFIG; Get-Content policy.json"]) expect(shell(command, "powershell"), command).toEqual(READ);
    expect(shell("Remove-Item CONFIG/settings.json", "powershell")).toEqual(CARD);
  });

  it("file tools: refuses the folder, its settings file and what an interrupted save leaves", () => {
    const answer = (path: string, effect: "read" | "write", canonical = canonicalizePathForMatch(path)) => MODES.map((mode) => {
      manager.setMode(mode);
      return manager.checkDetailed("file_tool", "builtin", effect, null, { paths: [{ lexical: path, canonical, effect }], sessionId: "settings-folder", headless: false }).reasonCode;
    });
    const closed = MODES.map(() => "credential-store");
    for (const path of [config, `${config}/ave-settings.json`, `${config}/.ave-settings.json.12.ab.tmp`]) {
      for (const effect of ["read", "write"] as const) expect(answer(path, effect), `${effect} ${path}`).toEqual(closed);
    }
    for (const file of ["settings.json", "policy.json"]) expect(answer(`${config}/${file}`, "write")).toEqual(MODES.map(() => "protected-path"));
    symlinkSync(config, join(root, "link"), "junction");
    expect(answer(`${root}/link`, "write")).toEqual(closed);
  });
});
