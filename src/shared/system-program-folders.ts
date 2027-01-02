import { posix, win32 } from "node:path";

/** The folders of the programs that belong to the system; only an administrator writes there. */
export const SYSTEM_TOOL_DIRS = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
const HOMEBREW_DIRS = ["/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin"];

/** The folders that Windows and its installers keep programs in. */
export function windowsProgramRoots(): string[] {
  const drive = process.env.SystemDrive ?? "C:";
  return [
    process.env.ProgramFiles ?? `${drive}\\Program Files`,
    process.env["ProgramFiles(x86)"] ?? `${drive}\\Program Files (x86)`,
    process.env.ProgramW6432, process.env.CommonProgramFiles,
    process.env["CommonProgramFiles(x86)"], process.env.CommonProgramW6432,
    process.env.SystemRoot ?? process.env.windir ?? `${drive}\\Windows`, process.env.windir,
  ].filter((path): path is string => Boolean(path));
}

/** Whether a written program path lies in a folder of the system or of its installers, where a name says which program it is. */
export function isInstalledProgramPath(path: string): boolean {
  if (/^[a-z]:[\\/]/iu.test(path)) {
    const file = win32.normalize(path).toLowerCase();
    return windowsProgramRoots().some((root) => file.startsWith(`${win32.normalize(root).toLowerCase().replace(/\\+$/u, "")}\\`));
  }
  return [...SYSTEM_TOOL_DIRS, ...HOMEBREW_DIRS].includes(posix.dirname(posix.normalize(path)));
}
