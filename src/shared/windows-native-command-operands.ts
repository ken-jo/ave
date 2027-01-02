const GRAMMARS = {
  "whoami.exe": [["/groups"], ["/user"], ["/priv"], ["/all"]],
  "ipconfig.exe": [["/all"], ["/displaydns"]],
  "tasklist.exe": [["/v"]],
  "cmd.exe": [["/d", "/c", "dir", "/b"]],
} as const;

export type WindowsNativeCommand = keyof typeof GRAMMARS;
type OperandRole = "switch" | "builtin";

export function isWindowsNativeCommand(name: string): name is WindowsNativeCommand {
  return Object.hasOwn(GRAMMARS, name);
}

/** Classify positions in a literal vector for the image identified by the caller. */
export function windowsNativeOperandRoles(image: WindowsNativeCommand, args: readonly string[]): readonly OperandRole[] | undefined {
  if (!args.every((arg) => /^\/?[A-Za-z]+$/u.test(arg))) return undefined;
  const folded = args.map((arg) => arg.startsWith("/") ? arg.toLowerCase() : arg);
  if (!GRAMMARS[image].some((vector) => vector.length === folded.length && vector.every((word, index) => word === folded[index]))) return undefined;
  return Object.freeze(folded.map((word) => word.startsWith("/") ? "switch" : "builtin"));
}

/**
 * Switches, from each program's own `/?`, that name no path, start no program, reach no other computer and delete nothing.
 * Every other spelling stays an operand: an unknown switch, one that carries a path (`/log:..\x`) and one that opens or copies what it finds in subfolders (`/s`). `where /r` only lists names.
 */
const PATHLESS_SWITCHES: Readonly<Record<string, RegExp>> = {
  ipconfig: /^\/all$/i,
  whoami: /^\/(?:all|user|groups|priv)$/i,
  tree: /^\/[af]$/i,
  where: /^\/[rqft]$/i,
  findstr: /^\/(?:[belrixvnmpo]+|off(?:line)?|a:[0-9a-f]{2}|c:[^\\/:]*)$/i,
  tasklist: /^\/(?:v|svc|m|nh|apps|fo|fi)$/i,
  robocopy: /^\/(?:l|v|x|np|nfl|ndl|njh|njs|ns|nc|fp|ts|bytes|eta|tee|z|j|xo|xn|xc|xx|xl|xd|xf|is|it|(?:r|w|lev|mt):\d+|mt)$/i,
  xcopy: /^\/(?:-?y|[acdfhiklnpqruvwz])$/i,
};
const CMD_SWITCH = /^\/[adqsu]$/i;
/** Commands of cmd itself, which exist only in its text. */
const CMD_BUILTIN_SWITCHES: Readonly<Record<string, RegExp>> = {
  dir: /^\/(?:-?[bcdlnpqrwx4]|a(?::?(?:-?[dhsrailo])+)?|o(?::?(?:-?[negsd])+)?|t:?[caw])$/i,
  copy: /^\/(?:-?y|[abdnvz])$/i,
  move: /^\/-?y$/i,
};

const programName = (word: string | undefined): string => (word ?? "").toLowerCase().replace(/\.(?:exe|com)$/u, "");

/** Where the text that `cmd /c` runs begins in `argv`. */
export function cmdTextStart(argv: readonly (string | undefined)[]): number | undefined {
  if (programName(argv[0]) !== "cmd") return undefined;
  const at = argv.findIndex((word, index) => index > 0 && !CMD_SWITCH.test(word ?? ""));
  return at > 0 && argv[at]?.toLowerCase() === "/c" ? at + 1 : undefined;
}

/** Whether `argv[index]` is a switch of the Windows program named without a folder in `argv[0]`. */
export function isWindowsProgramSwitch(argv: readonly (string | undefined)[], index: number, inCmdText = false): boolean {
  const text = cmdTextStart(argv);
  if (text !== undefined) return index < text || isWindowsProgramSwitch(argv.slice(text), index - text, true);
  const name = programName(argv[0]);
  const table = inCmdText && Object.hasOwn(CMD_BUILTIN_SWITCHES, name) ? CMD_BUILTIN_SWITCHES : PATHLESS_SWITCHES;
  return index > 0 && Object.hasOwn(table, name) && table[name]?.test(argv[index] ?? "") === true;
}

