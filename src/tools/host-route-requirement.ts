import { t } from "../i18n/runtime.js";
import { getHostShellExecutionPlan } from "../permissions/sandbox-capability.js";
import { isWindowsContainerShell } from "../shared/container-platform.js";

// A fact only the host can read. The contained prelude stays pinned, so a contained run would show a wrong value instead of failing.
export interface HostRouteRequirement {
  readonly reason: string;
}

const PS_DRIVE = /(?<![\w-])(?:get-psdrive|gdr)(?![\w-])/giu;
const SAFE_PROPERTY = /^(?!free$|used$)[a-z_][a-z0-9_]*$/iu;

/**
 * Get-PSDrive reads FileSystem Free and Used through modules that load only on the host.
 * Every Get-PSDrive needs the host unless the command is proven not to show either value.
 */
export function powerShellHostRouteRequirement(command: string): HostRouteRequirement | null {
  const occurrences = [...command.matchAll(PS_DRIVE)];
  if (occurrences.length === 0) return null;
  if (occurrences.length === 1 && psDriveShowsNoSpace(command)) return null;
  return { reason: t("shellExecution.hostFactDriveSpace") };
}

function psDriveShowsNoSpace(command: string): boolean {
  const stages = command.trim().split("|").map((stage) => stage.trim());
  const head = /^(?:get-psdrive|gdr)((?:\s+[^\s;&|$(){}@`"]+)*)$/iu.exec(stages[0] ?? "");
  if (!head) return false;
  const provider = /\s-psp(?:rovider)?\s+'?([a-z]+)'?(?:\s|$)/iu.exec(`${head[1]} `)?.[1];
  if (stages.length === 1) return provider !== undefined && provider.toLowerCase() !== "filesystem";
  if (stages.length !== 2) return false;
  const projection = /^(?:select-object|select)\s+(?:-property\s+)?([a-z_][\w]*(?:\s*,\s*[a-z_][\w]*)*)$/iu.exec(stages[1]!);
  return projection !== null && projection[1]!.split(",").every((name) => SAFE_PROPERTY.test(name.trim()));
}

/** Before the plan is chosen, a contained PowerShell request for a host-only fact becomes a host request carrying the reason. */
export function withHostRouteRequirement(input: Record<string, unknown>): Record<string, unknown> {
  if (process.platform !== "win32" || typeof input.command !== "string" || input.executionMode === "host" || input.run_in_background === true) return input;
  const requirement = powerShellHostRouteRequirement(input.command);
  if (requirement === null || !isWindowsContainerShell(getHostShellExecutionPlan("default"))) return input;
  return { ...input, executionMode: "host", justification: requirement.reason };
}
