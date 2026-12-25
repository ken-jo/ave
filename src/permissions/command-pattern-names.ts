import { analyzeShell, type ShellWordPart } from "../shared/shell-analysis.js";
import { wildcardFilePattern } from "../tools/shell-path-policy.js";
import { parsePowerShellCommand } from "./rules/powershell-exfiltration.js";

export interface CommandText { readonly command?: unknown; readonly powerShell?: boolean }

/** The names under which the decision judges the file patterns of a command, in lower case. Only the approval card uses them, to leave such a name out. */
export function commandPatternNames({ command, powerShell }: CommandText): ReadonlySet<string> {
  const names = new Set<string>();
  if (typeof command !== "string") return names;
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    let text = "";
    if ("parts" in node && Array.isArray(node.parts)) text = (node.parts as ShellWordPart[]).map((part) => "value" in part ? part.value : "$").join("");
    else if ("text" in node && typeof node.text === "string") text = node.text;
    // A word can hold a list or the command of another shell.
    for (const word of [text, ...text.split(/[\s,;&|'"()]+/u)]) {
      const name = wildcardFilePattern(word)?.name;
      if (name !== undefined) names.add(name.toLowerCase());
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(powerShell ? parsePowerShellCommand(command).syntax : analyzeShell(command));
  return names;
}
