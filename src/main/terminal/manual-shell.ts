import { statSync, type Stats } from "node:fs";
import { isAbsolute, win32 } from "node:path";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { queryWindowsSystemDirectorySync } from "../windows-paths/path-kind-launcher.js";

export interface ManualShellLaunch { readonly command: string; readonly args: string[] }

export function isLaunchableFile(
  path: string,
  stat: (path: string, options: { throwIfNoEntry: false }) => Pick<Stats, "isFile"> | undefined = statSync,
): boolean {
  // Follow links to files; inaccessible app execution aliases fail the same stat check as launch.
  try { return stat(path, { throwIfNoEntry: false })?.isFile() === true; } catch { return false; }
}

/** The system directory as Windows itself reports it, never from the environment; undefined when it cannot be asked. */
export function windowsSystemDirectory(): string | undefined {
  try { return queryWindowsSystemDirectorySync(); } catch { return undefined; }
}

// Native interactive argv, independent of the command tool's POSIX resolver. `preferred` is the shell the user set for their terminals; it must be
// what any interpreter here must be (an absolute path to a file, a native executable on Windows), and a setting that is not is an error the terminal
// shows, never a reason to start a different shell than the one asked for.
export function resolveManualShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  isFile: (path: string) => boolean = isLaunchableFile,
  preferred = "",
  systemDirectory: () => string | undefined = windowsSystemDirectory,
): ManualShellLaunch {
  if (preferred !== "") {
    const absolute = platform === "win32" ? win32.isAbsolute(preferred) && win32.extname(preferred).toLowerCase() === ".exe" : isAbsolute(preferred);
    if (!absolute) throw new Error(`the shell set for terminals must be an absolute path${platform === "win32" ? " to an .exe" : ""}: ${preferred}`);
    if (!isFile(preferred)) throw new Error(`the shell set for terminals is not a file: ${preferred}`);
    return { command: preferred, args: platform === "win32" ? [] : ["-l", "-i"] };
  }
  if (platform === "win32") {
    const isAbsoluteEntry = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path);
    // Prefer the exact PATH key, otherwise the first case-insensitive match.
    const path = Object.hasOwn(env, "PATH") ? env.PATH : Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1];
    const programFiles = Object.entries(env).find(([key]) => key.toUpperCase() === "PROGRAMFILES")?.[1];
    const candidates = (path ?? "").split(";")
      .map((entry) => entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry)
      .filter(isAbsoluteEntry).map((entry) => win32.join(entry, "pwsh.exe"));
    if (programFiles && isAbsoluteEntry(programFiles)) candidates.push(win32.join(programFiles, "PowerShell", "7", "pwsh.exe"));
    // Windows PowerShell ships with Windows; its path comes from the OS system directory, never PATH or SystemRoot.
    const windowsPowerShell = (): string | undefined => {
      const system = systemDirectory();
      const candidate = system === undefined ? undefined : win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
      return candidate !== undefined && isFile(candidate) ? candidate : undefined;
    };
    const selected = candidates.find((candidate) => isFile(candidate)) ?? windowsPowerShell() ?? env.COMSPEC;
    const command = selected ?? win32SystemBinary("cmd", env);
    if (!win32.isAbsolute(command) || win32.extname(command).toLowerCase() !== ".exe") {
      throw new Error("terminal interpreter must be an absolute native executable");
    }
    return { command, args: [] };
  }
  const command = env.SHELL ?? (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  if (!isAbsolute(command)) throw new Error("terminal interpreter must be an absolute path");
  return { command, args: ["-l", "-i"] };
}
