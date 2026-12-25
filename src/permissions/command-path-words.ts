/** Which names a command's text spells. The approval card uses it to leave out a name that stands for the files of a pattern; no decision reads it. */
import { analyzeShell, type ShellWordPart } from "../shared/shell-analysis.js";
import { parsePowerShellCommand } from "./rules/powershell-exfiltration.js";

const DYNAMIC = "\0";
const PATTERN = "\u0001";

export interface CommandText { readonly command?: unknown; readonly powerShell?: boolean }

const partsOf = (path: string): string[] => path.split(/[\\/]+/u).filter((part) => part !== "" && part !== ".");
// What stands before a home, drive or parent spelling is not written.
const unwritten = (part: string): boolean => part.includes(DYNAMIC) || part.startsWith("~") || part === ".." || /^[a-z]:$/iu.test(part);

/** The path parts of every word, with a sign for what the text does not give; nothing when the command cannot be read. */
function commandWords({ command, powerShell }: CommandText): string[][] | undefined {
  if (typeof command !== "string") return undefined;
  const words: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    if ("parts" in node && Array.isArray(node.parts)) {
      words.push((node.parts as ShellWordPart[]).map((part) => part.kind === "literal" || part.kind === "unicode-escaped" ? part.value : part.kind === "pattern" ? PATTERN : DYNAMIC).join(""));
    } else if ("kind" in node && node.kind === "word" && "text" in node && "raw" in node && "quoted" in node) {
      const raw = String(node.raw);
      const text = raw.startsWith("'") ? String(node.text) : String(node.text).replace(/\$/gu, DYNAMIC);
      words.push(...(node.quoted ? [text] : text.replace(/[*?[]/gu, PATTERN).split(",")));
    }
    for (const value of Object.values(node)) visit(value);
  };
  if (powerShell) {
    const { syntax, analysisLimited } = parsePowerShellCommand(command);
    if (analysisLimited || syntax.pipelines === null) return undefined;
    visit(syntax.pipelines);
  } else {
    const analysis = analyzeShell(command);
    if (!analysis.ok) return undefined;
    visit(analysis.program);
  }
  // An option can carry its path behind `=`.
  return words.flatMap((word) => word.includes("=") ? [word, word.slice(word.indexOf("=") + 1)] : [word])
    .map((word) => partsOf(word.replace(/^\/([a-z])(?=\/)/iu, "$1:")));
}

/** Tells whether the command writes the last part of a path as a whole path part, in the folder that it writes there. */
export function writtenInCommand(text: CommandText): (path: string) => boolean {
  let words: string[][] | undefined | null = null;
  return (path) => {
    if (words === null) words = commandWords(text);
    if (words === undefined) return false;
    const fold = (value: string): string => /^[a-z]:/iu.test(path) ? value.toLowerCase() : value;
    const target = partsOf(path).map(fold);
    // How many written parts before `at` are the folders of the path; nothing when one of them is another folder.
    const foldersBefore = (word: readonly string[], at: number): number | undefined => {
      let count = 0;
      for (const part of word.slice(0, at).reverse()) {
        if (unwritten(part)) break;
        if (fold(part) !== target.at(-2 - count)) return undefined;
        count += 1;
      }
      return count;
    };
    const patternInFolder = words.some((word) => word.at(-1)?.includes(PATTERN) === true && (foldersBefore(word, word.length - 1) ?? 0) > 0);
    return words.some((word) => word.some((part, at) => {
      const folders = fold(part) === target.at(-1) ? foldersBefore(word, at) : undefined;
      return folders !== undefined && (folders > 0 || !patternInFolder);
    }));
  };
}
