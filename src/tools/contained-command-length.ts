import { powerShellMxcCommandLine } from "../permissions/mxc-windows.js";
import { WINDOWS_COMMAND_LINE_LIMIT } from "../shared/windows-command-line.js";
import { windowsSystemRoot } from "../shared/windows-system-path.js";
import { containedPowerShellScript } from "./powershell-launch.js";

/**
 * Why a contained PowerShell command cannot start for its length, or undefined when it can. The command travels encoded on
 * the container's command line, so its limit depends on the folder. `launched` is the text the container gets when Ave adds to the command.
 */
export function containedCommandLengthRefusal(command: string, cwd: string, launched = command): string | undefined {
  let systemRoot: string;
  // A missing system root is the launch's own refusal.
  try { systemRoot = windowsSystemRoot(); } catch { return undefined; }
  // The count includes the terminating NUL.
  const fits = (text: string): boolean => text.length < WINDOWS_COMMAND_LINE_LIMIT
    && powerShellMxcCommandLine(systemRoot, containedPowerShellScript(text), cwd).length + 1 <= WINDOWS_COMMAND_LINE_LIMIT;
  if (fits(launched)) return undefined;
  let limit = 0;
  for (let over = Math.min(launched.length, WINDOWS_COMMAND_LINE_LIMIT); over - limit > 1;) {
    const length = Math.floor((limit + over) / 2);
    if (fits("x".repeat(length))) limit = length; else over = length;
  }
  limit = Math.max(0, limit - (launched.length - command.length));
  return `The command is ${command.length} characters long, and an isolated PowerShell command in this folder can have at most ${limit}. ` +
    "Split it into shorter commands, or write the script to a .ps1 file in the project and run that file; " +
    "a .ps1 with non-ASCII text must start with a UTF-8 byte-order mark.";
}
