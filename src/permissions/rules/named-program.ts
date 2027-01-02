import { analyzeShell } from "../../shared/shell-analysis.js";
import { cmdRunText, cmdTextPrograms } from "../../shared/windows-native-command-operands.js";
import { shellQuote } from "../../lib/shell-resolver.js";
import { canonicalPowerShellName, POWERSHELL_COMMAND_POLICIES } from "./powershell-command-policy.js";
import { decodeLiteralOperand, isEncodedPowerShellParameter, powerShellTextPosition } from "./powershell-encoded-command.js";
import { readCommandLineText } from "./project-work.js";
import { SHELLS } from "./shell-prefix-values.js";

/**
 * What is known of one word of a command. `text` is the word without its quotes; what is decided when it runs stands there as a variable.
 * `ending`: the folder is open and the last part, `name`, is not.
 */
export type StageWord = { readonly known: "fixed" | "open"; readonly text: string } | { readonly known: "ending"; readonly text: string; readonly name: string };

/**
 * A command that runs: a word nobody can read is null, and a null first word is a program without a name. `unread` is the first such word as written, `written` holds
 * every word as written, and `piped` tells that it stands behind a pipe. `openFolder`: the program is known by its last part only.
 */
export interface StartedCommand { readonly words: readonly (string | null)[]; readonly unread?: string; readonly written?: readonly string[]; readonly piped?: true; readonly openFolder?: true }

/** `more`: an open word of it may hold further commands than the ones in `started`. */
export type NamedStage = { readonly kind: "unknown" }
  | { readonly kind: "program"; readonly words: readonly (string | null)[]; readonly openFolder: boolean; readonly started: readonly StartedCommand[]; readonly more: boolean };

export interface TextReading {
  /** The line that the stage stands in, with every text around it. */
  readonly source: string;
  readonly depth: number;
  /** The commands of a PowerShell text, or undefined where it cannot be read. */
  readonly readPowerShell: (text: string, depth: number) => readonly StartedCommand[] | undefined;
  /**
   * For the saved deny and ask rules of this tool, where other checks judge the line by its own words: `Start-Process` is read with its switches and quotes. For those of
   * Bash also `powershell "text"` and `-cwa text`, and what stays open gets the answer that `bash` gets.
   */
  readonly rulesOf?: "bash" | "powershell" | undefined;
}

// Commands whose argument is itself the program or the code to run.
const STARTS_ITS_ARGUMENT = new Set(["invoke-expression", "start-process", "powershell", "pwsh", "cmd", "bash", "sh", "wsl"]);
const MAX_STARTED_TEXTS = 8;

// How an open part is spelled, in PowerShell and in Bash, and the one character that stands for it while cmd's words are split.
const OPEN_PART = /\$(?:\((?:[^()]|\([^()]*\))*\)?|\{[^{}]*\}?|[\w:?]+)/gu;
export const OPEN_SIGN = "\uE000";
const NAME_BEHIND_OPEN_FOLDER = /\uE000.*[\\/]([^\\/\uE000]*[\p{L}\p{N}_+-])$/su;

