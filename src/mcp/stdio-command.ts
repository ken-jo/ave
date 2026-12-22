import { statSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { resolveHostProgram } from "../shared/host-program-path.js";
import { routeLocality } from "../shared/local-path-io.js";
import { resolveBundledUvBinaryPath, type BundledUvRuntimeOptions } from "../main/uv-runtime.js";

export interface StdioSpawnCommand {
  command: string;
  args: string[];
}

export function resolveStdioSpawnCommand(command: string, args: string[] = [], uvOptions: BundledUvRuntimeOptions = {}): StdioSpawnCommand {
  const uvxInlineArgs = parseUvxCommand(command);
  if (!uvxInlineArgs) {
    return { command, args };
  }
  return {
    command: resolveBundledUvBinaryPath(uvOptions),
    args: ["tool", "run", ...uvxInlineArgs, ...args],
  };
}

function parseUvxCommand(command: string): string[] | null {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const executable = parts[0];
  if (executable !== "uvx" && executable !== "uvx.exe") return null;
  return parts.slice(1);
}

export function resolveWindowsNpx(spawn: StdioSpawnCommand, env: NodeJS.ProcessEnv): StdioSpawnCommand & { script?: string } {
  const name = win32.basename(spawn.command).toLowerCase();
  if (spawn.command.toLowerCase() !== "npx" && name !== "npx.cmd") return spawn;
  const shim = resolveHostProgram(spawn.command.toLowerCase() === "npx" ? "npx.cmd" : spawn.command, env);
  const directory = dirname(shim);
  const command = join(directory, "node.exe");
  const script = join(directory, "node_modules", "npm", "bin", "npx-cli.js");
  if (![command, script].every(file => routeLocality(file) === "local" && statSync(file, { throwIfNoEntry: false })?.isFile())) {
    throw new Error("mcp-launcher-unavailable: The npx launcher needs an adjacent Node and npm installation");
  }
  return { command, args: [script, ...spawn.args], script };
}