const CMD_LEAD = String.raw`(^|[&|\r\n])((?:[\s@(,;=]|call\s|\d?[<>]{1,2}&?\s*[^\s&|()<>"]+\s|cmd(?:\.(?:exe|com))?(?:\s*/[a-z](?=[\s/]))+\s)*)`;
const COMMAND_IN_CMD_TEXT = new RegExp(String.raw`${CMD_LEAD}((?!\.+/)(?:"[^"/\\:]*"|[^\s"&|()<>,;=/\\:])+)(?=/)|"[^"]*"`, "giu");
const SPACED_PROGRAM_WITH_SLASH = new RegExp(String.raw`${CMD_LEAD}(?=[^\s"&|()<>,;=]*"[^"]*\s)(?:"[^"/]*"|[^\s"&|()<>,;=/])*(?:/|"[^"/]*/)`, "iu");

/** Text for cmd with a space where cmd ends a program's name: `node/temp/x.js` starts `node` with `/temp/x.js`. A path stays as it is:
 * cmd starts all of `C:\bin/tool` when that file exists, and `C:\bin` when not. */
function separateCmdPrograms(text: string): string {
  return text.replace(COMMAND_IN_CMD_TEXT, (found, before: string | undefined, lead: string, name: string) =>
    before === undefined ? found : `${before}${lead.replace(/cmd(?:\.(?:exe|com))?(?=\/)/giu, "$& ")}${name} `);
}

const CMD_BUILTIN_NAMES = "type|copy|move|ren|rename|del|erase|dir|md|mkdir|rd|rmdir|cd|chdir|pushd|echo|call|start|mklink";
const CMD_BUILTIN = new RegExp(String.raw`^(${CMD_BUILTIN_NAMES})(?=[.\\/:,;=\s]|$)[\s,;=]*`, "iu");
const NESTED_CMD_BUILTIN = new RegExp(String.raw`(/c\s[\s@,;=]*)(${CMD_BUILTIN_NAMES})(?=[.\\/:])`, "giu");

/** The one split of cmd text: every command without quotes and without what cmd skips in front of a name, the name cut at its slash. */
function splitCmdText(text: string): string[] {
  return separateCmdPrograms(text).replaceAll('"', "").split(/[&|()\r\n]+/u)
    // cmd needs no space behind its own commands: `type..\x`, `dir/b`.
    .map((command) => command.replace(/^[\s@,;=]+/u, "").replace(CMD_BUILTIN, "$1 ")
      .replace(NESTED_CMD_BUILTIN, "$1$2 ").trim()).filter(Boolean);
}

/** The commands in text for cmd as their words, every part that could name a path a word of its own; undefined where cmd itself would still change them. */
export function cmdTextCommands(text: string): string[][] | undefined {
  if (/[%^]/u.test(text)) return undefined;
  const commands = splitCmdText(text);
  // Behind a redirect in front, the program is not the first word. A quoted program name with a space and a slash may end at either.
  if (SPACED_PROGRAM_WITH_SLASH.test(text) || commands.some((command) => /^\d?[<>]/u.test(command))) return undefined;
  return commands.map((command) => command.split(/[\s<>,;=+]+/u).filter(Boolean)
    .map((word, index, words) => /^\/[ck]$/iu.test(words[index - 1] ?? "") ? word.replace(/^@+/u, "") : word));
}