/** A word that is open, with the sign for each open part; all of it where nothing shows which part is open. */
export function signedWord(written = ""): string {
  const text = written.replace(/^(["'])(.*)\1$/su, "$2").replace(OPEN_PART, OPEN_SIGN);
  return text.includes(OPEN_SIGN) ? text : OPEN_SIGN;
}

export const unreadStart = (written: string): StartedCommand => ({ words: [null], unread: written });

const nameOf = (word: string): string => canonicalPowerShellName(word).replace(/\.exe$/u, "");

const programWord = (word: StageWord): string | null => word.known === "fixed" ? word.text : word.known === "ending" ? `.\\${word.name}` : null;

/** Whether the word starts cmd or PowerShell, whose text is no Bash text. */
export function startsOtherShell(word: string): boolean {
  return ["powershell", "pwsh", "cmd"].includes(nameOf(word));
}

export function startsItsArgument(word: StageWord | undefined): boolean {
  const program = word && programWord(word);
  return program != null && STARTS_ITS_ARGUMENT.has(nameOf(program));
}

const START_SWITCHES = POWERSHELL_COMMAND_POLICIES["start-process"]?.parameters?.filter((name) => name.endsWith("?")) ?? [];
const isStartSwitch = ({ known, text }: StageWord): boolean => known === "fixed" && /^-[a-z]{2}/iu.test(text) && START_SWITCHES.some((name) => name.startsWith(text.slice(1).toLowerCase()));

/** Where `Start-Process` names the program it starts, when nothing in front can change what that word is. `behindSwitches`: also without `-FilePath`. */
function startedProgramAt(name: string, words: readonly StageWord[], behindSwitches = false): number {
  if (name !== "start-process") return -1;
  const first = words.findIndex((word, index) => index > 0 && !isStartSwitch(word)), option = words.findIndex((word) => word.known === "fixed" && /^-f[a-z]*$/iu.test(word.text));
  return option < 0 ? behindSwitches ? first : 1 : option === first ? option + 1 : -1;
}

/** The one way to name the program of a stage and the commands it starts from a text it gets: for the decision and for saved rules. */
export function nameStage(stage: readonly StageWord[], reading: TextReading): NamedStage {
  const [head] = stage;
  const program = head ? programWord(head) : null;
  if (head === undefined || program === null) return { kind: "unknown" };
  const name = nameOf(program), at = startedProgramAt(name, stage);
  const words = stage.map((word, index) => word.known === "fixed" || index === 0 || index === at ? programWord(word) : null);
  const open = words.indexOf(null);
  // `pwsh -File x.ps1 $a` names its program; `iex $x` does not.
  const file = words.findIndex((word, index) => index > 1 && word !== null && /^-f(?:ile(?:path)?)?$/iu.test(words[index - 1] ?? ""));
  return { kind: "program", words, openFolder: head.known === "ending", started: startedFromWords(name, stage, reading),
    more: reading.rulesOf !== "bash" && STARTS_ITS_ARGUMENT.has(name) && open > 0 && (file < 0 || open < file) };
}

/** The commands that a command starts from a text it gets: `iex 'x'`, `pwsh -Command x`, `cmd /c x`, `bash -c x`, `Start-Process x y`. */
function startedFromWords(name: string, stage: readonly StageWord[], reading: TextReading): StartedCommand[] {
  const args = stage.slice(1), { depth, source } = reading;
  const at = (option: RegExp): number => args.findIndex((word) => word.known === "fixed" && option.test(word.text));
  const after = (option: RegExp): readonly StageWord[] | undefined => at(option) < 0 ? undefined : args.slice(at(option) + 1);
  const joined = (words: readonly StageWord[]): string => words.map(({ text }) => text).join(" ");
  const text = (words: readonly StageWord[]): readonly StartedCommand[] => !(reading.rulesOf === "bash" && words[0]?.known === "open" && signedWord(joined(words)) === OPEN_SIGN) && depth < MAX_STARTED_TEXTS && reading.readPowerShell(joined(words), depth + 1) || [unreadStart(joined(words))];
  const command = (words: readonly StageWord[]): StartedCommand[] => {
    const [first] = words;
    if (first === undefined) return [];
    const program = programWord(first), named = words.map((word, index) => index === 0 ? program : word.known === "fixed" ? word.text : null);
    const unread = words[named.indexOf(null)]?.text;
    return [{ words: named, written: words.map((word) => word.text), ...unread === undefined ? {} : { unread }, ...first.known === "ending" ? { openFolder: true as const } : {} },
      ...depth >= MAX_STARTED_TEXTS ? [unreadStart(joined(words))] : program === null ? [] : startedFromWords(nameOf(program), words, { ...reading, depth: depth + 1 })];
  };
  if (name === "invoke-expression") return args.length === 0 ? [] : [...text(after(/^-c/iu) ?? args)];
  if (name === "powershell" || name === "pwsh") {
    const flag = args.findIndex((word) => word.known === "fixed" && isEncodedPowerShellParameter(word.text)), command = at(reading.rulesOf === "bash" ? /^[-/]c(?:o[a-z]*|wa)?$/iu : /^[-/]c(?:o[a-z]*)?$/iu);
    const encoded = flag < 0 || command >= 0 && command < flag ? undefined : args[flag + 1];
    if (encoded) {
      // PowerShell takes no base64 without its padding.
      const decoded = encoded.known === "fixed" && encoded.text.replace(/\s/gu, "").length % 4 === 0 ? decodeLiteralOperand(encoded.text) : null;
      return decoded === null ? [unreadStart(encoded.text)] : [...text([{ known: "fixed", text: decoded }])];
    }
    // Windows PowerShell takes a bare word as the text, pwsh as a file.
    const bare = reading.rulesOf === "bash" && name === "powershell" ? powerShellTextPosition(args.map((word) => word.known === "fixed" ? word.text : "")) : -1;
    const given = bare >= 0 ? args.slice(bare) : command < 0 ? [] : args.slice(command + 1);
    // `-` stands for the text on standard input.
    return given.length === 0 ? [] : given.length === 1 && given[0]?.text === "-" ? reading.rulesOf === "bash" ? [] : [unreadStart("-")] : [...text(given)];
  }
  if (name === "cmd") {
    const run = cmdRunText(args.map((word) => word.known === "fixed" ? word.text : word.text.replace(OPEN_PART, OPEN_SIGN)))?.words ?? [];
    const { commands, exact } = cmdTextPrograms(run, source);
    const shown = (word: string) => word.replaceAll(OPEN_SIGN, "$open");
    const read = (word: string): StageWord => {
      const ending = NAME_BEHIND_OPEN_FOLDER.exec(word)?.[1];
      return ending ? { known: "ending", text: shown(word), name: ending } : { known: word.includes(OPEN_SIGN) ? "open" : "fixed", text: shown(word) };
    };
    return [...commands.flatMap((words) => command(words.map(read))), ...exact ? [] : [unreadStart(shown(run.join(" ")))]];
  }
  if (name === "start-process") {
    const given = after(/^-a[a-z]*$/iu), place = after(/^-f[a-z]*$/iu);
    const first = args[startedProgramAt(name, stage, reading.rulesOf !== undefined) - 1], file = place?.[0] ?? (first?.text.startsWith("-") ? undefined : first);
    if (file === undefined) return [];
    const words = given ?? args.slice(args.indexOf(file) + 1);
    const end = words.findIndex((word) => word.known === "fixed" && /^-(?:no|wait|pass|work|win|verb|red|cred|load|use|env)[a-z]*$/iu.test(word.text));
    return command([file, ...(end < 0 ? words : words.slice(0, end)).flatMap((word): StageWord[] => (reading.rulesOf ? (word.text.match(/(?:"[^"]*"?|[^\s,"])+/gu) ?? []).map((part) => part.replaceAll('"', "")) : word.text.split(/[\s,]+/u).filter(Boolean))
      .map((part) => ({ known: word.known !== "fixed" && part.includes("$") ? "open" : "fixed", text: part })))]);
  }
  if (!SHELLS.includes(name) && name !== "wsl") return [];
  const words = name === "wsl" ? args.filter(({ text }) => text !== "-e" && text !== "--exec" && text !== "--") : stage;
  const analysis = analyzeShell(words.map((word, index) => shellQuote(index === 0 ? programWord(word) ?? word.text : word.text)).join(" "));
  // That reading shows a word it cannot read as an empty one.
  const open = args.some((word) => word.known !== "fixed");
  return [...name === "wsl" ? command(words).slice(0, 1) : [],
    ...analysis.ok ? readCommandLineText(analysis.program).handedOn.map((found) => ({ words: open ? found.map((word) => word || null) : found, unread: joined(words) })) : [unreadStart(joined(words))]];
}
