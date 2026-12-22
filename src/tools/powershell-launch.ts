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

// The web cmdlets and HTTP clients use the system proxy by default. Route them to the invocation proxy when set.
// These clients omit proxy URL credentials and receive a 407 when authentication is required. They send loopback directly.
// A host shell keeps the user's proxy.
export const POWERSHELL_EGRESS_PROXY_PRELUDE =
  "& { $proxy = $env:HTTPS_PROXY; if (-not $proxy) { $proxy = $env:HTTP_PROXY }; if ($proxy) { [System.Net.WebRequest]::DefaultWebProxy = [System.Net.WebProxy]::new($proxy) } };\n";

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
