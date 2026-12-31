import { WIN32_POWERSHELL_STARTUP_ARGS, WIN32_POWERSHELL_UTF8_CONSOLE, POWERSHELL_STARTUP_ARGS } from "../shared/powershell-startup-policy.js";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";

import { createSandboxProcessHome, type SandboxProcessHome } from "../permissions/sandbox-process-home.js";

export interface PowerShellLaunch {
  readonly args: string[];
  readonly env: Record<string, string>;
  cleanup(): void;
}

export function retainPowerShellLaunchUntilExit(launch: PowerShellLaunch, child: ChildProcess): void {
  const handleError = (): void => {
    // A failed signal or IPC operation can emit an error while startup is live.
    // Keep its configuration until exit, not merely until an operation fails.
    if (child.pid === undefined || typeof child.exitCode === "number" || typeof child.signalCode === "string") launch.cleanup();
  };
  child.on("error", handleError);
  child.once("close", () => {
    child.off("error", handleError);
    launch.cleanup();
  });
}

// Import by absolute installation path before any caller command can run.
// Setting only the inherited module path does not control startup augmentation.
export const POWERSHELL_MODULE_PRELUDE = [
  "try {",
  "$PSModuleAutoLoadingPreference = 'None';",
  "$env:PSModulePath = [System.IO.Path]::Combine($PSHOME, 'Modules');",
  "Microsoft.PowerShell.Core\\Import-Module -Name ([System.IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1')) -Global -ErrorAction Stop;",
  "Microsoft.PowerShell.Core\\Import-Module -Name ([System.IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Management.psd1')) -Global -ErrorAction Stop;",
  "} catch { [System.Console]::Error.WriteLine('Shell module initialization failed'); exit 197 };\n",
].join(" ");

// The host route also loads CimCmdlets, whose Get-CimInstance the drive Free and Used properties call. The classifier admits
// only its local reads; the contained route never loads it.
export const POWERSHELL_HOST_MODULE_PRELUDE = POWERSHELL_MODULE_PRELUDE.replace("} catch {",
  "Microsoft.PowerShell.Core\\Import-Module -Name ([System.IO.Path]::Combine($PSHOME, 'Modules', 'CimCmdlets', 'CimCmdlets.psd1')) -Global -ErrorAction Stop; } catch {");

// .NET Framework never sends a request for a loopback address to a proxy, not even to one whose IsBypassed says false, and the container
// has no other way out. It goes by a mark on the address object, so requests to loopback are created here with that mark taken off,
// and the relay judges them like any other. The mark is set when IsLoopback is first read.
// It is a private field because .NET offers no public way: IsBypassed is not asked, and Uri has no setter. Without the field the loopback
// request fails, and without the class it goes direct and meets the closed network; neither passes the relay.
const POWERSHELL_LOOPBACK_REQUESTS = [
  "class AveLoopbackRequest : System.Net.IWebRequestCreate { [System.Net.WebRequest] Create([uri] $address) {",
  "if ($address.IsLoopback) { $field = [uri].GetField('m_Flags', 'NonPublic,Instance'); $type = $field.FieldType;",
  "$field.SetValue($address, [enum]::ToObject($type, [uint64]$field.GetValue($address) -band -bnot [uint64][enum]::Parse($type, 'LoopbackHost'))) };",
  "return ([System.Net.IWebRequestCreate][System.Activator]::CreateInstance([uri].Assembly.GetType('System.Net.HttpRequestCreator'), $true)).Create($address) } };",
  "foreach ($scheme in 'http', 'https') { foreach ($name in 'localhost', '127.', '[') { $null = [System.Net.WebRequest]::RegisterPrefix($scheme + '://' + $name, [AveLoopbackRequest]::new()) } }",
].join(" ");
// The code travels in the environment: on the command line it would take room from the command (contained-command-length.ts).
const POWERSHELL_LOOPBACK_REQUESTS_ENV = "AVE_POWERSHELL_LOOPBACK";

// The web cmdlets and HTTP clients use the system proxy by default. Route them to the invocation proxy when set.
// These clients omit proxy URL credentials and receive a 407 when authentication is required.
// The web cmdlets send loopback there too. Other .NET clients before the first web cmdlet, HttpClient always, a redirect to loopback,
// and an address with a login in it still try it directly and fail in the container.
// Building the class takes time, so the first web cmdlet does it: a default for `-Proxy` runs only when one starts, and an empty one leaves
// `-Proxy` unset. When the class cannot be built, the cmdlet still runs and reaches external addresses. A host shell keeps the user's proxy.
export const POWERSHELL_EGRESS_PROXY_PRELUDE =
  "& { $p = $env:HTTPS_PROXY; if (-not $p) { $p = $env:HTTP_PROXY }; if ($p) { [Net.WebRequest]::DefaultWebProxy = [Net.WebProxy]::new($p); "
  + `$global:PSDefaultParameterValues['Invoke-[WR]e*:Proxy'] = { $c = $env:${POWERSHELL_LOOPBACK_REQUESTS_ENV}; if ($c) { $env:${POWERSHELL_LOOPBACK_REQUESTS_ENV} = ''; try { $null = & ([scriptblock]::Create($c)) } catch {} } } } };\n`;

/** The script a Windows container runs for a command; the console prelude comes from its container command line. */
export function containedPowerShellScript(command: string): string {
  return POWERSHELL_MODULE_PRELUDE + POWERSHELL_EGRESS_PROXY_PRELUDE + command;
}

export function preparePowerShellLaunch(
  command: string,
  baseEnv: Readonly<Record<string, string>>,
  profile?: SandboxProcessHome,
  options: { hostShell?: boolean } = {},
): PowerShellLaunch {
  const env = Object.fromEntries(Object.entries(baseEnv).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
  const args = [...(process.platform === "win32" ? WIN32_POWERSHELL_STARTUP_ARGS : POWERSHELL_STARTUP_ARGS)];
  let ownedProfile: SandboxProcessHome | undefined;
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    ownedProfile?.cleanup();
  };
  try {
    if (process.platform === "win32") {
      // Owner decision (2026-11-06) accepts the legacy registry session-configuration
      // gap as equivalent to the reference no-profile launch; absence is not proven.
      // Windows host execution independently requires per-invocation consent;
      // installation admission still supplies image and module integrity.
      env.PSModulePath = "";
      if (options.hostShell !== true) env[POWERSHELL_LOOPBACK_REQUESTS_ENV] = POWERSHELL_LOOPBACK_REQUESTS;
    } else {
      const configurationProfile = profile ?? (ownedProfile = createSandboxProcessHome());
      const configurationRoot = mkdtempSync(join(configurationProfile.path, "powershell-config-"));
      const moduleSeed = join(configurationRoot, "modules");
      mkdirSync(moduleSeed, { mode: 0o700 });
      const settingsFile = join(configurationRoot, "settings.json");
      writeFileSync(settingsFile, "{}\n", { flag: "wx", mode: 0o600 });
      env.XDG_CONFIG_HOME = configurationRoot;
      env.PSModulePath = moduleSeed;
      args.push("-SettingsFile", settingsFile);
    }
    args.push("-Command", process.platform !== "win32" ? POWERSHELL_MODULE_PRELUDE + command
      : options.hostShell === true ? WIN32_POWERSHELL_UTF8_CONSOLE + POWERSHELL_HOST_MODULE_PRELUDE + command
        : containedPowerShellScript(command));
    return { args, env, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
