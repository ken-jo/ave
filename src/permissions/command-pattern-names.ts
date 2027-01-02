import { analyzeShell, type ShellCommand, type ShellWord, type ShellWordPart } from "../shared/shell-analysis.js";
import { gitWordsWithoutTarget, wildcardFilePattern } from "../tools/shell-path-policy.js";
import { parsePowerShellCommand, powerShellStartedCommands } from "./rules/powershell-exfiltration.js";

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

interface ReadWord { readonly value: string | undefined; readonly text: string }

/** The words of every git command in the line that can name a file git writes, as the parser reads them; undefined stands for one the shell fills in. Undefined as a whole when the line has no git command. */
export function gitCommandWords({ command, powerShell }: CommandText): (string | undefined)[] | undefined {
  const found: (string | undefined)[] = [];
  let any = false;
  const take = (words: readonly ReadWord[], others: readonly ReadWord[] = []): void => {
    const git = words.findIndex(({ value }) => value !== undefined && /(?:^|[\\/])git(?:\.exe)?$/iu.test(value));
    if (git >= 0) {
      any = true;
      const argv = words.slice(git);
      const without = gitWordsWithoutTarget(argv.map(({ value }) => value), argv.map(({ text }) => text));
      found.push(...[...words.slice(0, words.length - without), ...others].map(({ value }) => value));
      return;
    }
    // The command of another shell is one word here.
    for (const { value } of words) if (value !== undefined && /\bgit\b/iu.test(value) && /\s/u.test(value)) readBash(value, true);
  };
  const readBash = (text: string, nested: boolean): void => {
    const analysis = analyzeShell(text);
    if (!analysis.ok) {
      // A word that is no command is a text that mentions git.
      if (!nested) { any = true; found.push(undefined); }
      return;
    }
    const commands: ShellCommand[] = [];
    const visit = (node: unknown): void => {
      if (typeof node !== "object" || node === null) return;
      if ("kind" in node && node.kind === "command" && "words" in node) commands.push(node as ShellCommand);
      for (const value of Object.values(node)) visit(value);
    };
    visit(analysis.program);
    for (const { words, assignments, redirects } of commands) {
      const targets = redirects.flatMap(({ effect, target }) => effect === "write" && target ? [target] : []);
      take(words.map(readWord), [...assignments.flatMap(({ value, elements }) => elements ?? [value]), ...targets].map(readWord));
    }
  };
  if (typeof command !== "string" || !/\bgit\b/iu.test(command)) return undefined;
  if (powerShell) {
    const started = powerShellStartedCommands(parsePowerShellCommand(command));
    if (!started) return [undefined];
    // `~` is the home folder only at the start of a word; the reader leaves every word with one open.
    for (const { words, written } of started) take(words.map((literal, at) => {
      const text = written?.[at] ?? literal ?? "";
      return { text, value: text.startsWith("~") ? undefined : literal ?? (/^[\w./\\~^-]+$/u.test(text) ? text : undefined) };
    }));
  } else readBash(command, false);
  return any ? found : undefined;
}

const readWord = (word: ShellWord): ReadWord => ({
  text: word.source.raw,
  value: word.parts.every((part) => part.kind === "literal") ? word.parts.map((part) => part.value).join("") : undefined,
});
