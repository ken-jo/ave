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
export function separateCmdPrograms(text: string): string {
  return text.replace(COMMAND_IN_CMD_TEXT, (found, before: string | undefined, lead: string, name: string) =>
    before === undefined ? found : `${before}${lead.replace(/cmd(?:\.(?:exe|com))?(?=\/)/giu, "$& ")}${name} `);
}

/** The commands in text for cmd as their words, every part that could name a path a word of its own; undefined where cmd itself would still change them. */
export function cmdTextCommands(text: string): string[][] | undefined {
  if (/[%^]/u.test(text)) return undefined;
  const commands = separateCmdPrograms(text).replaceAll('"', "").split(/[&|()\r\n]+/u);
  // Behind a redirect in front, the program is not the first word. A quoted program name with a space and a slash may end at either.
  if (SPACED_PROGRAM_WITH_SLASH.test(text) || commands.some((command) => /^[\s@,;=]*\d?[<>]/u.test(command))) return undefined;
  return commands
    // cmd needs no space behind its own commands: `type..\x`, `dir/b`.
    .map((command) => command.replace(/(^|[\s@])(type|copy|move|ren|rename|del|erase|dir|md|mkdir|rd|rmdir|cd|chdir|pushd|echo|call|start|mklink)(?=[.\\/:])/giu, "$1$2 ")
      .split(/[\s<>,;=+]+/u).map((word, index) => index === 0 ? word.replace(/^@+/u, "") : word).filter(Boolean))
    .filter((words) => words.length > 0);
}
