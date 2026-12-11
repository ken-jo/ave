import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { isWindowsHomeRootSafe, WINDOWS_HOME_BOUNDARY_SOURCE } from "../windows-home-boundary.js";
import { isOwnerOnlyDacl, windowsOwnerRules, type WindowsDaclFacts } from "../windows-path-facts.js";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";
import { win32SystemBinary } from "../windows-system-path.js";
import { windowsPowerShellEnv } from "../windows-powershell-env.js";

it.runIf(process.platform === "win32")("keeps transaction and native-fact ownership evaluations in agreement", () => {
  const sid = "S-1-5-21-1004336348-11-77-1417";
  const own = `(A;OICI;FA;;;${sid})`;
  const fixtures = [
    { name: "owner-only", sddl: `O:${sid}D:P${own}`, ownerOnly: true, rootSafe: true },
    // A foreign read-only root entry is accepted only when it applies to the root alone (lead decision 2026-11-02, native run 3).
    { name: "inherited Users read", sddl: `O:${sid}D:P${own}(A;OICIID;FR;;;BU)`, ownerOnly: false, rootSafe: false },
    { name: "root-only foreign read", sddl: `O:${sid}D:P${own}(A;;FR;;;WD)`, ownerOnly: false, rootSafe: true },
    { name: "inheritable foreign read", sddl: `O:${sid}D:P${own}(A;OICI;FR;;;WD)`, ownerOnly: false, rootSafe: false },
    { name: "container-inherit foreign traverse", sddl: `O:${sid}D:P${own}(A;CI;0x1200a9;;;WD)`, ownerOnly: false, rootSafe: false },
    { name: "object-inherit foreign traverse", sddl: `O:${sid}D:P${own}(A;OI;0x1200a9;;;WD)`, ownerOnly: false, rootSafe: false },
    { name: "foreign owner", sddl: `O:S-1-5-18D:P${own}`, ownerOnly: false, rootSafe: false },
    // A deny never grants access: a sandbox account's stamps (FILE_DELETE_CHILD on the root, a write deny on config/) leave the shape.
    { name: "deny ACE", sddl: `O:${sid}D:P(D;;FR;;;BU)${own}`, ownerOnly: true, rootSafe: true },
    { name: "sandbox parent deny", sddl: `O:${sid}D:P(D;OICI;0x40;;;S-1-5-21-1004336348-11-77-1005)${own}`, ownerOnly: true, rootSafe: true },
    { name: "sandbox write deny", sddl: `O:${sid}D:P(D;OICI;0x10156;;;S-1-5-21-1004336348-11-77-1005)${own}`, ownerOnly: true, rootSafe: true },
    { name: "deny beside a foreign write", sddl: `O:${sid}D:P(D;OICI;0x40;;;BU)${own}(A;;FW;;;BU)`, ownerOnly: false, rootSafe: false },
    { name: "deny beside an inheritable foreign read", sddl: `O:${sid}D:P(D;OICI;FW;;;WD)${own}(A;OICI;FR;;;WD)`, ownerOnly: false, rootSafe: false },
    { name: "deny of the user's own rights", sddl: `O:${sid}D:P(D;;FA;;;${sid})${own}`, ownerOnly: true, rootSafe: true },
    { name: "deny alone", sddl: `O:${sid}D:P(D;OICI;0x40;;;BU)`, ownerOnly: false, rootSafe: false },
    { name: "generic read", sddl: `O:${sid}D:P${own}(A;;GR;;;BU)`, ownerOnly: false, rootSafe: true },
    { name: "generic write", sddl: `O:${sid}D:P${own}(A;;GW;;;BU)`, ownerOnly: false, rootSafe: false },
    { name: "generic all", sddl: `O:${sid}D:P${own}(A;;GA;;;BU)`, ownerOnly: false, rootSafe: false },
    // The root shapes of the narrow repair (native run 2): only the inherited-only profile shape qualifies.
    { name: "inherited only", sddl: `O:${sid}D:(A;OICIID;FA;;;${sid})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)`, ownerOnly: false, rootSafe: false },
    { name: "explicit foreign allow", sddl: `O:${sid}D:(A;OICIID;FA;;;${sid})(A;;FR;;;S-1-1-0)`, ownerOnly: false, rootSafe: false },
    { name: "explicit deny", sddl: `O:${sid}D:(D;;FR;;;BU)(A;OICIID;FA;;;${sid})`, ownerOnly: false, rootSafe: false },
    { name: "inherited, other owner", sddl: `O:S-1-5-18D:(A;OICIID;FA;;;${sid})(A;OICIID;FA;;;SY)`, ownerOnly: false, rootSafe: false },
    { name: "inherited, no user entry", sddl: `O:${sid}D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)`, ownerOnly: false, rootSafe: false },
    { name: "inherited Users", sddl: `O:${sid}D:(A;OICIID;FA;;;${sid})(A;OICIID;FA;;;SY)(A;OICIID;0x1200a9;;;BU)`, ownerOnly: false, rootSafe: false },
    { name: "inherited Everyone", sddl: `O:${sid}D:(A;OICIID;FA;;;${sid})(A;OICIID;0x1200a9;;;WD)`, ownerOnly: false, rootSafe: false },
    { name: "inherited CREATOR OWNER", sddl: `O:${sid}D:(A;OICIID;FA;;;${sid})(A;OICIIOID;FA;;;CO)`, ownerOnly: false, rootSafe: false },
    { name: "private user and SYSTEM", sddl: `O:${sid}D:P${own}(A;OICI;FA;;;SY)`, ownerOnly: true, rootSafe: true },
    { name: "SYSTEM before the user", sddl: `O:${sid}D:P(A;OICI;FA;;;SY)${own}`, ownerOnly: true, rootSafe: true },
    { name: "SYSTEM inherit-only", sddl: `O:${sid}D:P${own}(A;OICIIO;FA;;;SY)`, ownerOnly: false, rootSafe: false },
    { name: "SYSTEM read only", sddl: `O:${sid}D:P${own}(A;OICI;FR;;;SY)`, ownerOnly: false, rootSafe: false },
    { name: "SYSTEM on the root only", sddl: `O:${sid}D:P${own}(A;;FA;;;SY)`, ownerOnly: false, rootSafe: false },
    { name: "SYSTEM and Administrators", sddl: `O:${sid}D:P${own}(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, ownerOnly: false, rootSafe: false },
    { name: "SYSTEM beside a root-only foreign read", sddl: `O:${sid}D:P${own}(A;OICI;FA;;;SY)(A;;FR;;;WD)`, ownerOnly: false, rootSafe: true },
    { name: "protected with a foreign entry", sddl: `O:${sid}D:P${own}(A;OICI;FA;;;BA)`, ownerOnly: false, rootSafe: false },
  ];
  const script = `$ErrorActionPreference='Stop';
    Add-Type -TypeDefinition @'
${WINDOWS_HOME_BOUNDARY_SOURCE}
'@;
    $user=[System.Security.Principal.SecurityIdentifier]::new('${sid}');
    $fixtures=ConvertFrom-Json @'
${JSON.stringify(fixtures)}
'@;
    $results=@(foreach ($fixture in $fixtures) {
      $security=[System.Security.AccessControl.DirectorySecurity]::new();
      $security.SetSecurityDescriptorSddlForm($fixture.sddl);
      $raw=[System.Security.AccessControl.RawSecurityDescriptor]::new($security.GetSecurityDescriptorBinaryForm(),0);
      $aces=@(foreach ($ace in $raw.DiscretionaryAcl) {
        @{ type=[int]$ace.AceType; flags=[int]$ace.AceFlags; mask=[uint32]([int64]$ace.AccessMask -band 0xffffffffL); sid=$ace.SecurityIdentifier.Value }
      });
      @{ owner=$raw.Owner.Value; protected=$security.AreAccessRulesProtected; aces=$aces;
        ownerOnly=[HomeDirectoryDacl]::OwnerOnly($security,$user,$false);
        rootSafe=[HomeDirectoryDacl]::RootSafe($security,$user,$false,${0x1200a9}) }
    });
    ConvertTo-Json -InputObject @($results) -Depth 6 -Compress`;
  const rows = JSON.parse(execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$s=[Console]::In.ReadToEnd(); & ([ScriptBlock]::Create($s))", "utf16le").toString("base64"),
  ], { input: script, encoding: "utf8", windowsHide: true, timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
    env: windowsPowerShellEnv(process.env) })) as Array<{
      owner: string; protected: boolean; aces: NonNullable<WindowsDaclFacts["dacl"]>["aces"];
      ownerOnly: boolean; rootSafe: boolean;
    }>;
  expect(rows).toHaveLength(fixtures.length);
  rows.forEach((row, index) => {
    const fixture = fixtures[index]!;
    const dacl = { identity: { volumeSerial: "0x0000000000000001", fileId: "0x00000000000000000000000000000001" },
      owner: row.owner, protected: row.protected, nullDacl: false, aces: row.aces };
    const ownerOnly = row.protected && isOwnerOnlyDacl({ ownerSid: row.owner, elevated: false, rules: windowsOwnerRules(dacl) }, sid);
    const rootSafe = isWindowsHomeRootSafe({ dacl, currentUserSid: sid, elevated: false } as WindowsDaclFacts);
    expect({ ownerOnly, rootSafe }, fixture.name).toEqual({ ownerOnly: row.ownerOnly, rootSafe: row.rootSafe });
    expect({ ownerOnly, rootSafe }, fixture.name).toEqual({ ownerOnly: fixture.ownerOnly, rootSafe: fixture.rootSafe });
  });
});
