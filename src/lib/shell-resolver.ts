import { hostExecutable } from "../main/host-resources.js";
import { statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, win32 } from "node:path";
import { buildSafeChildEnv } from "../tools/safe-env.js";
import { findHostProgram } from "../shared/host-program-path.js";
import { runBoundedProbe } from "./bounded-probe.js";
import { execProcessSync } from "../shared/sync-process.js";

export class ShellMismatchError extends Error {
  readonly code = "SHELL_MISMATCH" as const;

  constructor(message: string) {
    super(message);
    this.name = "ShellMismatchError";
  }
}

type WindowsShellFlavor = "msys" | "wsl" | "unknown";

export type ResolvedShellCommand = {
  cmd: string;
  shellArgs: (script: string) => string[];
  windowsFlavor?: WindowsShellFlavor;
  fileStamp?: string;
};

type ShellDialect = "posix" | "bash";

const cachedShells = new Map<ShellDialect, ResolvedShellCommand>();
const cachedErrors = new Map<ShellDialect, ShellMismatchError>();
const SHELL_PROBE_TIMEOUT_MS = 20_000;
export interface BashCapabilities {
  readonly unicodeEscapes: boolean;
  readonly prefixAssignmentRhs: "incoming" | "sequential";
}
const bashCapabilities = new WeakMap<ResolvedShellCommand, Map<string, Readonly<BashCapabilities>>>();
let bootBashCapabilities: { path: string; stamp: string; locale: string; facts: Readonly<BashCapabilities> } | undefined;
let bootBashInterpreter: Readonly<ResolvedShellCommand> | undefined;
// Set only by the boot check itself: an error from an ordinary lookup must not end it.
let bootBashRefused = false;