const CMD_REDIRECT = /"[^"]*"|(?:(?<![^\s&|(])\d)?[<>]{1,2}(?:&\d?|[\s,;=]*(?:"[^"]*"|[^\s"&|()<>,;=])+)/gu;
const NESTED_CMD = /^(?:cmd(?:\.(?:exe|com))?(?:\s*\/{1,2}[a-z](?=[\s/]))*\s*\/{1,2}[ck](?=\s)|call(?=[\s,;=]))[\s@,;=]*/iu;
const RUNS_A_LATER_WORD = /^(?:if|else|for|do|start)$/iu;
const READS_A_COMMAND = /(?:^|[\\/])(?:cmd|powershell|pwsh|bash|sh|wsl|call|if|for|start)(?:\.(?:exe|com))?$/iu;
const MAX_LATER_WORDS = 16;
const FIRST_NAME = new RegExp(String.raw`${CMD_LEAD}((?:"[^"]*"|[^\s"&|()<>,;=])+)|"[^"]*"`, "giu");
const LATER_SPACED_PATH = /(?:^|[\s&|(@,;=])(?:if|else|for|do|start)[\s,;=][^&|]*"(?=[^"]*\s)(?=[^"]*\\)[^"]*"/iu;

/** A program's path with a space in quotes as its last part alone: `"C:\a b\git.exe" push` starts `git.exe`. */
const withoutSpacedFolders = (text: string): string => text.replace(FIRST_NAME, (found, before: string | undefined, lead: string, name: string) => {
  const last = name?.includes("\\") && /\s/u.test(name) ? name.replaceAll('"', "").split("\\").at(-1) ?? "" : "";
  return before === undefined || last === "" ? found : `${before}${lead}${last}`;
});

/**
 * The programs that text for cmd starts, each with its arguments as spelled. Redirects, `call` and a cmd inside the text are left out.
 * Behind `if`, `for` and `start` every later word may be the program, so each is one. `exact` is false where another program than these may start.
 */
export function cmdTextPrograms(text: string): { commands: string[][]; exact: boolean } {
  let exact = !/[%^]/u.test(text) && !SPACED_PROGRAM_WITH_SLASH.test(text) && !LATER_SPACED_PATH.test(text);
  const plain = text.replaceAll("^", "").replace(CMD_REDIRECT, (found) => found.startsWith('"') ? found : " ");
  const commands = splitCmdText(withoutSpacedFolders(plain)).flatMap((command) => {
    let run = command;
    for (let inner = NESTED_CMD.exec(run); inner !== null; inner = NESTED_CMD.exec(run)) run = run.slice(inner[0].length).replace(CMD_BUILTIN, "$1 ");
    const builtin = CMD_BUILTIN.test(run);
    const [, name = "", rest = ""] = /^([^\s,;=]*)([\s\S]*)$/u.exec(run) ?? [];
    const words = [name, ...rest.split(builtin ? /[\s,;=]+/u : /\s+/u).map((word, index) => index < 2 ? word.replace(/^[,;=]+/u, "") : word)].filter(Boolean);
    if (/[/<>]/u.test(name)) exact = false;
    if (!RUNS_A_LATER_WORD.test(name)) return words.length > 0 ? [words] : [];
    const later = words.slice(1);
    if (later.length > MAX_LATER_WORDS || later.some((word) => READS_A_COMMAND.test(word))) { exact = false; return [words]; }
    return [words, ...later.map((_, index) => later.slice(index))];
  });
  return { commands, exact };
}

/** cmd text with each command bare, its quotes and order kept: without what stands before a name, the quotes around a plain one and the `)` that closes a group. */
export function bareCmdText(text: string): string {
  let open = 0;
  const bare = text.replace(/"[^"]*"|(^\s*|[&|]\s*)((?:[@(,;=]\s*|call[\s,;=]+)+)|\)[\s)]*/giu, (found, before: string | undefined, lead: string | undefined, at: number) => {
    if (lead !== undefined) { open += lead.split("(").length - 1; return before ?? ""; }
    if (!found.startsWith(")") || !/^(?:$|[&|<>]|\d>)/u.test(text.slice(at + found.length, at + found.length + 2))) return found;
    return found.replace(/\)/gu, (close) => { if (open === 0) return close; open -= 1; return ""; });
  });
  return separateCmdPrograms(bare.replace(/(^\s*|[&|]\s*)"([\w.-]+)"(?=[\s/&|]|$)|"[^"]*"/gu, (found, before: string | undefined, name: string) => before === undefined ? found : before + name));
}
