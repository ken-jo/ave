import { t } from "../i18n/runtime.js";
import { getHostShellExecutionPlan } from "../permissions/sandbox-capability.js";
import type { HostShellExecutionPlan } from "../permissions/host-shell-execution-plan.js";
import { isWindowsContainerShell } from "../shared/container-platform.js";

// A fact only the host can read. The contained prelude stays pinned, so a contained run would show a wrong value instead of failing.
interface HostRouteRequirement {
  readonly reason: string;
}

const PS_DRIVE = /^(?:microsoft\.powershell\.management\\)?(?:get-psdrive|gdr)$/iu;
const SAFE_PROPERTY = /^(?!free$|used$)[a-z_][a-z0-9_]*$/iu;

/**
 * Get-PSDrive reads FileSystem Free and Used through modules that load only on the host.
 * Every Get-PSDrive needs the host unless the command is proven not to show either value.
 */
function powerShellHostRouteRequirement(command: string): HostRouteRequirement | null {
  const occurrences = psDriveCommandCount(command);
  if (occurrences === 0) return null;
  if (occurrences === 1 && psDriveShowsNoSpace(command)) return null;
  return { reason: t("shellExecution.hostFactDriveSpace") };
}

/**
 * Counts the words in command position that name Get-PSDrive, skipping strings and comments.
 * A subexpression inside a double-quoted string is code again.
 */
function psDriveCommandCount(command: string): number {
  let count = 0;
  let commandPosition = true;
  // Each open `$(` inside a double-quoted string, as the paren depth that closes it.
  const quoted: number[] = [];
  let depth = 0;
  let index = 0;
  const inString = () => quoted.length > 0 && quoted.at(-1) === -1;
  while (index < command.length) {
    const char = command.charAt(index);
    if (inString()) {
      if (char === "`") index += 2;
      else if (char === "\"") { quoted.pop(); index += 1; commandPosition = false; }
      else if (char === "$" && command[index + 1] === "(") { depth += 1; quoted.push(depth); index += 2; commandPosition = true; }
      else index += 1;
      continue;
    }
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      index = end === -1 ? command.length : end + 1;
      while (command[index] === "'") { const next = command.indexOf("'", index + 1); index = next === -1 ? command.length : next + 1; }
      commandPosition = false;
    } else if (char === "\"") { quoted.push(-1); index += 1; }
    else if (char === "<" && command[index + 1] === "#") { const end = command.indexOf("#>", index + 2); index = end === -1 ? command.length : end + 2; }
    else if (char === "#") { const end = command.indexOf("\n", index); index = end === -1 ? command.length : end; }
    else if (char === "`") index += 2;
    else if ("\n;|&({=".includes(char)) {
      if (char === "(") depth += 1;
      index += 1; commandPosition = true;
    } else if (char === ")" || char === "}") {
      if (char === ")") { if (quoted.at(-1) === depth) quoted.pop(); depth -= 1; }
      index += 1; commandPosition = false;
    } else if (/\s/u.test(char)) index += 1;
    else {
      const word = /^[^\s;|&(){}'"`#]+/u.exec(command.slice(index))?.[0] ?? char;
      if (commandPosition && PS_DRIVE.test(word)) count += 1;
      index += word.length; commandPosition = false;
    }
  }
  return count;
}

function psDriveShowsNoSpace(command: string): boolean {
  const stages = command.trim().split("|").map((stage) => stage.trim());
  const head = /^(?:get-psdrive|gdr)((?:\s+[^\s;&|$(){}@`"]+)*)$/iu.exec(stages[0] ?? "");
  if (!head) return false;
  const provider = /\s-psp(?:rovider)?\s+'?([a-z]+)'?(?:\s|$)/iu.exec(`${head[1]} `)?.[1];
  if (stages.length === 1) return provider !== undefined && provider.toLowerCase() !== "filesystem";
  if (stages.length !== 2) return false;
  const names = /^(?:select-object|select)\s+(?:-property\s+)?([a-z_][\w]*(?:\s*,\s*[a-z_][\w]*)*)$/iu.exec(stages[1] ?? "")?.[1];
  return names?.split(",").every((name) => SAFE_PROPERTY.test(name.trim())) === true;
}

/** Before the plan is chosen, a contained PowerShell request for a host-only fact becomes a host request carrying the reason. */
export function withHostRouteRequirement(input: Record<string, unknown>, defaultPlan?: HostShellExecutionPlan): Record<string, unknown> {
  if (process.platform !== "win32" || typeof input.command !== "string" || input.executionMode === "host" || input.run_in_background === true) return input;
  const requirement = powerShellHostRouteRequirement(input.command);
  if (requirement === null || !isWindowsContainerShell(defaultPlan ?? getHostShellExecutionPlan("default"))) return input;
  const justification = typeof input.justification === "string" && input.justification.trim() !== "" ? input.justification : requirement.reason;
  return { ...input, executionMode: "host", justification };
}
