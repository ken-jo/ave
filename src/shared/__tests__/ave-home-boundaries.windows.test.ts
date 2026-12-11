import { configureHostResources } from "../../main/host-resources.js";
import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { execFileSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { useScratchLinks, useTempPaths } from "../../__tests__/test-helpers.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { repairWindowsItemAccess } from "../ave-home.js";
import { assertAveHomeAcceptsInstalls, createAveHomeIfAbsent, ensureAveHomePrivate, getAveHomePrivacyDiagnostic, getAveHomePrivacyFailure, readWindowsDirectoryDacls, win32SystemBinary, setAveHomePrivacyAtBoot, assertAveHomePrivacyForConfinement, _resetAveHomePrivacyForTest } from "../ave-home.js";
import { createBootHostFixture, createDesktopHostFixture } from "../../__tests__/support/host-runtime.js";
import { NotificationService } from "../../main/notification-service.js";
import { notifyHomeBoundaryRepairs } from "../../boot/steps/home-privacy-notice.js";
import { windowsPowerShellEnv } from "../windows-powershell-env.js";
import { migrateAveHomeConfiguration } from "../ave-home-configuration.js";
import { replaceOwnerConfigurationFileIf, withAveHomeConfigurationWrite } from "../ave-home-configuration-access.js";
import { permissionSettingsPath, readPermissionSettings } from "../../permissions/permission-settings-store.js";
import { loadPolicy, savePolicy, userPolicyPath } from "../../permissions/policy-store.js";
import * as adminPolicyFile from "../../lib/admin-policy-file.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { permissionsFilePath, updatePermissionsFile } from "../../permissions/permissions-store.js";
import { WINDOWS_HOME_BOUNDARY_SOURCE } from "../windows-home-boundary.js";
import { removeNoFollow } from "../ave-home-trust.js";

beforeAll(() => { configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }); });

