import { resolveTrustedPowerShellExecutable } from "./powershell-executable.js";
import type { HostShellExecutionPlan } from "../permissions/host-shell-execution-plan.js";
import { isCurrentIssuedHostShellExecutionPlan } from "../permissions/host-shell-execution-plan-issuance.js";

export const POWERSHELL_STARTUP_ARGS = Object.freeze(["-NoLogo", "-NoProfile", "-NonInteractive"]);
export const WIN32_POWERSHELL_STARTUP_ARGS = Object.freeze([...POWERSHELL_STARTUP_ARGS, "-ExecutionPolicy", "RemoteSigned"]);
// Windows PowerShell starts on the OEM code page; Ave reads its output, and native commands its pipes, as UTF-8.
// Only .NET members and an automatic variable, so it may run before the module prelude.
export const WIN32_POWERSHELL_UTF8_CONSOLE = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding;\n";

// The container route uses the fixed startup argv above, proven only by a
// plan the host provider issued under the live capability generation. Other Windows paths remain unproven; supported POSIX hosts also isolate configuration at startup.
export function isPowerShellStartupPinned(platform: NodeJS.Platform = process.platform, plan?: HostShellExecutionPlan): boolean {
  if (platform === "win32") return plan !== undefined && isCurrentIssuedHostShellExecutionPlan(plan) && plan.platform === "win32" && plan.requestedSandbox
    && plan.executionRequest === "default" && plan.mode === "os-sandbox" && plan.sandboxed && plan.substrate === "mxc";
  if (platform !== "darwin" && platform !== "linux") return false;
  const installation = resolveTrustedPowerShellExecutable(platform);
  return installation?.kind === "pwsh";
}

export const POWERSHELL_STARTUP_UNPROVEN_REASON = "PowerShell startup configuration is not pinned on this launch path";
