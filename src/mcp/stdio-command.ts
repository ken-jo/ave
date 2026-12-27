import { statSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { findHostProgram, findWindowsImage, HostProgramNotFoundError, isWindowsBatchFile, resolveHostProgram } from "../shared/host-program-path.js";
import { routeLocality } from "../shared/local-path-io.js";
import { MCP_COMMAND_BATCH_FILE } from "../shared/mcp-error-code.js";
import { assertPackagedManagedPythonEvidence, currentUvTarget, resolveBundledUvBinaryPath, type BundledUvRuntimeOptions } from "../main/uv-runtime.js";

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

// Only reviewed console entry points can opt into the event-backed loop. The version
// comes from the approved bare launcher, never a default or an unpinned lookup.
const eventLoopEntries = new Map([["mcp-server-git", "mcp_server_git:main"]]);

export async function resolveContainedUvx(spawn: StdioSpawnCommand): Promise<StdioSpawnCommand> {
  const [tool, run, requirement] = spawn.args;
  if (process.arch !== "x64" || spawn.args.length !== 3 || tool !== "tool" || run !== "run") return spawn;
  const match = /^([a-z0-9-]+)==(\d+\.\d+\.\d+)$/u.exec(requirement);
  const entry = match && eventLoopEntries.get(match[1]);
  if (!entry) return spawn;
  assertPackagedManagedPythonEvidence(currentUvTarget());
  const { MANAGED_PYTHON_VERSION, SELF_PIPE_SOURCE } = await import("../permissions/managed-python-worker.js");
  if (!MANAGED_PYTHON_VERSION) throw new Error("mcp-launcher-unavailable: Managed interpreter pin missing");
  // Install the host-owned loop before making any package code importable. Keep the
  // interpreter isolated from cwd, user site, .pth files and environment overrides.
  const bootstrap = [
    "import os, sys",
    `exec(${JSON.stringify(SELF_PIPE_SOURCE)})`,
    "from importlib.metadata import distribution",
    "name, version = sys.argv[1].split('==')",
    "packages = os.path.join(os.path.dirname(os.path.dirname(sys.executable)), 'Lib', 'site-packages')",
    "sys.path.append(packages)",
    "dist = distribution(name)",
    "entries = list(dist.entry_points.select(group='console_scripts', name=name))",
    "dist.version == version and len(entries) == 1 and entries[0].value == sys.argv[2] or sys.exit('MCP console entry point mismatch')",
    "sys.argv = [name]",
    // The stdio transport needs the Win32 extension and its private DLL directory.
    "sys.path.extend([os.path.join(packages, 'win32'), os.path.join(packages, 'win32', 'lib')])",
    "import pywin32_bootstrap",
    "sys.exit(entries[0].load()())",
  ].join("; ");
  return {
    command: spawn.command,
    args: [tool, run, "--managed-python", "--python", MANAGED_PYTHON_VERSION, "--from", requirement,
      "python", "-I", "-S", "-B", "-c", bootstrap, requirement, entry],
  };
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
