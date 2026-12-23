import { statSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { findHostProgram, findWindowsImage, HostProgramNotFoundError, isWindowsBatchFile, resolveHostProgram } from "../shared/host-program-path.js";
import { routeLocality } from "../shared/local-path-io.js";
import { MCP_COMMAND_BATCH_FILE } from "../shared/mcp-error-code.js";
import { resolveBundledUvBinaryPath, type BundledUvRuntimeOptions } from "../main/uv-runtime.js";

export interface StdioSpawnCommand {
  command: string;
  args: string[];
}

export interface StdioLaunch extends StdioSpawnCommand {
  /** The entry script Node runs for npx. */
  script?: string;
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

function windowsNpxShim(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (command.toLowerCase() === "npx") return resolveHostProgram("npx.cmd", env);
  const name = win32.basename(command).toLowerCase();
  if (name === "npx.cmd") return resolveHostProgram(command, env);
  // `where npx` lists npm's shell script first; Windows can run only the npx.cmd beside it.
  const beside = `${command}.cmd`;
  return name === "npx" && win32.isAbsolute(command) && routeLocality(command) === "local"
    && findWindowsImage(command) === undefined && statSync(beside, { throwIfNoEntry: false })?.isFile() ? beside : undefined;
}

export function resolveWindowsNpx(spawn: StdioSpawnCommand, env: NodeJS.ProcessEnv): StdioLaunch {
  const shim = windowsNpxShim(spawn.command, env);
  if (shim === undefined) return spawn;
  const directory = dirname(shim);
  const command = join(directory, "node.exe");
  const script = join(directory, "node_modules", "npm", "bin", "npx-cli.js");
  if (![command, script].every(file => routeLocality(file) === "local" && statSync(file, { throwIfNoEntry: false })?.isFile())) {
    throw new Error("mcp-launcher-unavailable: The npx launcher needs an adjacent Node and npm installation");
  }
  return { command, args: [script, ...spawn.args], script };
}

export function batchFileRefusal(command: string): Error {
  return new Error(`${MCP_COMMAND_BATCH_FILE}: '${command}' is a Windows batch file, which Ave cannot start. `
    + "Enter npx, or node with the full path of the tool's .js file as the first argument.");
}

/** The files an unconfined start runs. npx without its own .exe takes the same Node and script as a contained start. */
export function resolveHostLaunch(spawn: StdioSpawnCommand, env: NodeJS.ProcessEnv): StdioLaunch {
  let program: string | undefined;
  let missing: unknown;
  try {
    program = resolveHostProgram(spawn.command, env);
  } catch (error) {
    if (process.platform !== "win32" || !(error instanceof HostProgramNotFoundError)) throw error;
    missing = error;
  }
  if (process.platform === "win32" && (program === undefined || program === spawn.command || isWindowsBatchFile(program))) {
    const npx = resolveWindowsNpx(spawn, env);
    if (npx !== spawn) return npx;
  }
  if (program !== undefined) return { command: program, args: spawn.args };
  throw [".cmd", ".bat"].some(extension => findHostProgram(`${spawn.command}${extension}`, env) !== null)
    ? batchFileRefusal(spawn.command) : missing;
}
