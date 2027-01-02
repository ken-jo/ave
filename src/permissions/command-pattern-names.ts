import { analyzeShell, type ShellWord, type ShellWordPart } from "../shared/shell-analysis.js";
import { wildcardFilePattern } from "../tools/shell-path-policy.js";
import { parsePowerShellCommand, readPowerShellTextCommands } from "./rules/powershell-exfiltration.js";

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

/** The words of every git command in the line as the parser reads them; undefined stands for one the shell fills in. Undefined as a whole when the line has no git command. */
export function gitCommandWords({ command, powerShell }: CommandText): (string | undefined)[] | undefined {
  const found: (string | undefined)[] = [];
  let any = false;
  const take = (words: readonly (string | undefined)[], others: readonly (string | undefined)[] = []): void => {
    if (words.some((word) => word !== undefined && /(?:^|[\\/])git(?:\.exe)?$/iu.test(word))) {
      any = true;
      found.push(...words, ...others);
      return;
    }
    // The command of another shell is one word here.
    for (const word of words) if (word !== undefined && /\bgit\b/iu.test(word) && /\s/u.test(word)) readBash(word, true);
  };
  const readBash = (text: string, nested: boolean): void => {
    const analysis = analyzeShell(text);
    if (!analysis.ok) {
      // A word that is no command is a text that mentions git.
      if (!nested) { any = true; found.push(undefined); }
      return;
    }
    const visit = (node: unknown): void => {
      if (typeof node !== "object" || node === null) return;
      if ("kind" in node && node.kind === "command" && "words" in node) {
        const { words, ...rest } = node as { words: readonly ShellWord[] };
        take(words.map(writtenWord), wordsIn(rest).map(writtenWord));
      }
      for (const value of Object.values(node)) visit(value);
    };
    visit(analysis.program);
  };
  if (typeof command !== "string" || !/\bgit\b/iu.test(command)) return undefined;
  if (powerShell) {
    const read = readPowerShellTextCommands(command);
    if (!read) return [undefined];
    for (const words of read.commands) take(words.map(({ text, literal }) =>
      // `~` is the home folder only at the start of a word; the reader above leaves every word with one open.
      text.startsWith("~") ? undefined : literal ?? (/^[\w./\\~^-]+$/u.test(text) ? text : undefined)));
  } else readBash(command, false);
  return any ? found : undefined;
}

const writtenWord = (word: ShellWord): string | undefined => word.parts.every((part) => part.kind === "literal")
  ? word.parts.map((part) => part.value).join("") : undefined;

/** The words beside the command's own: values of assignments and targets of redirections. */
function wordsIn(node: unknown): ShellWord[] {
  if (typeof node !== "object" || node === null) return [];
  return "parts" in node && "source" in node ? [node as ShellWord] : Object.values(node).flatMap(wordsIn);
}