export function shellInterpreterStamp(path: string): string {
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error("The selected Bash interpreter is unavailable");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function shellLocale(environment: Readonly<Record<string, string>>): string {
  return JSON.stringify([environment.LC_ALL, environment.LC_CTYPE, environment.LANG]);
}

let resolverEpoch = 0;

// The installed Git locations have a known MSYS path mapping. PATH candidates still need discovery first.
const BASH_PROBE = 'test -n "$BASH_VERSION" && values=(__ave_shell_ok__) && read -r value <<< "${values[0]}" && printf "%s" "$value"';
const BASH_PROBE_PREFIX = "__ave_shell_ok__\0";

function capabilityEnvironment(shell: ResolvedShellCommand) {
  const environment = shellEnvForChild(shell, buildSafeChildEnv());
  delete environment.PWD;
  return environment;
}

/** Publish only after the same executable and sandbox route survive both asynchronous checks. */
export async function prepareWindowsBashAtBoot(signal?: AbortSignal, current = () => true): Promise<void> {
  if (bootBashInterpreter || bootBashRefused || signal?.aborted) return;
  const epoch = resolverEpoch;
  const valid = () => epoch === resolverEpoch && !signal?.aborted && current();
  const cwd = dirname(hostExecutable());
  try {
    let shell = cachedShells.get("bash");
    let selectedStamp: string | undefined;
    let combined: { output: string; locale: string } | undefined;
    if (!shell) {
      const search = discoverShell("bash");
      let step = search.next();
      while (!step.done) {
        const { cmd, args, gitBash } = step.value;
        let output: string;
        try {
          selectedStamp = shellInterpreterStamp(cmd);
          const env = gitBash ? capabilityEnvironment(gitBash) : buildSafeChildEnv();
          output = await runBoundedProbe(cmd, gitBash ? capabilityArgs(gitBash, true) : args, {
            cwd, env, timeout: SHELL_PROBE_TIMEOUT_MS, maxBytes: gitBash ? 4096 : 1024 * 1024, windowsHide: true, signal,
          });
          if (gitBash) {
            if (!output.startsWith(BASH_PROBE_PREFIX)) throw new ShellMismatchError("Bash qualification failed.");
            combined = { output: output.slice(BASH_PROBE_PREFIX.length), locale: shellLocale(env) };
            output = "__ave_shell_ok__";
          }
        } catch (error) {
          if (!valid()) return;
          step = search.throw(error);
          continue;
        }
        if (!valid()) return;
        if (shellInterpreterStamp(cmd) !== selectedStamp) throw new ShellMismatchError("Bash changed during verification.");
        step = search.next(output);
      }
      shell = step.value;
    }
    if (shell.windowsFlavor !== "msys") {
      if (valid() && !cachedShells.has("bash")) cachedShells.set("bash", shell);
      return;
    }
    const stamp = selectedStamp ?? shellInterpreterStamp(shell.cmd);
    let facts: BashCapabilities | undefined;
    let locale: string;
    if (combined) {
      locale = combined.locale;
      try { facts = parseCapabilities(combined.output); } catch { /* Not proven; do not cache facts. */ }
    } else {
      const env = capabilityEnvironment(shell);
      locale = shellLocale(env);
      facts = await runBoundedProbe(shell.cmd, capabilityArgs(shell), {
        cwd, env, timeout: SHELL_PROBE_TIMEOUT_MS, maxBytes: 4096, windowsHide: true, signal,
      }).then(parseCapabilities).catch(() => undefined);
    }
    if (!valid() || bootBashInterpreter || bootBashRefused) return;
    if (shellInterpreterStamp(shell.cmd) !== stamp) throw new ShellMismatchError("Bash changed during verification.");
    // A call that stopped waiting may have cached its own result meanwhile; the checked shell replaces it.
    cachedErrors.delete("bash");
    cachedShells.set("bash", shell);
    bootBashInterpreter = Object.freeze({ ...shell, fileStamp: stamp });
    bashCapabilities.delete(shell);
    if (facts) bootBashCapabilities = { path: shell.cmd, stamp, locale, facts };
  } catch (error) {
    if (!valid() || bootBashInterpreter) return;
    bootBashRefused = true;
    cachedShells.delete("bash");
    cachedErrors.set("bash", error instanceof ShellMismatchError ? error
      : new ShellMismatchError("The selected Bash executable could not be verified."));
  }
}

export function getCachedBashInterpreter(): Readonly<ResolvedShellCommand> | undefined {
  const cached = cachedShells.get("bash");
  return cached?.windowsFlavor === "msys" ? bootBashInterpreter : cached;
}

export function getBootBashCapabilities(path: string, stamp: string | undefined, environment: Readonly<Record<string, string>>): Readonly<BashCapabilities> | undefined {
  const observation = bootBashCapabilities;
  return observation?.path === path && observation.stamp === stamp && observation.locale === shellLocale(environment)
    ? observation.facts : undefined;
}

function capabilityArgs(shell: ResolvedShellCommand, qualify = false): string[] {
  const child = `${shellQuote(shellPathForHostPath(shell, shell.cmd))} -c ${shellQuote('printf "%s\\0" "$AVE_PROBE_RHS"')}`;
  const source = `AVE_PROBE_VALUE=parent; AVE_PROBE_VALUE=child AVE_PROBE_RHS=$AVE_PROBE_VALUE ${child}; printf '%s\\0' $'\\u0041\\U00000042\\uac00\\U0001f600'`;
  // Only fixed host controls run here. The nested invocation requires the original Bash checks to succeed.
  return shell.shellArgs(qualify ? `${BASH_PROBE} && printf '\\0' || exit 1; ${source}` : source);
}

function parseCapabilities(raw: string) {
  const output = raw.split("\0");
  if (output.length !== 3 || output[2] !== "" || !["parent", "child"].includes(output[0]!)) {
    throw new ShellMismatchError("The selected Bash did not satisfy the execution-state probe contract.");
  }
  return Object.freeze({
    unicodeEscapes: output[1] === "AB가😀",
    prefixAssignmentRhs: output[0] === "child" ? "sequential" as const : "incoming" as const,
  });
}

/** Probes run fixed native controls, never caller command text. */
export function getBashCapabilities(
  shell: ResolvedShellCommand,
  environment: Readonly<Record<string, string>>,
  cwd: string,
): Readonly<BashCapabilities> {
  const locale = shellLocale(environment);
  let entries = bashCapabilities.get(shell);
  const cached = entries?.get(locale);
  if (cached) return cached;
  const capabilities = parseCapabilities(execProcessSync(shell.cmd, capabilityArgs(shell), {
    cwd, env: { ...environment }, timeout: SHELL_PROBE_TIMEOUT_MS, maxBuffer: 4096,
  }).toString("utf8"));
  if (!entries) { entries = new Map(); bashCapabilities.set(shell, entries); }
  // Cache at most eight locale observations per resolved interpreter identity.
  if (entries.size >= 8) entries.delete(entries.keys().next().value!);
  entries.set(locale, capabilities);
  return capabilities;
}

export function resolveShell(dialect: ShellDialect = "posix"): ResolvedShellCommand {
  if (process.platform !== "win32" && dialect === "posix") {
    const sh = findHostProgram("sh");
    if (sh === null) throw new ShellMismatchError("This feature requires a POSIX shell (sh) on PATH.");
    return { cmd: sh, shellArgs: (script: string) => ["-c", script] };
  }

  const cachedShell = cachedShells.get(dialect);
  const cachedError = cachedErrors.get(dialect);
  if (cachedShell) return cachedShell;
  if (cachedError) throw cachedError;

  const search = discoverShell(dialect);
  try {
    let step = search.next();
    while (!step.done) {
      const { cmd, args } = step.value;
      let output: string;
      try {
        output = execProcessSync(cmd, args, {
          ...(process.platform === "win32" ? { cwd: dirname(hostExecutable()) } : {}),
          timeout: SHELL_PROBE_TIMEOUT_MS, env: buildSafeChildEnv(),
        }).toString("utf8");
      } catch (error) {
        step = search.throw(error);
        continue;
      }
      step = search.next(output);
    }
    cachedShells.set(dialect, step.value);
    return step.value;
  } catch (error) {
    if (error instanceof ShellMismatchError) cachedErrors.set(dialect, error);
    throw error;
  }
}

type ShellCheck = { cmd: string; args: string[]; gitBash?: ResolvedShellCommand };

// Keep candidate order, non-login arguments and PATH resolution identical for both callers.
function* discoverShell(dialect: ShellDialect): Generator<ShellCheck, ResolvedShellCommand, string> {
  const candidates: ResolvedShellCommand[] = process.platform === "win32"
    ? windowsShellCandidates().filter((candidate) => dialect !== "bash" || /(?:^|[\\/])bash(?:\.exe)?$/.test(candidate.cmd))
    : ["/bin/bash", "/usr/bin/bash"].map((cmd) => ({ cmd, shellArgs: (script: string) => ["-c", script] }));
  const probeCommand = dialect === "bash" ? BASH_PROBE : "printf __ave_shell_ok__";

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const fixedGitBash = process.platform === "win32" && dialect === "bash" && win32.isAbsolute(candidate.cmd);
      if (process.platform === "win32") candidate.cmd = resolveWindowsShellCandidate(candidate.cmd);
      // Non-interactive shell tools must not load login profiles.
      if (dialect === "bash") candidate.shellArgs = (script: string) => ["-c", script];
      const probe = yield {
        cmd: candidate.cmd, args: candidate.shellArgs(probeCommand),
        ...(fixedGitBash ? { gitBash: { ...candidate, windowsFlavor: "msys" as const } } : {}),
      };
      if (probe !== "__ave_shell_ok__") {
        throw new Error(`unexpected shell probe output: ${JSON.stringify(probe)}`);
      }
      if (process.platform === "win32") candidate.windowsFlavor = yield* detectWindowsShellFlavor(candidate);
      return Object.freeze({ ...candidate });
    } catch (err) {
      lastError = err;
    }
  }

  const error = new ShellMismatchError(
    dialect === "bash"
      ? `The bash tool requires Bash. Install Bash${process.platform === "win32" ? " (Git for Windows or WSL)" : " at /bin/bash or /usr/bin/bash"}.${lastError instanceof Error ? ` (${lastError.message})` : ""}`
      : `This feature requires a POSIX shell (sh or bash). On Windows, install Git for Windows or WSL to provide sh.exe or bash.exe in PATH.${lastError instanceof Error ? ` (${lastError.message})` : ""}`,
  );
  throw error;
}

