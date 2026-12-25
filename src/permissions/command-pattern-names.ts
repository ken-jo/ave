import { analyzeShell, type ShellWordPart } from "../shared/shell-analysis.js";
import { wildcardFilePattern } from "../tools/shell-path-policy.js";
import { parsePowerShellCommand } from "./rules/powershell-exfiltration.js";

export interface CommandText { readonly command?: unknown; readonly powerShell?: boolean }

// The value of a variable, which can be any text.
const VARIABLE = "\0";
// The parts that a word writes out: what follows its last variable, home or parent folder.
function writtenParts(word: string): string[] {
  const parts = word.toLowerCase().split(/[\\/]/u);
  return parts.slice(parts.findLastIndex((part, index) => index < parts.length - 1 && (/^(?:\.{0,2}|[a-z]:)$|[~$]/u.test(part) || part.includes(VARIABLE))) + 1);
}
const endsWith = (path: readonly string[], parts: readonly string[]): boolean => parts.every((part, index) => part === path.at(index - parts.length));

/** Whether a path has the name under which the decision judges a file pattern of the command, and the command does not write that path itself. Only the approval card uses it, to leave such a name out. */
export function patternNameTest({ command, powerShell }: CommandText): (path: string) => boolean {
  const patterns: string[][] = [];
  const written: string[][] = [];
  if (typeof command !== "string") return () => false;
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    let text = "";
    if ("parts" in node && Array.isArray(node.parts)) text = (node.parts as ShellWordPart[]).map((part) => "value" in part ? part.value : VARIABLE).join("");
    else if ("text" in node && typeof node.text === "string") text = node.text;
    // A word can hold a list or the command of another shell.
    for (const word of [text, ...text.split(/[\s,;&|'"()]+/u)]) {
      const pattern = wildcardFilePattern(word);
      if (pattern) patterns.push(writtenParts(pattern.folder + pattern.name));
      else if (word !== "") written.push(writtenParts(word));
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(powerShell ? parsePowerShellCommand(command).syntax : analyzeShell(command));
  return (path) => {
    const parts = path.toLowerCase().split(/[\\/]+/u).filter(Boolean);
    const last = parts.at(-1) ?? "";
    const named = patterns.some((pattern) => {
      const pieces = pattern.at(-1)?.split(VARIABLE) ?? [];
      return pieces.length === 1 ? last === pieces[0] : last.startsWith(pieces[0] ?? "") && last.endsWith(pieces.at(-1) ?? "");
    });
    return named && !written.some((word) => endsWith(parts, word) && !patterns.some((pattern) => pattern.length > word.length && endsWith(parts, pattern)));
  };
}