describe.runIf(process.platform === "win32")("protected home boundaries", () => {
  afterEach(() => { _resetAveHomePrivacyForTest(); vi.unstubAllEnvs(); });
  const home = useTempPaths("ave-boundaries-", ".ave");
  const makeLink = useScratchLinks();
  const PRESERVED = "Legacy configuration preserved at ";
  /** The aside copy a commit made of root file `name`, from its diagnostic. */
  function asideOf(diagnostics: readonly string[], dir: string, name: string): string {
    const line = diagnostics.find((entry) => entry.startsWith(PRESERVED) && entry.slice(PRESERVED.length).startsWith(join(dir, `${name}.post-migration-`)));
    expect(line, `${name} moved aside: ${diagnostics.join(" | ")}`).toBeDefined();
    return line!.slice(PRESERVED.length);
  }
  const DEFAULT_POLICY = '{"version":1,"requireExplicitApproval":true,"managed":false}\n';
  const FRESH_MANIFEST = '{"version":1,"state":"bootstrapped:false","entries":{}}';
  it("preserves bytes in a new inherited file without the source explicit ACE", () => {
    const dir = fixture();
    migrateAveHomeConfiguration(dir);
    const source = join(dir, "settings.json");
    writeFileSync(source, "outside edit");
    const original = statSync(source, { bigint: true }).ino;
    const explicit = (path: string) => Number(command("@((Get-Acl -LiteralPath $env:AVE_TEST_TARGET).GetAccessRules($true,$false,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq 'S-1-1-0' }).Count", path));
    let preserved: string | undefined;
    grant(source, "R");
    try {
      expect(explicit(source)).toBe(1);
      const aside = asideOf(migrateAveHomeConfiguration(dir), dir, "settings.json");
      preserved = aside;
      expect(statSync(aside, { bigint: true }).ino).not.toBe(original);
      expect(readFileSync(aside, "utf8")).toBe("outside edit");
      expect(explicit(aside)).toBe(0);
      expect(command("[int](Get-Acl -LiteralPath $env:AVE_TEST_TARGET).AreAccessRulesProtected", aside)).toBe("0");
      expect(existsSync(source)).toBe(false);
    } finally {
      for (const path of [source, preserved]) {
        if (path !== undefined && existsSync(path)) execFileSync(win32SystemBinary("icacls"), [path, "/remove:g", "*S-1-1-0", "/q"], { windowsHide: true, stdio: "pipe" });
      }
    }
  });

  it("leaves a fresh copy and retries safely after interrupted source deletion", () => {
    const dir = fixture();
    migrateAveHomeConfiguration(dir);
    const source = join(dir, "settings.json");
    writeFileSync(source, "outside edit");
    const original = statSync(source, { bigint: true }).ino;
    const interrupted = WINDOWS_HOME_BOUNDARY_SOURCE.replace(
      'if (!Delete(source, user)) throw new InvalidOperationException("Legacy configuration source deletion failed");',
      'if (input.Length > 0) throw new InvalidOperationException("Interrupted source deletion");',
    );
    expect(interrupted).not.toBe(WINDOWS_HOME_BOUNDARY_SOURCE);
    expect(native("[HomeDirectoryDacl]::CleanupConfiguration($env:AVE_TEST_TARGET,'config',@('settings.json'),$u,$false)", dir, interrupted))
      .toContain("Interrupted source deletion");
    expect(existsSync(source)).toBe(true);
    const first = readdirSync(dir).find(name => name.startsWith("settings.json.post-migration-"));
    if (!first) throw new Error("Expected preserved copy");
    expect(statSync(join(dir, first), { bigint: true }).ino).not.toBe(original);
    expect(readFileSync(join(dir, first), "utf8")).toBe("outside edit");
    expect(native("[HomeDirectoryDacl]::CleanupConfiguration($env:AVE_TEST_TARGET,'config',@('settings.json'),$u,$false)", dir, interrupted))
      .toContain("Interrupted source deletion");
    expect(readdirSync(dir).filter(name => name.startsWith("settings.json.post-migration-"))).toEqual([first]);
    expect(migrateAveHomeConfiguration(dir).join("\n")).toContain("Legacy configuration preserved at");
    expect(existsSync(source)).toBe(false);
    expect(readdirSync(dir).filter(name => name.startsWith("settings.json.post-migration-"))).toHaveLength(1);
  });

  it("does not reuse an aside with different bytes", () => {
    const dir = fixture();
    migrateAveHomeConfiguration(dir);
    const source = join(dir, "settings.json");
    const previous = join(dir, "settings.json.post-migration-prior");
    writeFileSync(source, "outside edit");
    writeFileSync(previous, "different bytes");
    const aside = asideOf(migrateAveHomeConfiguration(dir), dir, "settings.json");
    expect(aside).not.toBe(previous);
    expect(readFileSync(aside, "utf8")).toBe("outside edit");
    expect(readFileSync(previous, "utf8")).toBe("different bytes");
    expect(existsSync(source)).toBe(false);
  });

  it.each(["source hardlink", "other hardlink", "reparse", "directory", "vanished", "explicit ACE", "proper"])("validates Windows preserved candidate: %s", kind => {
    const dir = fixture();
    migrateAveHomeConfiguration(dir);
    const source = join(dir, "settings.json");
    const previous = join(dir, "settings.json.post-migration-prior");
    const outside = join(dir, "retained");
    writeFileSync(source, "outside edit");
    const original = statSync(source, { bigint: true }).ino;
    if (kind === "source hardlink") linkSync(source, previous);
    else if (kind === "reparse") {
      mkdirSync(outside);
      symlinkSync(outside, previous, "junction");
    } else if (kind === "directory") mkdirSync(previous);
    else {
      writeFileSync(previous, "outside edit");
      setFixtureOwner(previous);
      if (kind === "other hardlink") linkSync(previous, outside);
      if (kind === "explicit ACE") grant(previous, "R");
    }
    let diagnostics: string[];
    if (kind === "vanished") {
      const interrupted = WINDOWS_HOME_BOUNDARY_SOURCE.replace(
        "using (var preserved = OpenRelative(home, candidate, user, 1, false, true, false, true, 1)) {",
        "System.IO.File.Delete(System.IO.Path.Combine(path, candidate)); using (var preserved = OpenRelative(home, candidate, user, 1, false, true, false, true, 1)) {",
      );
      expect(interrupted).not.toBe(WINDOWS_HOME_BOUNDARY_SOURCE);
      diagnostics = native("[HomeDirectoryDacl]::CleanupConfiguration($env:AVE_TEST_TARGET,'config',@('settings.json'),$u,$false)", dir, interrupted).split(/\r?\n/);
    } else diagnostics = migrateAveHomeConfiguration(dir);
    const aside = asideOf(diagnostics, dir, "settings.json");
    expect(aside === previous).toBe(kind === "proper");
    expect(statSync(aside, { bigint: true }).ino).not.toBe(original);
    expect(statSync(aside).nlink).toBe(1);
    expect(readFileSync(aside, "utf8")).toBe("outside edit");
    expect(command("$s=Get-Acl -LiteralPath $env:AVE_TEST_TARGET; $s.Owner -eq [System.Security.Principal.WindowsIdentity]::GetCurrent().Name; @($s.Access | Where-Object { -not $_.IsInherited }).Count", aside)).toBe("True\r\n0");
    expect(existsSync(source)).toBe(false);
    if (kind === "other hardlink") expect(readFileSync(outside, "utf8")).toBe("outside edit");
  });

  it("moves a large root source aside and commits the defaults", () => {
    const dir = fixture();
    const bytes = JSON.stringify({ padding: "x".repeat(1024 * 1024 + 1) });
    writeFileSync(join(dir, "settings.json"), bytes);
    const diagnostics = migrateAveHomeConfiguration(dir);
    expect(readFileSync(join(dir, "config", "settings.json"), "utf8")).toBe("{}\n");
    expect(existsSync(join(dir, "config", ".ave-config-migrated"))).toBe(true);
    expect(readFileSync(asideOf(diagnostics, dir, "settings.json"), "utf8")).toBe(bytes);
  });
  /**
   * Every home here sits in a parent whose whole DACL the test writes (protected: SYSTEM, Administrators and the user, each
   * object and container inherit), so no fixture depends on the host's test-folder ACL (CI run 41443259329, native run 4).
   */
  function explicitParent(parent: string): string {
    mkdirSync(parent, { recursive: true });
    setFixtureOwner(parent);
    native("$s=[System.Security.AccessControl.DirectorySecurity]::new(); $s.SetSecurityDescriptorSddlForm('D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;'+$u.Value+')', [System.Security.AccessControl.AccessControlSections]::Access); [System.IO.Directory]::SetAccessControl($env:AVE_TEST_TARGET, $s)", parent);
    const facts = readWindowsDirectoryDacls([parent])[0]!;
    expect(facts).toMatchObject({ protected: true });
    expect(new Set(facts.rules?.map((rule) => rule.sid))).toEqual(new Set(["S-1-5-18", "S-1-5-32-544", facts.currentUserSid]));
    return facts.currentUserSid!;
  }
  function fixture(): string {
    const dir = home();
    explicitParent(dirname(dir));
    const privacy = ensureAveHomePrivate(dir);
    expect(privacy, JSON.stringify(privacy)).toMatchObject({ enforcement: "win32-dacl" });
    return dir;
  }
  function command(script: string, path: string): string {
    return execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; ${script}`, "utf16le").toString("base64")],
      { encoding: "utf8", windowsHide: true, env: windowsPowerShellEnv({ ...process.env, AVE_TEST_TARGET: path }) }).trim();
  }
  function grant(path: string, rights: string): void {
    execFileSync(win32SystemBinary("icacls"), [path, "/grant", `*S-1-1-0:${rights}`, "/q"], { windowsHide: true, stdio: "pipe" });
  }
  function expectBoundary(path: string): void {
    const [entry] = readWindowsDirectoryDacls([path]);
    expect(entry).toMatchObject({ ownerSid: entry.currentUserSid, protected: true, rules: [entry.currentUserSid, "S-1-5-18"].map((sid) => ({
      sid, accessControlType: 0, fileSystemRights: 2032127, inheritanceFlags: 3, propagationFlags: 0, isInherited: false,
    })) });
    expect(entry.rules).toHaveLength(2);
  }
  const BOUNDARIES = ["secrets", "subscription-runtimes", "keys", "certs", "config", "runtime"];
  /** Rewrites `path` to the older private shape: protected, the user's FullControl alone. */
  function userOnly(path: string): void {
    native("$s=[System.Security.AccessControl.DirectorySecurity]::new(); $s.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;'+$u.Value+')', [System.Security.AccessControl.AccessControlSections]::Access); [System.IO.Directory]::SetAccessControl($env:AVE_TEST_TARGET, $s)", path);
  }
  it("boots a fresh home twice to the same user and SYSTEM descriptors", () => {
    const dir = fixture();
    const paths = [dir, ...BOUNDARIES.map((name) => join(dir, name))];
    const before = readWindowsDirectoryDacls(paths);
    expect(ensureAveHomePrivate(dir)).not.toHaveProperty("repairs");
    expect(readWindowsDirectoryDacls(paths)).toEqual(before);
  });
  it("upgrades a user-only home to user and SYSTEM once, keeping contents and presenting no repair", () => {
    const dir = fixture();
    const workspace = join(dir, "workspace");
    if (!existsSync(workspace)) { mkdirSync(workspace); setFixtureOwner(workspace); }
    writeFileSync(join(dir, "secrets", "kept.txt"), "kept");
    for (const path of [dir, ...BOUNDARIES.map((name) => join(dir, name))]) userOnly(path);
    const paths = [dir, workspace, ...BOUNDARIES.map((name) => join(dir, name))];
    for (const entry of readWindowsDirectoryDacls(paths)) expect(entry.rules?.some((rule) => rule.sid === "S-1-5-18"), JSON.stringify(entry)).toBe(false);
    const upgraded = ensureAveHomePrivate(dir);
    expect(upgraded, JSON.stringify(upgraded)).toMatchObject({ enforcement: "win32-dacl" });
    expect(upgraded).not.toHaveProperty("repairs");
    expect(upgraded).not.toHaveProperty("removedRootAces");
    expectBoundary(dir);
    for (const name of BOUNDARIES) expectBoundary(join(dir, name));
    const [inherited] = readWindowsDirectoryDacls([workspace]);
    expect(inherited?.rules?.map((rule) => `${rule.sid}:${rule.isInherited}`)).toEqual([`${inherited?.currentUserSid}:true`, "S-1-5-18:true"]);
    expect(readFileSync(join(dir, "secrets", "kept.txt"), "utf8")).toBe("kept");
    const after = readWindowsDirectoryDacls(paths);
    expect(ensureAveHomePrivate(dir)).not.toHaveProperty("repairs");
    expect(readWindowsDirectoryDacls(paths)).toEqual(after);
  });
  function damage(path: string): void { grant(path, "(OI)(CI)R"); }
  function addAmbiguousOwnerGrant(path: string): void {
    const [entry] = readWindowsDirectoryDacls([path]);
    if (!entry?.ownerSid) throw new Error("Fixture owner is unavailable");
    execFileSync(win32SystemBinary("icacls"), [path, "/grant", `*${entry.ownerSid}:R`, "/q"], { windowsHide: true, stdio: "pipe" });
  }
  it("repairs protected root grants and re-inherits the descendants from the repaired root", () => {
    const dir = fixture();
    native("$s=[System.Security.AccessControl.DirectorySecurity]::new(); $s.SetSecurityDescriptorSddlForm('D:P(D;OICI;0x40;;;BG)(A;OICI;FA;;;'+$u.Value+')(A;OICI;0x1200a9;;;WD)(A;;FR;;;AU)(A;OICI;FA;;;SY)(A;;FA;;;BA)', [System.Security.AccessControl.AccessControlSections]::Access); [System.IO.Directory]::SetAccessControl($env:AVE_TEST_TARGET, $s)", dir);
    const child = join(dir, "logs");
    mkdirSync(child);
    const [before, childBefore] = readWindowsDirectoryDacls([dir, child]);
    if (!before?.rules) throw new Error("Fixture root DACL is unavailable");
    const result = ensureAveHomePrivate(dir);
    expect(result, JSON.stringify(result)).toMatchObject({ enforcement: "win32-dacl", removedRootAces: 3, repairs: expect.arrayContaining([dir]) });
    const [after, childAfter] = readWindowsDirectoryDacls([dir, child]);
    expect(after).toMatchObject({ ownerSid: before.ownerSid, protected: true,
      rules: before.rules.filter(rule => rule.accessControlType === 1 || rule.sid === before.ownerSid || (rule.sid === "S-1-5-18" && rule.inheritanceFlags === 3)) });
    // The child keeps only what the repaired root passes down: the user's and SYSTEM's grants and the inherited deny.
    expect(childAfter?.rules?.filter((rule) => rule.accessControlType === 0).map((rule) => `${rule.sid}:${rule.isInherited}`)).toEqual(expect.arrayContaining([`${before.ownerSid}:true`, "S-1-5-18:true"]));
    expect(childAfter?.rules?.filter((rule) => rule.accessControlType === 1)).toEqual(childBefore?.rules?.filter((rule) => rule.accessControlType === 1));
    expect(result).toMatchObject({ diagnostics: expect.arrayContaining([expect.stringContaining("Ave folder entries re-inherited from the protected root: ")]) });
    expect(ensureAveHomePrivate(dir)).not.toHaveProperty("repairs");
    const noWrite = WINDOWS_HOME_BOUNDARY_SOURCE.replace('Check(NtSetSecurityObject(home, 4u, bytes), "Home root repair failed");', 'if (bytes.Length > 0) throw new InvalidOperationException("Unexpected root write");');
    expect(noWrite).not.toBe(WINDOWS_HOME_BOUNDARY_SOURCE);
    expect(native("$id=[System.Security.Principal.WindowsIdentity]::GetCurrent(); $removed=-1; [HomeDirectoryDacl]::OpenBootHome($env:AVE_TEST_TARGET,$id,[ref]$removed).Dispose(); $removed", dir, noWrite)).toBe("-2");
  });

  it("rejects a reparse ancestor and nonlocal root spellings before touching a fixture target", () => {
    const dir = fixture();
    grant(dir, "RX");
    const before = readWindowsDirectoryDacls([dir]);
    const alias = makeLink(dirname(dir), join(dirname(dirname(dir)), "boot-root-alias"));
    expect(ensureAveHomePrivate(join(alias, ".ave"))).toMatchObject({ enforcement: "none", category: "reparse-point" });
    expect(ensureAveHomePrivate(resolve(dir, "\\"))).toMatchObject({ enforcement: "none" });
    expect(ensureAveHomePrivate("\\\\invalid.example\\share\\home")).toMatchObject({ enforcement: "none" });
    const mapped = WINDOWS_HOME_BOUNDARY_SOURCE.replace("return new string(chars, 0, Array.IndexOf(chars, (char)0));", 'return new string((char)92, 1) + "??" + (char)92 + "X:" + (char)92 + "fixture";');
    expect(mapped).not.toBe(WINDOWS_HOME_BOUNDARY_SOURCE);
    expect(native("try { $id=[System.Security.Principal.WindowsIdentity]::GetCurrent(); $removed=-2; [HomeDirectoryDacl]::OpenBootHome($env:AVE_TEST_TARGET,$id,[ref]$removed).Dispose() } catch { $_.Exception.GetBaseException().Message }", dir, mapped)).toBe("Home volume mapping is unverified");
    expect(readWindowsDirectoryDacls([dir])).toEqual(before);
  });

  it("fails repair verification if the native write does not land", () => {
    const dir = fixture();
    grant(dir, "RX");
    const failed = WINDOWS_HOME_BOUNDARY_SOURCE.replace('Check(NtSetSecurityObject(home, 4u, bytes), "Home root repair failed");', '');
    expect(failed).not.toBe(WINDOWS_HOME_BOUNDARY_SOURCE);
    expect(native("try { $id=[System.Security.Principal.WindowsIdentity]::GetCurrent(); $removed=-2; [HomeDirectoryDacl]::OpenBootHome($env:AVE_TEST_TARGET,$id,[ref]$removed).Dispose() } catch { $_.Exception.GetBaseException().Message }", dir, failed)).toContain("Home root repair protection is unverified");
    expect(readWindowsDirectoryDacls([dir])[0]?.rules).toEqual(expect.arrayContaining([expect.objectContaining({ sid: "S-1-1-0" })]));
  });

  it("refuses protected descriptors owned by another principal", () => {
    const dir = fixture();
    const result = native(`
      $check = [HomeDirectoryDacl].GetMethod('ForeignAllows', [System.Reflection.BindingFlags]'Static, NonPublic');
      foreach ($owner in @('BA','SY')) {
        $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new('O:'+$owner+'D:P(A;OICI;FA;;;'+$u.Value+')(A;;FR;;;WD)');
        $null -eq $check.Invoke($null, @($descriptor, $u, $false))
      }
    `, dir);
    expect(result.split(/\r?\n/)).toEqual(["True", "True"]);
  });

  it("refuses trusted writes after a root-only grant appears on the boot object", async () => {
    const dir = fixture();
    vi.stubEnv("AVE_HOME", dir);
    setAveHomePrivacyAtBoot(ensureAveHomePrivate(dir));
    expect(() => assertAveHomeAcceptsInstalls()).not.toThrow();
    grant(dir, "RX");
    expect(() => assertAveHomeAcceptsInstalls()).toThrow(expect.objectContaining({ reason: "permissions" }));
    expect(getAveHomePrivacyDiagnostic()).toMatchObject({
      failedPath: dir, category: "extra-principals", extraPrincipals: [expect.objectContaining({ sid: "S-1-1-0", explicit: true })],
    });
    expect(getAveHomePrivacyFailure()).toBeUndefined();
    const project = join(dirname(dir), "project");
    mkdirSync(project);
    await expect(new PermissionManager().prunePathGrantsUnderRoot(project)).rejects.toMatchObject({ reason: "permissions" });
    expect(existsSync(join(dir, "permissions.json"))).toBe(false);
  });

  it("preserves policy when a root-only grant appears during the policy read", async () => {
    const dir = fixture();
    vi.stubEnv("AVE_HOME", dir);
    setAveHomePrivacyAtBoot(ensureAveHomePrivate(dir));
    migrateAveHomeConfiguration(dir);
    const policy = join(dir, "config", "policy.json");
    writeFileSync(policy, DEFAULT_POLICY);
    const before = readdirSync(dirname(policy));
    const adminPath = join(dirname(dir), "admin-policy.json");
    const readAdminPolicy = adminPolicyFile.readAdminPolicyFile;
    const readAdmin = vi.spyOn(adminPolicyFile, "readAdminPolicyFile").mockImplementationOnce(async (path) => {
      grant(dir, "RX");
      return readAdminPolicy(path);
    });
    try {
      await expect(savePolicy({ requireExplicitApproval: false }, policy, adminPath)).rejects.toMatchObject({ reason: "permissions" });
      expect(readFileSync(policy, "utf8")).toBe(DEFAULT_POLICY);
      expect(readdirSync(dirname(policy))).toEqual(before);
      expect(await loadPolicy(policy, adminPath)).toMatchObject({ source: "user", requireExplicitApproval: true });
    } finally {
      readAdmin.mockRestore();
    }
  });

  it("refuses before creating an absent policy file under a restamped root", async () => {
    const dir = fixture();
    vi.stubEnv("AVE_HOME", dir);
    setAveHomePrivacyAtBoot(ensureAveHomePrivate(dir));
    migrateAveHomeConfiguration(dir);
    const policy = userPolicyPath();
    unlinkSync(policy);
    const before = readdirSync(dirname(policy));
    grant(dir, "RX");

    await expect(savePolicy({ requireExplicitApproval: false }, policy, join(dirname(dir), "admin-policy.json")))
      .rejects.toMatchObject({ reason: "permissions" });
    expect(existsSync(policy)).toBe(false);
    expect(readdirSync(dirname(policy))).toEqual(before);
  });

  it("refuses a policy replacement if the root changes after staging", async () => {
    const dir = fixture();
    vi.stubEnv("AVE_HOME", dir);
    setAveHomePrivacyAtBoot(ensureAveHomePrivate(dir));
    migrateAveHomeConfiguration(dir);
    const policy = userPolicyPath();
    writeFileSync(policy, DEFAULT_POLICY);
    const before = readdirSync(dirname(policy));

    await expect(withAveHomeConfigurationWrite(policy, async (path) => replaceOwnerConfigurationFileIf(path, "candidate", () => {
      expect(readdirSync(dirname(path))).toHaveLength(before.length + 1);
      grant(dir, "RX");
      return true;
    }, 0o600))).rejects.toMatchObject({ reason: "permissions" });
    expect(readFileSync(policy, "utf8")).toBe(DEFAULT_POLICY);
    expect(readdirSync(dirname(policy))).toEqual(before);
  });

  it("does not create a permissions file while an ordinary rule update is still preparing", async () => {
    const dir = fixture();
    vi.stubEnv("AVE_HOME", dir);
    setAveHomePrivacyAtBoot(ensureAveHomePrivate(dir));
    const path = permissionsFilePath();
    let targetExisted = false;
    await expect(updatePermissionsFile(path, async () => {
      await Promise.resolve();
      grant(dir, "RX");
      targetExisted = existsSync(path);
    })).rejects.toMatchObject({ reason: "permissions" });
    expect(targetExisted).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it("refuses a permissions write after root drift during approval authority refresh", async () => {
    const dir = fixture();
    vi.stubEnv("AVE_HOME", dir);
    setAveHomePrivacyAtBoot(ensureAveHomePrivate(dir));
    const path = permissionsFilePath();
    await expect(updatePermissionsFile(path, () => undefined, {
      refresh: async () => {
        await Promise.resolve();
        grant(dir, "RX");
        return true;
      },
      isCurrent: () => true,
    })).rejects.toMatchObject({ reason: "permissions" });
    expect(existsSync(path)).toBe(false);
  });

  function native(script: string, path: string, source = WINDOWS_HOME_BOUNDARY_SOURCE): string {
    const input = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Add-Type -TypeDefinition @'\n${source}\n'@\n$u=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; ${script}`;
    return execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$s=[Console]::In.ReadToEnd(); & ([ScriptBlock]::Create($s))", "utf16le").toString("base64")],
      { input, encoding: "utf8", windowsHide: true, env: windowsPowerShellEnv({ ...process.env, AVE_TEST_TARGET: path }) }).trim();
  }

  it.for(["short", "short-root", "long-root"])("protects the same home through real short-name aliases: %s", (mode, { skip }) => {
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData) throw new Error("Local application data is required for a native alias fixture");
    vi.stubEnv("TEMP", join(localAppData, "Temp"));
    vi.stubEnv("TMP", join(localAppData, "Temp"));
    const dir = home();
    explicitParent(dirname(dir));
    expect(createAveHomeIfAbsent(dir)).toBe("created");
    const longPath = realpathSync.native(dir);
    const identity = statSync(longPath, { bigint: true });
    const shortPath = command(`Add-Type -TypeDefinition @'
using System; using System.Text; using System.ComponentModel; using System.Runtime.InteropServices;
public static class NativeShortPath {
  [DllImport("kernel32.dll", EntryPoint="GetShortPathNameW", ExactSpelling=true, CharSet=CharSet.Unicode, SetLastError=true)] static extern uint GetShortPathName(string path, StringBuilder result, uint length);
  public static string Read(string path) { var result=new StringBuilder(32768); uint size=GetShortPathName(path,result,(uint)result.Capacity); if(size==0 || size>=result.Capacity) throw new Win32Exception(Marshal.GetLastWin32Error()); return result.ToString(); }
}
'@
[NativeShortPath]::Read($env:AVE_TEST_TARGET)`, longPath);
    if (shortPath.toLowerCase() === longPath.toLowerCase()) {
      if (process.env.AVE_TEST_TMP_ROOT) skip("The configured fixture volume does not issue 8.3 aliases");
      throw new Error("The fixture volume returned no distinct 8.3 short name; the test root (AVE_TEST_TMP_ROOT / LOCALAPPDATA) must be on a volume with 8.3 names.");
    }
    const root = mode === "long-root" ? longPath : shortPath;
    const parent = mode === "short" ? shortPath : mode === "short-root" ? longPath : shortPath;
    const boundaries = ["secrets", "config"].map(leaf => join(parent, leaf));
    expect(boundaries.every(path => !existsSync(path))).toBe(true);
    const rows = readWindowsDirectoryDacls([root, ...boundaries], true);
    expect(rows.every(row => !("error" in row)), JSON.stringify(rows)).toBe(true);
    for (const path of [root, ...boundaries]) expectBoundary(path);
    expect(statSync(shortPath, { bigint: true })).toMatchObject({ dev: identity.dev, ino: identity.ino });
    expect(statSync(longPath, { bigint: true }).ino).toBe(identity.ino);
    expect(ensureAveHomePrivate(root)).toMatchObject({ enforcement: "win32-dacl" });
  });

  it.each(["sibling", "nested", "parent-junction", "child-junction"])("refuses a different or reparse parent before changing outside contents: %s", kind => {
    const dir = fixture();
    const outside = home();
    mkdirSync(outside, { recursive: true });
    const leaf = "boundary-probe";
    let target = join(outside, leaf);
    let observedParent = outside;
    if (kind === "nested") {
      const nested = join(dir, "nested");
      mkdirSync(nested);
      target = join(nested, leaf);
      observedParent = nested;
    } else if (kind === "parent-junction") {
      const alias = join(dirname(dir), "alias");
      makeLink(dir, alias);
      target = join(alias, leaf);
      observedParent = dir;
    } else if (kind === "child-junction") {
      target = join(dir, leaf);
      makeLink(outside, target);
    }
    const marker = join(observedParent, "retained.txt");
    writeFileSync(marker, "preserved");
    const acl = command("(Get-Acl -LiteralPath $env:AVE_TEST_TARGET).Sddl", observedParent);
    const rows = readWindowsDirectoryDacls([dir, target], true);
    expect(rows[0]).not.toHaveProperty("error");
    expect(rows[1]).toHaveProperty("error");
    expect(readFileSync(marker, "utf8")).toBe("preserved");
    expect(command("(Get-Acl -LiteralPath $env:AVE_TEST_TARGET).Sddl", observedParent)).toBe(acl);
    if (kind === "child-junction") expect(lstatSync(target).isSymbolicLink()).toBe(true);
    else expect(existsSync(target)).toBe(false);
    const allowed = join(dir, "allowed-probe");
    expect(readWindowsDirectoryDacls([dir, allowed], true).every(row => !("error" in row))).toBe(true);
    expectBoundary(allowed);
  });

  it("creates all six boundaries with the exact user and SYSTEM descriptor", () => {
    const dir = fixture();
    expectBoundary(dir);
    expectBoundary(join(dir, "secrets"));
    expectBoundary(join(dir, "subscription-runtimes"));
    expectBoundary(join(dir, "keys"));
    expectBoundary(join(dir, "certs"));
    expectBoundary(join(dir, "config"));
    expectBoundary(join(dir, "runtime"));
  });
  it("recreates a nonconforming runtime boundary empty and never copies its contents", () => {
    const dir = fixture();
    const boundary = join(dir, "runtime");
    // A venv whose site-packages another principal could change while the folder was open, its uv cache and a uv binary.
    const sitePackages = join(boundary, "python-envs", "env", "venv", "Lib", "site-packages");
    mkdirSync(sitePackages, { recursive: true });
    mkdirSync(join(boundary, "python-envs", "env", "uv-cache"), { recursive: true });
    mkdirSync(join(boundary, "uv"), { recursive: true });
    writeFileSync(join(sitePackages, "planted.py"), "import os");
    writeFileSync(join(boundary, "python-envs", "env", "uv-cache", "wheel"), "cached");
    writeFileSync(join(boundary, "uv", "uv.exe"), "binary");
    for (const path of [join(boundary, "python-envs"), join(boundary, "python-envs", "env"), join(boundary, "python-envs", "env", "venv"),
      join(boundary, "python-envs", "env", "venv", "Lib"), sitePackages, join(sitePackages, "planted.py"),
      join(boundary, "python-envs", "env", "uv-cache"), join(boundary, "python-envs", "env", "uv-cache", "wheel"),
      join(boundary, "uv"), join(boundary, "uv", "uv.exe")]) setFixtureOwner(path);
    damage(boundary);
    const result = ensureAveHomePrivate(dir);
    expect(result).toMatchObject({ enforcement: "win32-dacl", repairs: [boundary] });
    expectBoundary(boundary);
    // Only the repair markers remain; the notice marker clears when the user is told the runtime will be rebuilt.
    expect(readdirSync(boundary).filter((name) => !name.startsWith(".ave-"))).toEqual([]);
    expect(existsSync(`${boundary}.unprotected-recovery`)).toBe(false);
    expect(existsSync(`${boundary}.unprotected-complete`)).toBe(false);
    // Unchanged on the next boot: a conforming runtime boundary is neither repaired nor emptied again.
    mkdirSync(join(boundary, "uv"));
    writeFileSync(join(boundary, "uv", "uv.exe"), "rebuilt");
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl" });
    expect(readFileSync(join(boundary, "uv", "uv.exe"), "utf8")).toBe("rebuilt");
  });
  it("reads unverified root files as absent apart from their restricting fields during a refused boot without migrating", async () => {
    const dir = fixture();
    writeFileSync(join(dir, "policy.json"), JSON.stringify({ version: 1, managed: true, requireExplicitApproval: true }));
    writeFileSync(join(dir, "permissions.json"), JSON.stringify({ version: 1, mode: "allow", rules: [{ pattern: "web_fetch", action: "deny" }], updatedAt: new Date().toISOString() }));
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ permissions: { reviewer: { mode: "disabled" }, blockReadsOutsideWorkingDirectories: true } }));
    grant(dir, "W");
    addAmbiguousOwnerGrant(dir);
    const privacy = ensureAveHomePrivate(dir);
    expect(privacy.enforcement).toBe("none");
    vi.stubEnv("AVE_HOME", dir);
    setAveHomePrivacyAtBoot(privacy);
    expect(migrateAveHomeConfiguration(dir, privacy)).toEqual([]);
    expect(() => assertAveHomePrivacyForConfinement()).toThrow();
    expect(permissionSettingsPath()).toBe(join(dir, "settings.json"));
    expect(userPolicyPath()).toBe(join(dir, "policy.json"));
    // R2: the unverified root files read as absent; only the closed restriction overlay (managed, the read fence, deny rules) applies.
    expect(await loadPolicy(undefined, join(dirname(dir), "absent-admin.json"))).toMatchObject({ source: "defaults", managed: true, requireExplicitApproval: true });
    expect(readPermissionSettings().permissions).toMatchObject({ reviewer: { mode: "llm" }, blockReadsOutsideWorkingDirectories: true });
    const manager = new PermissionManager();
    await manager.loadRulesFromFile();
    expect(manager.checkDetailed("web_fetch", "builtin", "read")).toMatchObject({ decision: "deny" });
    expect(manager.getMode()).toBe("strict");
    expect(existsSync(join(dir, "config", "policy.json"))).toBe(false);
    expect(existsSync(join(dir, "config", ".ave-config-migrated"))).toBe(false);
    expect(existsSync(join(dir, "policy.json"))).toBe(true);
    writeFileSync(join(dir, "config", ".ave-config-migrated"), "ave-home-boundary-v1");
    expect(permissionSettingsPath()).toBe(join(dir, "settings.json"));
    expect(userPolicyPath()).toBe(join(dir, "policy.json"));
    expect(permissionSettingsPath(dir.toUpperCase())).toBe(join(dir.toUpperCase(), "settings.json"));
    expect(userPolicyPath(dir.toUpperCase())).toBe(join(dir.toUpperCase(), "policy.json"));
  });
  it("recovers an invalid marker only inside the protected configuration boundary", () => {
    const dir = fixture();
    writeFileSync(join(dir, "settings.json"), "{}");
    writeFileSync(join(dir, "config", ".ave-config-migrated"), "invalid");
    const diagnostics = migrateAveHomeConfiguration(dir);
    expect(diagnostics.every((line) => line.startsWith(PRESERVED))).toBe(true);
    expect(existsSync(join(dir, "settings.json"))).toBe(false);
    expect(readFileSync(join(dir, "config", ".ave-config-migrated"), "utf8")).toBe("ave-home-boundary-v1");
  });
  it("discards a migration marker copied from an unprotected configuration boundary", () => {
    const dir = fixture();
    const config = join(dir, "config");
    writeFileSync(join(config, ".ave-config-migrated"), "ave-home-boundary-v1");
    damage(config);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", repairs: [config] });
    expect(existsSync(join(config, ".ave-config-migrated"))).toBe(false);
    expect(permissionSettingsPath(dir)).toBe(join(dir, "settings.json"));
    expect(userPolicyPath(dir)).toBe(join(dir, "policy.json"));
  });
  it("keeps every root file until the migration marker commits the defaults", () => {
    const dir = fixture();
    writeFileSync(join(dir, "settings.json"), "{}");
    writeFileSync(join(dir, "policy.json"), '{"version":1}');
    const source = WINDOWS_HOME_BOUNDARY_SOURCE.replace("Rename(copy, destination, name, true);",
      'Rename(copy, destination, name, true); if (name == "policy.json") throw new InvalidOperationException("commit interrupted");');
    const contents = `@(("{}" + [char]10), ('{"version":1,"requireExplicitApproval":true,"managed":false}' + [char]10))`;
    expect(native(`try { [HomeDirectoryDacl]::CommitConfiguration($env:AVE_TEST_TARGET,'config',@('settings.json','policy.json'),$u,$false,${contents},'${FRESH_MANIFEST}') } catch { 'interrupted' }`, dir, source)).toBe("interrupted");
    expect(existsSync(join(dir, "config", ".ave-config-migrated"))).toBe(false);
    expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(dir, "policy.json"), "utf8")).toBe('{"version":1}');
    expect(permissionSettingsPath(dir)).toBe(join(dir, "settings.json"));
    expect(userPolicyPath(dir)).toBe(join(dir, "policy.json"));
    // The retry reuses the exact defaults the interrupted commit published, then moves the roots aside.
    const diagnostics = migrateAveHomeConfiguration(dir);
    expect(diagnostics.every((line) => line.startsWith(PRESERVED))).toBe(true);
    expect(permissionSettingsPath(dir)).toBe(join(dir, "config", "settings.json"));
    expect(userPolicyPath(dir)).toBe(join(dir, "config", "policy.json"));
    expect(readFileSync(join(dir, "config", "policy.json"), "utf8")).toBe(DEFAULT_POLICY);
    expect(readFileSync(join(dir, "config", ".ave-config-migrated"), "utf8")).toBe("ave-home-boundary-v1");
  });
  it("keeps the final marker absent when interrupted after flushing its stage", () => {
    const dir = fixture();
    writeFileSync(join(dir, "settings.json"), "{}");
    const source = WINDOWS_HOME_BOUNDARY_SOURCE.replace("Rename(marker, directory, name);",
      'if (name == ConfigurationMarker) throw new InvalidOperationException("marker interrupted"); Rename(marker, directory, name);');
    expect(native(`try { [HomeDirectoryDacl]::CommitConfiguration($env:AVE_TEST_TARGET,'config',@('settings.json'),$u,$false,@(("{}" + [char]10)),'${FRESH_MANIFEST}') } catch { 'interrupted' }`, dir, source)).toBe("interrupted");
    expect(existsSync(join(dir, "config", ".ave-config-migrated"))).toBe(false);
    expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe("{}");
    expect(readdirSync(join(dir, "config")).filter((name) => name.startsWith("..ave-config-migrated.migration-"))).toHaveLength(1);
    expect(permissionSettingsPath(dir)).toBe(join(dir, "settings.json"));
    expect(migrateAveHomeConfiguration(dir).every((line) => line.startsWith(PRESERVED))).toBe(true);
    expect(permissionSettingsPath(dir)).toBe(join(dir, "config", "settings.json"));
  });

  it("commits the defaults past an unreadable root source and leaves it in place", () => {
    const dir = fixture();
    const source = join(dir, "settings.json");
    writeFileSync(source, "{}");
    execFileSync(win32SystemBinary("icacls"), [source, "/deny", "*S-1-1-0:R", "/q"], { windowsHide: true, stdio: "pipe" });
    try {
      expect(migrateAveHomeConfiguration(dir).join("\n")).toContain(source);
      expect(readFileSync(join(dir, "config", ".ave-config-migrated"), "utf8")).toBe("ave-home-boundary-v1");
      expect(permissionSettingsPath(dir)).toBe(join(dir, "config", "settings.json"));
    } finally {
      execFileSync(win32SystemBinary("icacls"), [source, "/remove:d", "*S-1-1-0", "/q"], { windowsHide: true, stdio: "pipe" });
    }
    expect(readFileSync(source, "utf8")).toBe("{}");
  });
  it("requires recovery natively when config/ holds a document other than the default, and writes nothing", () => {
    const dir = fixture();
    const repaired = '{"permissions":{"blockReadsOutsideWorkingDirectories":false}}';
    writeFileSync(join(dir, "config", "settings.json"), repaired);
    writeFileSync(join(dir, "settings.json"), "{}");
    expect(migrateAveHomeConfiguration(dir).join("\n")).toContain("Configuration requires recovery");
    expect(existsSync(join(dir, "config", ".ave-config-migrated"))).toBe(false);
    expect(existsSync(join(dir, "config", ".ave-trust-manifest.json"))).toBe(false);
    expect(readFileSync(join(dir, "config", "settings.json"), "utf8")).toBe(repaired);
    expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe("{}");
  });
  it("commits fresh defaults without the root source's foreign read grants and moves the source aside", () => {
    const dir = fixture();
    // Root-only: an inheritable foreign root grant now refuses the home (lead decision 2026-11-02), and the source file's own
    // explicit grant below is what this checks the committed file does not carry.
    grant(dir, "RX");
    const source = join(dir, "settings.json");
    writeFileSync(source, '{"private":true}');
    grant(source, "R");
    const before = command("(Get-Acl -LiteralPath $env:AVE_TEST_TARGET).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }", source);
    expect(before).toContain("S-1-1-0");
    const diagnostics = migrateAveHomeConfiguration(dir);
    const target = join(dir, "config", "settings.json");
    expect(readFileSync(target, "utf8")).toBe("{}\n");
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(asideOf(diagnostics, dir, "settings.json"), "utf8")).toBe('{"private":true}');
    const copy = JSON.parse(command("$a=Get-Acl -LiteralPath $env:AVE_TEST_TARGET; @($a.Access | ForEach-Object { @{ sid=$_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value; inherited=$_.IsInherited; rights=[int]$_.FileSystemRights } }) | ConvertTo-Json -Compress", target));
    expect(copy).toEqual([readWindowsDirectoryDacls([join(dir, "config")])[0].currentUserSid, "S-1-5-18"]
      .map((sid) => ({ sid, inherited: true, rights: 2032127 })));
  });
  it("verifies a conforming directory without rewriting its descriptor or inspecting its files", () => {
    const dir = fixture();
    const secrets = join(dir, "secrets");
    const file = join(secrets, "token");
    writeFileSync(file, "private"); setFixtureOwner(file);
    grant(file, "R");
    const before = readWindowsDirectoryDacls([secrets]);
    const identity = statSync(secrets).ino;
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl" });
    expect(readWindowsDirectoryDacls([secrets])).toEqual(before);
    expect(statSync(secrets).ino).toBe(identity);
    expect(readdirSync(dir).some((name) => name.includes(".unprotected-"))).toBe(false);
  });
  it("repairs the configuration boundary before legacy files are migrated", () => {
    const dir = fixture();
    const boundary = join(dir, "config");
    damage(boundary);
    writeFileSync(join(dir, "policy.json"), '{"version":1,"requireExplicitApproval":true}');
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", repairs: [boundary] });
    const diagnostics = migrateAveHomeConfiguration(dir);
    expectBoundary(boundary);
    expect(readFileSync(join(boundary, "policy.json"), "utf8")).toBe(DEFAULT_POLICY);
    expect(existsSync(join(dir, "policy.json"))).toBe(false);
    expect(readFileSync(asideOf(diagnostics, dir, "policy.json"), "utf8")).toBe('{"version":1,"requireExplicitApproval":true}');
  });
  it("repairs a foreign boundary ACE through replacement and preserves protected copies", () => {
    const dir = fixture();
    const boundary = join(dir, "subscription-runtimes");
    const nested = join(boundary, "runtime");
    mkdirSync(nested); setFixtureOwner(nested);
    const file = join(nested, "credentials");
    writeFileSync(file, "retained"); setFixtureOwner(file);
    const oldFile = statSync(file).ino;
    damage(boundary);
    const result = ensureAveHomePrivate(dir);
    expect(result).toMatchObject({ enforcement: "win32-dacl", repairs: [boundary] });
    expect(readFileSync(file, "utf8")).toBe("retained");
    expect(statSync(file).ino).not.toBe(oldFile);
    expectBoundary(boundary);
    const copy = command("(Get-Acl -LiteralPath $env:AVE_TEST_TARGET).Access | ConvertTo-Json -Compress", file);
    expect(JSON.parse(copy)).toEqual([expect.objectContaining({ IsInherited: true, FileSystemRights: 2032127 }), expect.objectContaining({ IsInherited: true, FileSystemRights: 2032127 })]);
    expect(existsSync(`${boundary}.unprotected-recovery`)).toBe(false);
    expect(existsSync(`${boundary}.unprotected-complete`)).toBe(false);
  });
  it("repairs an unprotected DACL while retaining its content", () => {
    const dir = fixture();
    const boundary = join(dir, "secrets");
    const file = join(boundary, "key");
    writeFileSync(file, "key-material"); setFixtureOwner(file);
    execFileSync(win32SystemBinary("icacls"), [boundary, "/inheritance:e", "/q"], { windowsHide: true, stdio: "pipe" });
    expect(readWindowsDirectoryDacls([boundary])[0].protected).toBe(false);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", repairs: [boundary] });
    expectBoundary(boundary);
    expect(readFileSync(file, "utf8")).toBe("key-material");
  });
  it("copies read-only files and removes the damaged boundary aside", () => {
    const dir = fixture();
    const boundary = join(dir, "subscription-runtimes");
    const nested = join(boundary, "runtime");
    mkdirSync(nested); setFixtureOwner(nested);
    const file = join(boundary, "bundle");
    const nestedFile = join(nested, "object");
    writeFileSync(file, "bundle-bytes"); setFixtureOwner(file);
    writeFileSync(nestedFile, "object-bytes"); setFixtureOwner(nestedFile);
    command("[System.IO.File]::SetAttributes($env:AVE_TEST_TARGET, [System.IO.FileAttributes]::ReadOnly)", file);
    command("[System.IO.File]::SetAttributes($env:AVE_TEST_TARGET, [System.IO.FileAttributes]::ReadOnly)", nestedFile);
    expect(command("[int][System.IO.File]::GetAttributes($env:AVE_TEST_TARGET) -band 1", file)).toBe("1");
    expect(command("[int][System.IO.File]::GetAttributes($env:AVE_TEST_TARGET) -band 1", nestedFile)).toBe("1");
    damage(boundary);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", repairs: [boundary] });
    expect(readFileSync(file, "utf8")).toBe("bundle-bytes");
    expect(readFileSync(nestedFile, "utf8")).toBe("object-bytes");
    expect(command("[int][System.IO.File]::GetAttributes($env:AVE_TEST_TARGET) -band 1", file)).toBe("0");
    expect(command("[int][System.IO.File]::GetAttributes($env:AVE_TEST_TARGET) -band 1", nestedFile)).toBe("0");
    expectBoundary(boundary);
    expect(existsSync(`${boundary}.unprotected-recovery`)).toBe(false);
    expect(existsSync(`${boundary}.unprotected-complete`)).toBe(false);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ repairs: [boundary] });
  });
  it("removes a home item through handles, deleting a junction inside it but never its target", () => {
    const dir = fixture();
    const target = join(dirname(dir), "removal-target");
    mkdirSync(target); setFixtureOwner(target);
    const targetFile = join(target, "outside");
    writeFileSync(targetFile, "untouched"); setFixtureOwner(targetFile);
    const item = join(dir, "skills", "planted");
    mkdirSync(join(item, "nested"), { recursive: true });
    writeFileSync(join(item, "nested", "SKILL.md"), "planted");
    symlinkSync(target, join(item, "junction"), "junction");
    symlinkSync(target, join(dir, "skills", "linked"), "junction");
    removeNoFollow(item, dir);
    removeNoFollow(join(dir, "skills", "linked"), dir);
    expect(existsSync(item)).toBe(false);
    expect(existsSync(join(dir, "skills", "linked"))).toBe(false);
    expect(readFileSync(targetFile, "utf8")).toBe("untouched");
    // A missing item is not an error.
    removeNoFollow(item, dir);
  });

  it("skips a junction during copying and deletes only the junction during aside cleanup", () => {
    const dir = fixture();
    const target = join(dirname(dir), "target");
    mkdirSync(target); setFixtureOwner(target);
    const targetFile = join(target, "outside");
    writeFileSync(targetFile, "untouched"); setFixtureOwner(targetFile);
    const before = readWindowsDirectoryDacls([target]);
    const boundary = join(dir, "secrets");
    symlinkSync(target, join(boundary, "junction"), "junction");
    setFixtureOwner(join(boundary, "junction"));
    damage(boundary);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", repairs: [boundary],
      diagnostics: [expect.stringContaining("skipped 1 link")] });
    expect(existsSync(join(boundary, "junction"))).toBe(false);
    expect(existsSync(`${boundary}.unprotected-complete`)).toBe(false);
    expect(readFileSync(targetFile, "utf8")).toBe("untouched");
    expect(readWindowsDirectoryDacls([target])).toEqual(before);
  });
  it("recovers an aside without a live directory before repairing again", () => {
    const dir = fixture();
    const boundary = join(dir, "subscription-runtimes");
    const file = join(boundary, "bundle");
    writeFileSync(file, "certificate"); setFixtureOwner(file);
    damage(boundary);
    renameSync(boundary, `${boundary}.unprotected-recovery`);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", repairs: [boundary] });
    expectBoundary(boundary);
    expect(readFileSync(file, "utf8")).toBe("certificate");
    expect(existsSync(`${boundary}.unprotected-recovery`)).toBe(false);
  });
  it("resumes an interrupted copy instead of discarding the authoritative aside", () => {
    const dir = fixture();
    const boundary = join(dir, "secrets");
    const aside = `${boundary}.unprotected-recovery`;
    mkdirSync(aside); setFixtureOwner(aside);
    const source = join(aside, "key");
    writeFileSync(source, "complete"); setFixtureOwner(source);
    writeFileSync(join(boundary, "key"), "partial"); setFixtureOwner(join(boundary, "key"));
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", repairs: [boundary] });
    expect(readFileSync(join(boundary, "key"), "utf8")).toBe("complete");
    expect(existsSync(aside)).toBe(false);
  });
  it("never overwrites an outside hardlink in an unmarked interrupted copy", () => {
    const dir = fixture();
    const boundary = join(dir, "secrets");
    const aside = `${boundary}.unprotected-recovery`;
    mkdirSync(aside); setFixtureOwner(aside);
    writeFileSync(join(aside, "key"), "authoritative"); setFixtureOwner(join(aside, "key"));
    const outside = join(dirname(dir), "outside-key");
    writeFileSync(outside, "outside"); setFixtureOwner(outside);
    linkSync(outside, join(boundary, "key"));
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", repairs: [boundary] });
    expect(readFileSync(outside, "utf8")).toBe("outside");
    expect(readFileSync(join(boundary, "key"), "utf8")).toBe("authoritative");
    expect(statSync(join(boundary, "key")).ino).not.toBe(statSync(outside).ino);
    expect(readdirSync(dir).some((name) => name.startsWith("secrets.unprotected-abandoned-"))).toBe(true);
  });
  it("creates the repair marker before copying and restarts a marked partial copy exclusively", () => {
    const dir = fixture(); const boundary = join(dir, "secrets");
    writeFileSync(join(boundary, "key"), "authoritative"); setFixtureOwner(join(boundary, "key"));
    damage(boundary);
    const source = WINDOWS_HOME_BOUNDARY_SOURCE.replace("input.CopyTo(output);",
      'if (input.CanRead) throw new InvalidOperationException("copy interrupted"); input.CopyTo(output);');
    expect(native("$h=[HomeDirectoryDacl]::OpenHome($env:AVE_TEST_TARGET,$u,$false); try { try { [HomeDirectoryDacl]::Repair($h,'secrets',$u,$false) } catch { 'interrupted' } } finally { $h.Dispose() }", dir,
      source)).toContain("interrupted");
    expect(readFileSync(join(boundary, ".ave-repair-created"), "utf8")).toBe("ave-home-boundary-v1");
    const outside = join(dirname(dir), "marked-outside");
    writeFileSync(outside, "untouched"); setFixtureOwner(outside);
    linkSync(outside, join(boundary, "planted"));
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", repairs: [boundary] });
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(readFileSync(join(boundary, "key"), "utf8")).toBe("authoritative");
    expect(existsSync(join(boundary, "planted"))).toBe(false);
    expect(readdirSync(dir).some((name) => name.startsWith("secrets.unprotected-abandoned-"))).toBe(false);
  });
  it("preserves shared read-only attributes when extended deletion is unavailable", () => {
    const dir = fixture();
    const boundary = join(dir, "secrets");
    const outside = join(dirname(dir), "outside-readonly");
    writeFileSync(outside, "outside"); setFixtureOwner(outside);
    linkSync(outside, join(boundary, "key"));
    command("[System.IO.File]::SetAttributes($env:AVE_TEST_TARGET, [System.IO.FileAttributes]::ReadOnly)", outside);
    damage(boundary);
    const source = WINDOWS_HOME_BOUNDARY_SOURCE.replace("int status = NtSetInformationFile(handle, out io, memory, 4, 64);",
      "io = new IoStatus(); int status = unchecked((int)0xC0000003); GC.KeepAlive(io);");
    const result = native("$h=[HomeDirectoryDacl]::OpenHome($env:AVE_TEST_TARGET,$u,$false); try { [HomeDirectoryDacl]::Repair($h,'secrets',$u,$false) } finally { $h.Dispose() }", dir, source);
    expect(result).toBe("0");
    expect(command("[int][System.IO.File]::GetAttributes($env:AVE_TEST_TARGET) -band 1", outside)).toBe("1");
    expect(readFileSync(outside, "utf8")).toBe("outside");
    expect(readFileSync(join(boundary, "key"), "utf8")).toBe("outside");
    expect(existsSync(`${boundary}.unprotected-complete`)).toBe(true);
    const warning = native("$h=[HomeDirectoryDacl]::OpenHome($env:AVE_TEST_TARGET,$u,$false); try { [HomeDirectoryDacl]::Repair($h,'secrets',$u,$false,$env:AVE_TEST_TARGET) | Out-Null; [HomeDirectoryDacl]::CleanupWarnings.ToArray() } finally { $h.Dispose() }", dir, source);
    expect(warning).toContain(`${boundary}.unprotected-complete`);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl" });
  });
  it("refuses an existing copy destination without writing through its hardlink", () => {
    const dir = fixture();
    const outside = join(dirname(dir), "copy-collision");
    writeFileSync(outside, "untouched"); setFixtureOwner(outside);
    const source = join(dir, "keys"); const destination = join(dir, "certs");
    writeFileSync(join(source, "key"), "new"); setFixtureOwner(join(source, "key"));
    linkSync(outside, join(destination, "key"));
    const result = native("$h=[HomeDirectoryDacl]::OpenHome($env:AVE_TEST_TARGET,$u,$false); $s=[HomeDirectoryDacl]::OpenRelative($h,'keys',$u,1,$true,$true,$true); $d=[HomeDirectoryDacl]::OpenRelative($h,'certs',$u,1,$true,$true,$true); try { try { [HomeDirectoryDacl].GetMethod('Copy',[System.Reflection.BindingFlags]'NonPublic,Static').Invoke($null,@($s,$d,$u)) | Out-Null; 'copied' } catch { 'refused' } } finally { $d.Dispose(); $s.Dispose(); $h.Dispose() }", dir);
    expect(result).toBe("refused");
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });
  it("refuses a pre-existing staged migration hardlink without changing either source", () => {
    const dir = fixture();
    const outside = join(dirname(dir), "stage-collision");
    writeFileSync(outside, "untouched"); setFixtureOwner(outside);
    writeFileSync(join(dir, "settings.json"), "{}"); setFixtureOwner(join(dir, "settings.json"));
    const id = "11111111111111111111111111111111";
    linkSync(outside, join(dir, "config", `.settings.json.migration-${id}`));
    const source = WINDOWS_HOME_BOUNDARY_SOURCE.replaceAll('Guid.NewGuid().ToString("N")', `"${id}"`);
    expect(source).not.toBe(WINDOWS_HOME_BOUNDARY_SOURCE);
    expect(native(`try { [HomeDirectoryDacl]::CommitConfiguration($env:AVE_TEST_TARGET,'config',@('settings.json'),$u,$false,@(("{}" + [char]10)),'${FRESH_MANIFEST}'); 'committed' } catch { 'refused' }`, dir, source)).toBe("refused");
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe("{}");
    expect(existsSync(join(dir, "config", "settings.json"))).toBe(false);
  });
  it("keeps a notice pending when desktop delivery fails or is not ready", () => {
    const dir = fixture(); const boundary = join(dir, "secrets"); damage(boundary);
    const privacy = ensureAveHomePrivate(dir);
    const pending = join(boundary, ".ave-repair-notice-pending");
    const host = createBootHostFixture({ desktop: createDesktopHostFixture() });
    const unavailable = new NotificationService({ getMainWindow: () => null, isReady: () => false, isTestEnv: () => false });
    notifyHomeBoundaryRepairs(privacy, { host, notificationService: unavailable });
    expect(existsSync(pending)).toBe(true);
    const broken = new NotificationService({ getMainWindow: () => null, isReady: () => true, isTestEnv: () => false,
      notificationFactory: () => { throw new Error("delivery unavailable"); } });
    notifyHomeBoundaryRepairs(privacy, { host, notificationService: broken });
    expect(existsSync(pending)).toBe(true);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ repairs: [boundary] });
  });
  it("replays a notice after cleanup and clears it only after desktop acceptance", () => {
    const dir = fixture(); const boundary = join(dir, "secrets"); damage(boundary);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ repairs: [boundary] });
    expect(existsSync(`${boundary}.unprotected-complete`)).toBe(false);
    const pending = join(boundary, ".ave-repair-notice-pending");
    expect(existsSync(pending)).toBe(true);
    const show = vi.fn();
    const notificationService = new NotificationService({ getMainWindow: () => null, isReady: () => true,
      isTestEnv: () => false, notificationFactory: () => ({ show, on: vi.fn() }) });
    const next = ensureAveHomePrivate(dir);
    expect(next).toMatchObject({ repairs: [boundary] });
    notifyHomeBoundaryRepairs(next, { host: createBootHostFixture(), notificationService });
    expect(existsSync(pending)).toBe(true);
    expect(show).not.toHaveBeenCalled();
    notifyHomeBoundaryRepairs(ensureAveHomePrivate(dir), {
      host: createBootHostFixture({ desktop: createDesktopHostFixture() }), notificationService,
    });
    expect(show).toHaveBeenCalledOnce();
    expect(existsSync(pending)).toBe(false);
    expect(ensureAveHomePrivate(dir)).not.toHaveProperty("repairs");
  });
  it("maps a native generic read root grant before admitting migration", () => {
    const dir = fixture();
    const result = native("$s=[System.Security.AccessControl.DirectorySecurity]::new(); $s.SetSecurityDescriptorSddlForm('O:'+$u.Value+'D:P(A;OICI;FA;;;'+$u.Value+')(A;;GR;;;WD)'); [HomeDirectoryDacl]::RootSafe($s,$u,$false,0x1200a9)", dir);
    expect(result).toBe("True");
  });
  it("refuses a native generic write root grant", () => {
    const dir = fixture();
    expect(native("$s=[System.Security.AccessControl.DirectorySecurity]::new(); $s.SetSecurityDescriptorSddlForm('O:'+$u.Value+'D:P(A;OICI;FA;;;'+$u.Value+')(A;;GW;;;WD)'); [HomeDirectoryDacl]::RootSafe($s,$u,$false,0x1200a9)", dir)).toBe("False");
  });
  it("refuses a native generic all root grant", () => {
    const dir = fixture();
    expect(native("$s=[System.Security.AccessControl.DirectorySecurity]::new(); $s.SetSecurityDescriptorSddlForm('O:'+$u.Value+'D:P(A;OICI;FA;;;'+$u.Value+')(A;;GA;;;WD)'); [HomeDirectoryDacl]::RootSafe($s,$u,$false,0x1200a9)", dir)).toBe("False");
  });
  it("finishes a completed aside without overwriting the live content", () => {
    const dir = fixture();
    const boundary = join(dir, "secrets");
    const aside = `${boundary}.unprotected-complete`;
    mkdirSync(aside); setFixtureOwner(aside);
    writeFileSync(join(aside, "key"), "old"); setFixtureOwner(join(aside, "key"));
    writeFileSync(join(boundary, "key"), "current"); setFixtureOwner(join(boundary, "key"));
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl" });
    expect(readFileSync(join(boundary, "key"), "utf8")).toBe("current");
    expect(existsSync(aside)).toBe(false);
  });
  it("presents one repair notice and none on the next clean boot", () => {
    const dir = fixture();
    const boundary = join(dir, "secrets"); damage(boundary);
    const show = vi.fn();
    const ctx = {
      host: createBootHostFixture({ desktop: createDesktopHostFixture() }),
      notificationService: new NotificationService({
        getMainWindow: () => null, isReady: () => true, isTestEnv: () => false,
        notificationFactory: () => ({ show, on: vi.fn() }),
      }),
    };
    const repaired = ensureAveHomePrivate(dir);
    expect(repaired).toMatchObject({ repairs: [boundary] });
    notifyHomeBoundaryRepairs(repaired, ctx);
    expect(show).toHaveBeenCalledOnce();
    const clean = ensureAveHomePrivate(dir);
    expect(clean).not.toHaveProperty("repairs");
    notifyHomeBoundaryRepairs(clean, ctx);
    expect(show).toHaveBeenCalledOnce();
  });
  it("removes a root-only foreign read grant and keeps confinement enabled", () => {
    const dir = fixture(); grant(dir, "RX");
    const result = ensureAveHomePrivate(dir);
    expect(result).toMatchObject({ enforcement: "win32-dacl",
      removedRootAces: 1 });
    setAveHomePrivacyAtBoot(result);
    expect(() => assertAveHomePrivacyForConfinement()).not.toThrow();
    expectBoundary(join(dir, "secrets"));
  });
  it("keeps a home protected under a sandbox account's deny entries and never strips or names them", () => {
    // A sandbox's file deny stamp: (D;OICI;FILE_DELETE_CHILD) for its sandbox account on the parent of each denied path (the home
    // root) and (D;OICI;<write>) on the denied path (config/). Guests stands in for a confined principal.
    const dir = fixture();
    const workspace = join(dir, "workspace");
    if (!existsSync(workspace)) { mkdirSync(workspace); setFixtureOwner(workspace); }
    const sandbox = "S-1-5-32-546";
    execFileSync(win32SystemBinary("icacls"), [dir, "/deny", `*${sandbox}:(OI)(CI)(DC)`, "/q"], { windowsHide: true, stdio: "pipe" });
    execFileSync(win32SystemBinary("icacls"), [join(dir, "config"), "/deny", `*${sandbox}:(OI)(CI)(WD,AD,WEA,WA,DE,DC)`, "/q"], { windowsHide: true, stdio: "pipe" });
    const denies = (path: string) => readWindowsDirectoryDacls([path])[0]!.rules!
      .filter((rule) => rule.sid === sandbox && rule.accessControlType === 1).map((rule) => rule.isInherited);
    expect(denies(dir)).toEqual([false]);
    expect(denies(join(dir, "config"))).toEqual([false]);
    expect(denies(workspace)).toEqual([true]);
    const result = ensureAveHomePrivate(dir);
    expect(result, JSON.stringify(result)).toMatchObject({ enforcement: "win32-dacl" });
    expect(result).not.toHaveProperty("repairs");
    expect(JSON.stringify(result)).not.toContain(sandbox);
    expect(JSON.stringify(result)).not.toContain("re-inherited");
    // Nothing was rewritten: the root and config/ keep their stamps, the workspace keeps the deny it inherits from the root.
    expect(denies(dir)).toEqual([false]);
    expect(denies(join(dir, "config"))).toEqual([false]);
    expect(denies(workspace)).toEqual([true]);
    expect(existsSync(join(dir, "config.unprotected-recovery"))).toBe(false);
    setAveHomePrivacyAtBoot(result);
    expect(() => assertAveHomePrivacyForConfinement()).not.toThrow();
  });
  it("removes a foreign root write grant beside a confinement deny", () => {
    const dir = fixture();
    execFileSync(win32SystemBinary("icacls"), [dir, "/deny", "*S-1-5-32-546:(OI)(CI)(DC)", "/q"], { windowsHide: true, stdio: "pipe" });
    grant(dir, "W");
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", removedRootAces: 1 });
    expect(readWindowsDirectoryDacls([dir])[0]?.rules).toEqual(expect.arrayContaining([expect.objectContaining({ sid: "S-1-5-32-546", accessControlType: 1 })]));
  });
  it("repairs an inheritable foreign root read grant", () => {
    const dir = fixture(); grant(dir, "(OI)(CI)R");
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl", removedRootAces: 1 });
  });
  it("maps a native inheritable generic read root grant to a refusal", () => {
    const dir = fixture();
    expect(native("$s=[System.Security.AccessControl.DirectorySecurity]::new(); $s.SetSecurityDescriptorSddlForm('O:'+$u.Value+'D:P(A;OICI;FA;;;'+$u.Value+')(A;OICI;GR;;;WD)'); [HomeDirectoryDacl]::RootSafe($s,$u,$false,0x1200a9)", dir)).toBe("False");
  });
  it("refuses an ambiguous owner grant before touching a damaged boundary", () => {
    const dir = fixture(); const boundary = join(dir, "secrets"); damage(boundary);
    const before = readWindowsDirectoryDacls([boundary]); grant(dir, "W");
    addAmbiguousOwnerGrant(dir);
    const result = ensureAveHomePrivate(dir);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
    setAveHomePrivacyAtBoot(result);
    expect(() => assertAveHomePrivacyForConfinement()).toThrow(dir);
    expect(readWindowsDirectoryDacls([boundary])).toEqual(before);
    expect(existsSync(`${boundary}.unprotected-recovery`)).toBe(false);
  });
  it("copies hardlinked legacy content without changing the original object's permissions", () => {
    const dir = fixture(); const boundary = join(dir, "secrets");
    const original = join(dirname(dir), "legacy");
    writeFileSync(original, "legacy-value"); setFixtureOwner(original);
    linkSync(original, join(boundary, "adopted"));
    damage(boundary);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl" });
    expect(readFileSync(original, "utf8")).toBe("legacy-value");
    expect(statSync(join(boundary, "adopted")).ino).not.toBe(statSync(original).ino);
  });
  it("refuses a planted aside junction and names the boundary and failed step", () => {
    const dir = fixture(); const boundary = join(dir, "keys");
    const target = join(dirname(dir), "outside"); mkdirSync(target); setFixtureOwner(target);
    const aside = `${boundary}.unprotected-recovery`; symlinkSync(target, aside, "junction"); setFixtureOwner(aside);
    try {
      expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "none", failedPath: boundary,
        reason: expect.stringContaining("repair step open failed") });
      expect(existsSync(target)).toBe(true);
    } finally { rmdirSync(aside); }
  });
  describe("children re-inherit the repaired root's access", () => {
    // Guests (S-1-5-32-546) stands in for the foreign principal of the real home (a sandbox group with inherited read).
    const GUESTS = "S-1-5-32-546";
    const icacls = (path: string, ...args: string[]) => execFileSync(win32SystemBinary("icacls"), [path, ...args], { encoding: "utf8", windowsHide: true, stdio: "pipe" });
    const sidsOf = (path: string) => command("@((Get-Acl -LiteralPath $env:AVE_TEST_TARGET).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value + ':' + $_.IsInherited })", path).split(/\r?\n/).filter(Boolean);
    const guests = (path: string) => sidsOf(path).filter((entry) => entry.startsWith(`${GUESTS}:`));
    /** A protected home whose children inherited an object and container inheritable Guests read from the root. */
    function staleHome(): { dir: string; files: string[]; outside: string } {
      const dir = fixture();
      const files = [join(dir, "memories", "MEMORY.md"), join(dir, "plugins", "registry.json"), join(dir, "AGENTS.md")];
      for (const file of files) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "user data"); }
      // A link below the home is never followed: its target outside keeps its own entries.
      const outside = join(dirname(dir), "outside-target");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "keep.txt"), "keep");
      icacls(outside, "/grant", `*${GUESTS}:(OI)(CI)(RX)`, "/q");
      icacls(dir, "/grant", `*${GUESTS}:(OI)(CI)(RX)`, "/q");
      makeLink(outside, join(dir, "plugins", "linked"));
      for (const file of files) expect(guests(file)).toEqual([`${GUESTS}:True`]);
      return { dir, files, outside };
    }

    it("clears the inherited foreign entry from every child in the boot that repairs the root, never through a link", () => {
      const { dir, files, outside } = staleHome();
      const privacy = ensureAveHomePrivate(dir);
      expect(privacy, JSON.stringify(privacy)).toMatchObject({ enforcement: "win32-dacl", removedRootAces: 1 });
      expect(guests(dir)).toEqual([]);
      const [memory = "", registry = ""] = files;
      for (const path of [...files, dirname(memory), dirname(registry)]) expect(guests(path), path).toEqual([]);
      const user = readWindowsDirectoryDacls([dir])[0]?.currentUserSid ?? "";
      for (const file of files) expect(sidsOf(file)).toEqual([`${user}:True`, "S-1-5-18:True"]);
      expect(guests(outside)).toEqual([`${GUESTS}:False`]);
      expect(guests(join(outside, "keep.txt"))).toEqual([`${GUESTS}:True`]);
      const diagnostics = "diagnostics" in privacy ? privacy.diagnostics ?? [] : [];
      expect(diagnostics.filter((line) => line.includes("could not be re-inherited") || line.includes("time budget"))).toEqual([]);
    });

    it("repairs one reviewed item below an already clean root, explicit foreign entries included, and leaves the rest", () => {
      // The reported state: an earlier boot repaired the root alone, so the root is clean and the children are stale.
      const { dir, files } = staleHome();
      expect(native("$id=[System.Security.Principal.WindowsIdentity]::GetCurrent(); $removed=-2; [HomeDirectoryDacl]::OpenBootHome($env:AVE_TEST_TARGET,$id,[ref]$removed).Dispose(); $removed", dir)).toBe("1");
      const [memory, registry] = files as [string, string];
      expect(guests(memory)).toEqual([`${GUESTS}:True`]);
      icacls(memory, "/grant", `*${GUESTS}:(W)`, "/q");
      expect(guests(memory).sort()).toEqual([`${GUESTS}:False`, `${GUESTS}:True`]);
      expect(repairWindowsItemAccess(dir, ["memories", "MEMORY.md"])).toEqual({ rewritten: 2, left: 0, unfinished: false });
      expect(guests(memory)).toEqual([]);
      expect(guests(dirname(memory))).toEqual([]);
      expect(guests(registry)).toEqual([`${GUESTS}:True`]);
      expect(repairWindowsItemAccess(dir, ["memories", "MEMORY.md"])).toEqual({ rewritten: 0, left: 0, unfinished: false });
    });

    it("drops only the inherited allows the parent no longer passes down", () => {
      // Reinherited is pure over ACLs. A fixed user outside the machine domain keeps GetSddlForm from printing an alias for it
      // (the built-in Administrator, which a CI runner account can be, prints as LA).
      const decide = (child: string, parent: string, directory: boolean, strip = false) => native(
        `$u=[System.Security.Principal.SecurityIdentifier]::new('S-1-5-21-1-2-3-1001'); $c=[System.Security.AccessControl.RawSecurityDescriptor]::new('${child}'.Replace('USER',$u.Value)); $p=[System.Security.AccessControl.RawSecurityDescriptor]::new('${parent}'.Replace('USER',$u.Value)); $d=0;` +
        ` $acl=[HomeDirectoryDacl]::Reinherited($c.DiscretionaryAcl,$p.DiscretionaryAcl,$${directory},$c.Owner,$u,$${strip},[ref]$d);` +
        ` [System.Security.AccessControl.RawSecurityDescriptor]::new([System.Security.AccessControl.ControlFlags]::DiscretionaryAclPresent,$null,$null,$null,$acl).GetSddlForm([System.Security.AccessControl.AccessControlSections]::Access).Replace($u.Value,'USER') + ' ' + $d`, home());
      const OWNER_ONLY = "D:P(A;OICI;FA;;;USER)";
      expect(decide("O:USERD:AI(A;ID;FA;;;USER)(A;ID;0x1200a9;;;BG)", OWNER_ONLY, false)).toBe("D:(A;ID;FA;;;USER) 1");
      expect(decide("O:USERD:AI(A;OICIID;FA;;;USER)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)", OWNER_ONLY, true)).toBe("D:(A;OICIID;FA;;;USER) 2");
      // A tree moved in reached the user only through a group entry: the user's grant the parent passes down is inherited again.
      expect(decide("O:USERD:AI(A;OICIID;0x1301bf;;;AU)", OWNER_ONLY, true)).toBe("D:(A;OICIID;FA;;;USER) 1");
      expect(decide("O:USERD:AI(A;ID;0x1301bf;;;AU)", OWNER_ONLY, false)).toBe("D:(A;ID;FA;;;USER) 1");
      // The entry inherited again carries the parent's rights and propagation, not a fixed FullControl to every descendant.
      expect(decide("O:USERD:AI(A;OICIID;0x1301bf;;;AU)", "D:P(A;OICINP;0x1200a9;;;USER)", true)).toBe("D:(A;ID;0x1200a9;;;USER) 1");
      expect(decide("O:USERD:AI(A;OICIID;0x1301bf;;;AU)", "D:P(A;OI;FA;;;USER)", true)).toBe("D:(A;OIIOID;FA;;;USER) 1");
      expect(decide("O:USERD:AI(A;OICIID;0x1301bf;;;AU)", "D:P(A;OICIIO;FA;;;CO)", true)).toBe("D:(A;ID;FA;;;USER)(A;OICIIOID;FA;;;CO) 1");
      // An allow the user keeps that takes effect here with the parent's rights already reaches it: nothing is inherited again.
      expect(decide("O:USERD:AI(A;;FA;;;USER)(A;OICIID;0x1301bf;;;AU)", OWNER_ONLY, true)).toBe("D:(A;;FA;;;USER) 1");
      // A narrower allow, or an inherit-only one that grants nothing here, does not: the parent's grant is inherited again.
      expect(decide("O:USERD:AI(A;;FR;;;USER)(A;OICIID;0x1301bf;;;AU)", OWNER_ONLY, true)).toBe("D:(A;;FR;;;USER)(A;OICIID;FA;;;USER) 1");
      expect(decide("O:USERD:AI(A;OICIIO;FA;;;USER)(A;OICIID;0x1301bf;;;AU)", OWNER_ONLY, true)).toBe("D:(A;OICIIO;FA;;;USER)(A;OICIID;FA;;;USER) 1");
      // A deny is never stale, inherited or not.
      expect(decide("O:USERD:AI(D;ID;0x40;;;BG)(A;ID;FA;;;USER)", OWNER_ONLY, false)).toBe("D:(D;ID;DT;;;BG)(A;ID;FA;;;USER) 0");
      // Explicit entries stay unless the user asked to strip foreign ones; SYSTEM and Administrators are never foreign.
      expect(decide("O:USERD:AI(A;;FR;;;BG)(A;;FA;;;SY)(A;ID;FA;;;USER)", OWNER_ONLY, false)).toBe("D:(A;;FR;;;BG)(A;;FA;;;SY)(A;ID;FA;;;USER) 0");
      expect(decide("O:USERD:AI(A;;FR;;;BG)(A;;FA;;;SY)(A;ID;FA;;;USER)", OWNER_ONLY, false, true)).toBe("D:(A;;FA;;;SY)(A;ID;FA;;;USER) 1");
      // Still passed down: kept. Rights wider than the parent's inheritable grant: dropped. Generic rights compare mapped.
      expect(decide("O:USERD:AI(A;ID;0x1200a9;;;BG)", "D:P(A;OICI;0x1200a9;;;BG)", false)).toBe("D:(A;ID;0x1200a9;;;BG) 0");
      expect(decide("O:USERD:AI(A;ID;FA;;;BG)", "D:P(A;OICI;0x1200a9;;;BG)", false)).toBe("D: 1");
      expect(decide("O:USERD:AI(A;ID;FR;;;BG)", "D:P(A;OICI;GR;;;BG)", false)).toBe("D:(A;ID;FR;;;BG) 0");
      // A container-inherit-only grant reaches directories, not files.
      expect(decide("O:USERD:AI(A;ID;0x1200a9;;;BG)", "D:P(A;CI;0x1200a9;;;BG)", true)).toBe("D:(A;ID;0x1200a9;;;BG) 0");
      expect(decide("O:USERD:AI(A;ID;0x1200a9;;;BG)", "D:P(A;CI;0x1200a9;;;BG)", false)).toBe("D: 1");
      // CREATOR OWNER passes down as the owner, and as itself to a directory.
      expect(decide("O:USERD:AI(A;ID;FA;;;USER)(A;OICIIOID;FA;;;CO)", "D:P(A;OICIIO;FA;;;CO)", true)).toBe("D:(A;ID;FA;;;USER)(A;OICIIOID;FA;;;CO) 0");
    });

    it("files only an access-denied entry as one the repair may not change, and any other failure as failed", () => {
      // STATUS_ACCESS_DENIED, STATUS_SHARING_VIOLATION, and an error with no NT status.
      expect(native("$t=[HomeDirectoryDacl].GetNestedType('RepairLog',[System.Reflection.BindingFlags]::NonPublic); $l=[Activator]::CreateInstance($t,$true);" +
        " $left=$t.GetMethod('Left'); foreach ($s in @(@('denied',-1073741790),@('shared',-1073741757))) { [void]$left.Invoke($l,@($s[0],[HomeDirectoryDacl+NtStatusException]::new($s[1],'x'))) };" +
        " [void]$left.Invoke($l,@('io',[System.IO.IOException]::new('x')));" +
        " ($t.GetField('Denied').GetValue($l) -join ',') + '|' + ($t.GetField('Failed').GetValue($l) -join ',')", home())).toBe("denied|shared,io");
    });
  });

  describe("narrow root repair (owner decision 2026-11-02)", () => {
    // A home made by a plain mkdir under a user profile: owned by the user, unprotected, every entry inherited from the parent.
    // The parent is given its own protected DACL of exactly SYSTEM, Administrators and the user, so the home's inherited shape
    // never depends on the host's test folder (native run 3: the peer's carried an explicit sandbox-group entry).
    function inheritedHome(systemDeny = false): string {
      const dir = home();
      const parent = join(dirname(dir), "profile");
      // The whole DACL in one write (CI run 41443259329: `icacls /inheritance:r /grant:r` left the runner's inherited
      // Users and CREATOR OWNER entries on the parent).
      const user = explicitParent(parent);
      if (systemDeny) {
        native("$s=Get-Acl -LiteralPath $env:AVE_TEST_TARGET; $s.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new('S-1-5-18'), 'DeleteSubdirectoriesAndFiles', 'ContainerInherit,ObjectInherit', 'None', 'Deny')); [System.IO.Directory]::SetAccessControl($env:AVE_TEST_TARGET, $s)", parent);
      }
      const homeDir = join(parent, "home");
      mkdirSync(homeDir);
      setFixtureOwner(homeDir);
      const before = readWindowsDirectoryDacls([homeDir])[0]!;
      expect(before).toMatchObject({ protected: false });
      expect(before.rules?.every((rule) => rule.isInherited)).toBe(true);
      expect(new Set(before.rules?.map((rule) => rule.sid))).toEqual(new Set(["S-1-5-18", "S-1-5-32-544", user]));
      return homeDir;
    }
    const rootOf = (dir: string) => readWindowsDirectoryDacls([dir])[0]!;

    it("repairs an inherited-only root to the owner-only descriptor and records it", () => {
      const dir = inheritedHome();
      const privacy = ensureAveHomePrivate(dir);
      expect(privacy, JSON.stringify(privacy)).toMatchObject({ enforcement: "win32-dacl", repairs: expect.arrayContaining([dir]) });
      expectBoundary(dir);
    });
    it("repairs the legacy root with an inherited SYSTEM deny", () => {
      const dir = inheritedHome(true);
      expect(rootOf(dir).rules).toContainEqual(expect.objectContaining({
        sid: "S-1-5-18", accessControlType: 1, isInherited: true,
      }));
      expect(ensureAveHomePrivate(dir)).toMatchObject({
        enforcement: "win32-dacl", repairs: expect.arrayContaining([dir]),
      });
      expectBoundary(dir);
    });
    it("re-inherits the workspace and the other children from the repaired root, keeping their explicit entries", () => {
      // Native run 3: SetSecurityInfo on the pinned root did not reach existing children, and the workspace (created before the
      // lock under the old root) later showed explicit SYSTEM and Administrators entries. Only the workspace is rewritten.
      const dir = inheritedHome();
      const workspace = join(dir, "workspace");
      const logs = join(dir, "logs");
      mkdirSync(workspace); setFixtureOwner(workspace);
      mkdirSync(logs); setFixtureOwner(logs);
      execFileSync(win32SystemBinary("icacls"), [workspace, "/grant", "*S-1-5-32-546:(RX)", "/q"], { windowsHide: true, stdio: "pipe" });
      // As in the app: the process's cwd is the workspace while the repair runs (native run 4 saw explicit SYSTEM and
      // Administrators entries there right after the repair, from the old SetSecurityInfo root write's propagation).
      const previousCwd = process.cwd();
      process.chdir(workspace);
      let privacy: ReturnType<typeof ensureAveHomePrivate>;
      try { privacy = ensureAveHomePrivate(dir); } finally { process.chdir(previousCwd); }
      expect(privacy, JSON.stringify(privacy)).toMatchObject({ enforcement: "win32-dacl", repairs: expect.arrayContaining([dir]) });
      const user = rootOf(dir).currentUserSid;
      const after = rootOf(workspace);
      expect(after).toMatchObject({ protected: false });
      expect(after.rules?.filter((rule) => rule.isInherited).map((rule) => rule.sid)).toEqual([user, "S-1-5-18"]);
      expect(after.rules?.filter((rule) => !rule.isInherited).map((rule) => rule.sid)).toEqual(["S-1-5-32-546"]);
      // A relaunch leaves it exactly so: the explicit entries are only the user's own.
      ensureAveHomePrivate(dir);
      expect(rootOf(workspace).rules?.map((rule) => `${rule.sid}:${rule.isInherited}`).sort())
        .toEqual([`${user}:true`, "S-1-5-18:true", "S-1-5-32-546:false"].sort());
      // The other children keep only what the repaired root passes down.
      expect(rootOf(logs).rules?.filter((entry) => entry.isInherited).map((entry) => entry.sid).sort()).toEqual([user, "S-1-5-18"].sort());
    });
    it("treats an inherited deny on the workspace as passed down, not stale", () => {
      // A sandbox's (D;OICI;FILE_DELETE_CHILD) on a RootSafe root flows into the workspace; the rewrite keeps it and never runs for it.
      const stale = (sddl: string, system = false) => native(`$raw=[System.Security.AccessControl.RawSecurityDescriptor]::new('${sddl}'.Replace('USER',$u.Value)); [HomeDirectoryDacl]::StaleInheritance($raw.DiscretionaryAcl,$u,$${system})`, home());
      expect(stale("D:AI(D;OICIID;0x40;;;BG)(A;OICIID;FA;;;USER)")).toBe("False");
      expect(stale("D:AI(A;OICIID;FA;;;USER)")).toBe("False");
      expect(stale("D:AI(D;OICIID;0x40;;;BG)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;USER)")).toBe("True");
      expect(stale("D:AI(D;OICIID;0x40;;;BG)")).toBe("True");
      // Under a root that grants SYSTEM, its inherited entry is expected beside the user's, and its absence is stale.
      expect(stale("D:AI(D;OICIID;0x40;;;BG)(A;OICIID;FA;;;USER)(A;OICIID;FA;;;SY)", true)).toBe("False");
      expect(stale("D:AI(A;OICIID;FA;;;USER)", true)).toBe("True");
      expect(stale("D:AI(A;OICIID;FA;;;USER)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)", true)).toBe("True");
    });
    it("retries the workspace on a later boot whose root is already protected", () => {
      // A boot whose workspace rewrite failed after the root was written leaves a D:P root (not repairable again) and a stale
      // workspace. The workspace check runs on every boot whose root passes RootSafe, so the next boot completes it.
      const dir = inheritedHome();
      const workspace = join(dir, "workspace");
      mkdirSync(workspace); setFixtureOwner(workspace);
      expect(native("$id=[System.Security.Principal.WindowsIdentity]::GetCurrent(); $removed=-2; [HomeDirectoryDacl]::OpenBootHome($env:AVE_TEST_TARGET,$id,[ref]$removed).Dispose(); $removed", dir)).toBe("2");
      const user = rootOf(dir).currentUserSid;
      const stale = rootOf(workspace).rules?.some((rule) => rule.isInherited && rule.sid !== user) === true;
      const privacy = ensureAveHomePrivate(dir);
      expect(privacy, JSON.stringify(privacy)).toMatchObject({ enforcement: "win32-dacl" });
      expect("repairs" in privacy ? privacy.repairs ?? [] : []).not.toContain(dir);
      const diagnosticsOf = (result: ReturnType<typeof ensureAveHomePrivate>) => ("diagnostics" in result ? result.diagnostics ?? [] : []);
      if (stale) expect(diagnosticsOf(privacy)).toEqual(expect.arrayContaining([expect.stringContaining('"workspace" re-inherited')]));
      expect(diagnosticsOf(privacy)).not.toEqual(expect.arrayContaining([expect.stringContaining("could not be opened")]));
      expect(rootOf(workspace).rules?.filter((rule) => rule.isInherited).map((rule) => rule.sid)).toEqual([user, "S-1-5-18"]);
      // Clean now: the next boot does not rewrite it again.
      expect(diagnosticsOf(ensureAveHomePrivate(dir))).not.toEqual(expect.arrayContaining([expect.stringContaining("re-inherited")]));
    });
    it("refuses an explicit foreign write on the workspace and names it", () => {
      const dir = fixture();
      const workspace = join(dir, "workspace");
      mkdirSync(workspace); setFixtureOwner(workspace);
      execFileSync(win32SystemBinary("icacls"), [workspace, "/grant", "*S-1-5-32-546:(OI)(CI)M", "/q"], { windowsHide: true, stdio: "pipe" });
      expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "none", failedPath: workspace, category: "workspace-extra-principals",
        extraPrincipals: [expect.objectContaining({ sid: "S-1-5-32-546", explicit: true })] });
      execFileSync(win32SystemBinary("icacls"), [workspace, "/remove", "*S-1-5-32-546", "/q"], { windowsHide: true, stdio: "pipe" });
      expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl" });
    });
    it("reaches the refusal on a relaunch after a verified boot instead of failing the configuration read (native run 4)", async () => {
      const dir = fixture();
      vi.stubEnv("AVE_HOME", dir);
      expect(migrateAveHomeConfiguration(dir)).toEqual([]);
      expect(existsSync(join(dir, "config", ".ave-config-migrated"))).toBe(true);
      _resetAveHomePrivacyForTest();
      grant(dir, "(OI)(CI)R");
      addAmbiguousOwnerGrant(dir);
      const refused = ensureAveHomePrivate(dir);
      expect(refused).toMatchObject({ enforcement: "none", category: "extra-principals" });
      setAveHomePrivacyAtBoot(refused);
      expect(migrateAveHomeConfiguration(dir, refused)).toEqual([]);
      // bootstrap's approval gate: the committed policy is read from the still-protected config/, not from the root.
      expect(userPolicyPath()).toBe(join(dir, "config", "policy.json"));
      expect(await loadPolicy(undefined, join(dirname(dir), "absent-admin.json"))).toMatchObject({ source: "user", requireExplicitApproval: true });
      expect(() => readPermissionSettings()).not.toThrow();
    });
    it("refuses an explicit inheritable foreign allow, names it, and leaves the root as it was", () => {
      const dir = inheritedHome();
      grant(dir, "(OI)(CI)R");
      const privacy = ensureAveHomePrivate(dir);
      expect(privacy).toMatchObject({ enforcement: "none", category: "extra-principals",
        extraPrincipals: expect.arrayContaining([expect.objectContaining({ sid: "S-1-1-0", explicit: true })]) });
      expect(rootOf(dir)).toMatchObject({ protected: false });
    });
    it("does not repair over an explicit deny for Guests (S-1-5-32-546), leaves the root as it was and never names the deny", () => {
      const dir = inheritedHome();
      // Guests: a SID the test user is not a member of, so the deny never blocks the user's own read-back (native run 3: Users did).
      execFileSync(win32SystemBinary("icacls"), [dir, "/deny", "*S-1-5-32-546:(R)", "/q"], { windowsHide: true, stdio: "pipe" });
      // The inherited SYSTEM and Administrators entries still refuse the unprotected root; the deny grants nothing, so the
      // `/remove` guidance never targets it (a sandbox deny is one), and it survives the user's fix.
      const privacy = ensureAveHomePrivate(dir);
      expect(privacy).toMatchObject({ enforcement: "none", category: "extra-principals" });
      expect(JSON.stringify(privacy)).not.toContain("S-1-5-32-546");
      expect(rootOf(dir)).toMatchObject({ protected: false });
      expect(rootOf(dir).rules?.some((rule) => rule.sid === "S-1-5-32-546" && rule.accessControlType === 1 && !rule.isInherited)).toBe(true);
    });
    it("refuses a junction home without touching its target", () => {
      const target = inheritedHome();
      const link = `${target}-link`;
      symlinkSync(target, link, "junction");
      try {
        expect(ensureAveHomePrivate(link)).toMatchObject({ enforcement: "none", category: "reparse-point" });
        expect(rootOf(target)).toMatchObject({ protected: false });
      } finally { rmdirSync(link); }
    });
    it("leaves an already protected root untouched", () => {
      const dir = fixture();
      const privacy = ensureAveHomePrivate(dir);
      expect(privacy).toMatchObject({ enforcement: "win32-dacl" });
      expect("repairs" in privacy ? privacy.repairs ?? [] : []).not.toContain(dir);
    });
  });
});