function windowsShellCandidates(): ResolvedShellCommand[] {
  return [
    // Prefer the installed native shell; subsystem launchers use a different path dialect and may stall under concurrency.
    { cmd: "C:\\Program Files\\Git\\usr\\bin\\sh.exe", shellArgs: (script: string) => ["-c", script] },
    { cmd: "C:\\Program Files\\Git\\bin\\bash.exe", shellArgs: (script: string) => ["-lc", script] },
    { cmd: "C:\\Program Files (x86)\\Git\\usr\\bin\\sh.exe", shellArgs: (script: string) => ["-c", script] },
    { cmd: "C:\\Program Files (x86)\\Git\\bin\\bash.exe", shellArgs: (script: string) => ["-lc", script] },
    { cmd: "sh", shellArgs: (script: string) => ["-c", script] },
    { cmd: "bash", shellArgs: (script: string) => ["-lc", script] },
  ];
}

function resolveWindowsShellCandidate(cmd: string): string {
  if (/^[A-Za-z]:[\\/]/.test(cmd)) return cmd;
  // Pin the PATH result before probing so later execution cannot resolve another binary; the current directory is never searched.
  const executable = findHostProgram(cmd);
  if (executable === null) throw new Error(`${cmd} was not found on PATH`);
  return win32.normalize(executable);
}

