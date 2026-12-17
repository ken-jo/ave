import { afterEach, beforeEach, expect } from "vitest";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { windowsPowerShellEnv } from "../../shared/windows-powershell-env.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

/** Give a fresh fixture the token owner and DACL that boot creates for a new home. */
export function testRunHome(): string {
  const home = process.env.AVE_TEST_RUN_HOME;
  if (!home) throw new Error("AVE_TEST_RUN_HOME is not set");
  return home;
}

export function protectAveHomeFixture(home: string): void {
  if (process.platform !== "win32") return;
  // SetAccessControl follows reparse points, so the resolved target must stay inside the run home.
  const target = realpathSync(home);
  const within = relative(realpathSync(process.env.AVE_TEST_RUN_HOME!), target);
  if (!within || isAbsolute(within) || within === ".." || within.startsWith(`..${sep}`)) throw new Error("Expected an isolated per-file home");
  const script = "$ErrorActionPreference='Stop'; "
    + "$identity=[System.Security.Principal.WindowsIdentity]::GetCurrent(); $u=$identity.User; "
    + "$owner=[System.IO.Directory]::GetAccessControl($env:AVE_TEST_TARGET).GetOwner([System.Security.Principal.SecurityIdentifier]); "
    + "if ($owner.Value -ne $u.Value) { "
    + "$principal=[System.Security.Principal.WindowsPrincipal]::new($identity); "
    + "if ($owner.Value -ne 'S-1-5-32-544' -or !$principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Fixture home owner differs from the test account' }; "
    + "$ownership=[System.Security.AccessControl.DirectorySecurity]::new(); $ownership.SetOwner($u); "
    + "[System.IO.Directory]::SetAccessControl($env:AVE_TEST_TARGET,$ownership) }; "
    + "$s=[System.Security.AccessControl.DirectorySecurity]::new(); "
    + "$s.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;'+$u.Value+')',[System.Security.AccessControl.AccessControlSections]::Access); "
    + "[System.IO.Directory]::SetAccessControl($env:AVE_TEST_TARGET,$s); "
    + "$sealed=[System.IO.Directory]::GetAccessControl($env:AVE_TEST_TARGET); "
    + "$rules=$sealed.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]); "
    + "$inherit=[System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit; "
    + "if ($sealed.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $u.Value -or !$sealed.AreAccessRulesProtected "
    + "-or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $u.Value -or $rules[0].IsInherited "
    + "-or $rules[0].AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow "
    + "-or $rules[0].FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl "
    + "-or $rules[0].InheritanceFlags -ne $inherit -or $rules[0].PropagationFlags -ne [System.Security.AccessControl.PropagationFlags]::None) "
    + "{ throw 'Fixture home owner or DACL did not persist' }";
  execFileSync(resolve(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, stdio: "pipe", timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
      env: windowsPowerShellEnv({ ...process.env, AVE_TEST_TARGET: target }) });
}

export async function initializeAveHomeFixture(home: string): Promise<void> {
  const { configureHostResources } = await import("../../main/host-resources.js");
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const { ensureAveHomePrivate, requireAveHomeEffectSeal, setAveHomePrivacyAtBoot } = await import("../../shared/ave-home.js");
  const privacy = ensureAveHomePrivate(home);
  if (process.platform === "win32") {
    expect(privacy, JSON.stringify(privacy)).toMatchObject({ enforcement: "win32-dacl", rootIdentity: expect.any(String) });
    requireAveHomeEffectSeal();
    setAveHomePrivacyAtBoot(privacy);
  } else {
    expect(privacy, JSON.stringify(privacy)).toMatchObject({ enforcement: "posix-mode" });
  }
}

export function useVerifiedAveHomePrivacy(): void {
  beforeEach(async () => {
    const { configureHostResources } = await import("../../main/host-resources.js");
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const { aveHome, setAveHomePrivacyAtBoot } = await import("../../shared/ave-home.js");
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: aveHome(), sid: "S-1-5-21-100-200-300-1001" });
  });
  afterEach(async () => {
    const { _resetAveHomePrivacyForTest } = await import("../../shared/ave-home.js");
    _resetAveHomePrivacyForTest();
  });
}