function* detectWindowsShellFlavor(shell: ResolvedShellCommand): Generator<ShellCheck, WindowsShellFlavor, string> {
  if (/^[A-Za-z]:[\\/]/.test(shell.cmd) && /[\\/]Git[\\/]/i.test(shell.cmd)) {
    return "msys";
  }
  try {
    const output = (yield { cmd: shell.cmd, args: shell.shellArgs("uname -s") }).trim();
    if (/^(MINGW|MSYS|CYGWIN)/i.test(output)) return "msys";
    if (/linux/i.test(output)) return "wsl";
  } catch {
    // Probe failure must leave generic shell commands usable.
  }
  return "unknown";
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function shellPathForHostPath(shell: ResolvedShellCommand, hostPath: string): string {
  if (process.platform !== "win32") return hostPath;
  const normalized = hostPath.replace(/\\/g, "/");
  const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (!driveMatch) return normalized;
  const drive = driveMatch[1].toLowerCase();
  const rest = driveMatch[2];
  if (shell.windowsFlavor === "wsl") return `/mnt/${drive}/${rest}`;
  if (shell.windowsFlavor === "msys") return `/${drive}/${rest}`;
  return normalized;
}

/** Return undefined for unmapped Windows shell paths so callers retain the prior directory. */
export function hostPathForShellPath(shell: ResolvedShellCommand, shellPath: string): string | undefined {
  if (process.platform !== "win32") return shellPath;
  const pattern = shell.windowsFlavor === "wsl"
    ? /^\/mnt\/([A-Za-z])(?:\/(.*))?$/
    : shell.windowsFlavor === "msys"
      ? /^\/([A-Za-z])(?:\/(.*))?$/
      : undefined;
  if (pattern === undefined) return win32.isAbsolute(shellPath) ? win32.normalize(shellPath) : undefined;
  const match = pattern.exec(shellPath);
  if (!match) return undefined;
  return win32.normalize(`${match[1].toUpperCase()}:\\${match[2] ?? ""}`);
}

export function shellCommandForHookPath(shell: ResolvedShellCommand, hookPath: string): string {
  const shellPath = shellPathForHostPath(shell, hookPath);
  if (process.platform === "win32" && isAbsolute(hookPath)) {
    return `${shellInterpreterCommand(shell)} ${shellQuote(shellPath)}`;
  }
  return shellQuote(shellPath);
}

export function shellEnvForChild(shell: ResolvedShellCommand, env: Record<string, string>): Record<string, string> {
  if (process.platform !== "win32" || shell.windowsFlavor !== "msys") return env;
  const additions = msysPathEntriesForShell(shell);
  if (additions.length === 0) return env;

  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = env[pathKey];
  return {
    ...env,
    [pathKey]: [additions.join(delimiter), currentPath].filter(Boolean).join(delimiter),
  };
}

function shellInterpreterCommand(shell: ResolvedShellCommand): string {
  if (process.platform !== "win32") return "sh";
  if (shell.windowsFlavor === "msys") return "/usr/bin/sh";
  if (shell.windowsFlavor === "wsl") return "/bin/sh";
  return "sh";
}

function msysPathEntriesForShell(shell: ResolvedShellCommand): string[] {
  if (!/^[A-Za-z]:[\\/]/.test(shell.cmd)) return [];
  const shellDir = dirname(shell.cmd);
  const lowerShellDir = shellDir.toLowerCase();
  if (lowerShellDir.endsWith("\\usr\\bin") || lowerShellDir.endsWith("/usr/bin")) {
    return [shellDir];
  }
  const gitRoot = dirname(shellDir);
  const usrBin = join(gitRoot, "usr", "bin");
  return [usrBin, shellDir];
}

export function __resetShellResolverCache(): void {
  resolverEpoch++;
  cachedShells.clear();
  cachedErrors.clear();
  bootBashCapabilities = undefined;
  bootBashInterpreter = undefined;
  bootBashRefused = false;
}
