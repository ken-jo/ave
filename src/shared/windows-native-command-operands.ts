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
const CMD_SWITCHES = /^(?=.)(?:\s*\/[adqsu])*(?:\s*\/[cr])?$/iu;
/** Commands of cmd itself, which exist only in its text. */
const CMD_BUILTIN_SWITCHES: Readonly<Record<string, RegExp>> = {
  dir: /^\/(?:-?[bcdlnpqrwx4]|a(?::?(?:-?[dhsrailo])+)?|o(?::?(?:-?[negsd])+)?|t:?[caw])$/i,
  copy: /^\/(?:-?y|[abdnvz])$/i,
  move: /^\/-?y$/i,
};

const programName = (word: string | undefined): string => (word ?? "").toLowerCase().replace(/\.(?:exe|com)$/u, "");

// `cmd /?` names /R as another spelling of /C. cmd also takes switches joined to each other and to the text.
const CMD_RUN = /^(?:\s*\/{1,2}(?![ckr])[a-z](?::[a-z0-9]+)?)*\s*\/{1,2}[ckr]/iu;

/**
 * Where the text that cmd runs begins in its arguments: `words` is that text, `at` the argument that holds its first word. `plain`: in front stand only switches that
 * neither keep cmd open nor change how it reads the text. Undefined when cmd runs no text.
 */
export function cmdRunText<T>(args: readonly T[]): { at: number; words: (T | string)[]; plain: boolean } | undefined {
  let plain = true;
  for (const [index, word] of args.entries()) {
    const run = typeof word === "string" ? CMD_RUN.exec(word)?.[0] : undefined;
    plain &&= typeof word === "string" && CMD_SWITCHES.test(run ?? word);
    if (typeof word !== "string" || run === undefined) continue;
    const joined = word.slice(run.length);
    return { at: joined === "" ? index + 1 : index, words: [...joined === "" ? [] : [joined], ...args.slice(index + 1)], plain };
  }
  return undefined;
}

/** Whether `argv[index]` is a switch of the Windows program named without a folder in `argv[0]`. */
export function isWindowsProgramSwitch(argv: readonly (string | undefined)[], index: number, inCmdText = false): boolean {
  const name = programName(argv[0]);
  const run = name === "cmd" ? cmdRunText(argv.slice(1)) : undefined;
  if (run?.plain) return index > 0 && (index <= run.at || isWindowsProgramSwitch(run.words, index - 1 - run.at, true));
  const table = inCmdText && Object.hasOwn(CMD_BUILTIN_SWITCHES, name) ? CMD_BUILTIN_SWITCHES : PATHLESS_SWITCHES;
  return index > 0 && Object.hasOwn(table, name) && table[name]?.test(argv[index] ?? "") === true;
}

type CmdToken = { kind: "blank" | "delimiter" | "separator" | "open" | "close" | "redirect" | "word"; at: number; end: number; target?: string };
/** One command: the program's name and its arguments without quotes, and the files its redirects name. `unclear`: another program than this may start. */
interface CmdCommand { name: string; args: string[]; targets: string[]; unclear: boolean }
/** A change that makes the text readable for another parser: what stands from `at` to `end` becomes `text`; `bash`: only for Bash. */
type CmdEdit = [at: number, end: number, text: string, bash?: true];

const CMD_WORD = String.raw`(?:"[^"\r\n]*"?|\^[\s\S]?|[^\s"&|()<>,;=^])+`;
const CMD_TOKEN = new RegExp(String.raw`(?<blank>[^\S\r\n]+)|(?<delimiter>[,;=])|(?<separator>&&?|\|\|?|[\r\n]+)|(?<open>\()|(?<close>\))|(?<redirect>\d?[<>]{1,2}(?:&\d?|[^\S\r\n]*(?<target>${CMD_WORD})?))|(?<word>${CMD_WORD})`, "gu");
const CMD_BUILTIN = /^(type|copy|move|ren|rename|del|erase|dir|md|mkdir|rd|rmdir|cd|chdir|pushd|echo|call|start|mklink)(?=[.\\/:]|$)/iu;
/** cmd's `cd /d` goes where a plain `cd` goes. */
const CMD_ENTERS = /^(?:cd|chdir)\s*\/d\s+(?=[^\s&|])/iu;
/** cmd's `set NAME=value` is no Bash `set`; it does nothing to a path. */
const CMD_SETS = /set\s+\w+=[^&|<>"'$`\r\n]*/iuy;
const MAX_SHOWN_WORDS = 16;
/** Characters in which the switches of a cmd inside the text are looked for. */
const MAX_SWITCHES = 200;

const withoutQuotes = (spelled: string): string => spelled.replace(/\^([\s\S]?)|"([^"]*)"?/gu, (_, escaped?: string, quoted?: string) => escaped ?? quoted ?? "");

const withoutOuterQuotes = (text: string): string => {
  const last = text.lastIndexOf('"');
  return last > 0 ? text.slice(1, last) + text.slice(last + 1) : text.slice(1);
};

/** What a second cmd gets of this text: the first has taken one `^` off outside quotes. */
const readOnceMore = (text: string): string => text.replace(/("[^"\r\n]*"?)|\^([\s\S]?)/gu, (_, quoted?: string, escaped?: string) => quoted ?? escaped ?? "");

/** A name in front of a folder whose last part is written out: `%CD%\b.bat`. */
const CMD_FOLDER = /^[\s\S]*\\|^"[^"]*\//u;

/** Whether a program's name is known only when cmd runs. The value of a `%name%` may stand for a folder; `loops` holds the variables of `for`, whose values come from the text. */
function opensName(word: string, loops: string): boolean {
  if (/![^!]+!/u.test(word)) return true;
  const folder = CMD_FOLDER.exec(word)?.[0] ?? "";
  const rest = folder.replace(/%([a-z_][\w ()]*)%/giu, (found, name: string) => loops.includes(name.charAt(0)) ? found : "");
  return `${rest}${word.slice(folder.length)}`.includes("%");
}

/** cmd text from left to right, nothing left out. Inside quotes everything is part of the word. */
function scanCmdText(text: string): CmdToken[] {
  return Array.from(text.matchAll(CMD_TOKEN), ({ index, 0: found, groups = {} }) => {
    const kind = (["blank", "delimiter", "separator", "open", "close", "redirect"] as const).find((name) => groups[name] !== undefined) ?? "word";
    return { kind, at: index, end: index + found.length, ...groups.target === undefined ? {} : { target: withoutQuotes(groups.target) } };
  });
}

/**
 * The commands of cmd text. The loop stands where a program may start: at the beginning, behind a separator or `(`, behind `call`, `start`, `if`, `for`, `else`, `do` with
 * what belongs to them, and behind `cmd /c`. Each such word is a command of its own too, with the first words behind it. `edits` takes the changes for `bareCmdText`.
 */
function readCmdText(text: string, edits: CmdEdit[] = [], budget = { left: 32, loops: "" }): CmdCommand[] {
  const tokens = scanCmdText(text);
  const commands: CmdCommand[] = [];
  const groups: boolean[] = [];
  let targets: string[] = [];
  let bare = true;
  let i = 0;
  const spelled = (token: CmdToken): string => text.slice(token.at, token.end);
  const operand = (): string | undefined => {
    for (let token = tokens[i]; token !== undefined; token = tokens[++i]) {
      if (token.kind === "word") { i++; return spelled(token); }
      if (token.kind === "redirect") targets.push(token.target ?? "");
      else if (token.kind !== "blank" && token.kind !== "delimiter") return undefined;
    }
    return undefined;
  };
  const lastClose = tokens.findLastIndex(({ kind }) => kind === "close");
  const escapes = text.includes("^");
  const inner = (body: () => string): void => {
    if (budget.left-- > 0) commands.push(...readCmdText(body(), [], budget));
    else commands.push({ name: "", args: [], targets: [], unclear: true });
  };
  /** The words up to the end of the command, as spelled: `a=b,c` is one. */
  const argumentsFrom = (from: number, first: string, most = Infinity): { args: string[]; files: string[]; next: number } => {
    const args = [first];
    const files: string[] = [];
    let next = from;
    let begun = first !== "";
    for (let token = tokens[next]; token !== undefined && args.length <= most; token = tokens[++next]) {
      if (token.kind === "separator" || token.kind === "close" && groups.length > 0) break;
      if (token.kind === "redirect") files.push(token.target ?? "");
      if (token.kind === "blank" || token.kind === "redirect") args.push("");
      else if (token.kind !== "delimiter" || begun) {
        args[args.length - 1] += withoutQuotes(spelled(token));
        begun = true;
      }
    }
    return { args: args.filter((word) => word !== ""), files, next };
  };
  for (let token = tokens[i++]; token !== undefined; token = tokens[i++]) {
    if (token.kind === "separator") {
      if (targets.length > 0) commands.push({ name: "", args: [], targets, unclear: false });
      targets = [];
      bare = true;
    } else if (token.kind === "redirect") { targets.push(token.target ?? ""); bare = false; }
    else if (token.kind === "open") { groups.push(bare); if (bare) edits.push([token.at, token.end, ""]); }
    else if (token.kind === "close") { if (groups.pop()) edits.push([token.at, token.end, ""]); }
    else if (token.kind === "delimiter") { if (bare) edits.push([token.at, token.end, ""]); }
    if (token.kind !== "word") continue;
    const at = token.at + (/^@*/u.exec(spelled(token))?.[0].length ?? 0);
    if (bare && at > token.at) edits.push([token.at, at, ""]);
    if (at === token.end) continue;
    const word = text.slice(at, token.end);
    const unquoted = word.replace(/"[^"]*"?/gu, (quoted) => "\0".repeat(quoted.length));
    const slash = unquoted.indexOf("/");
    const builtin = CMD_BUILTIN.exec(withoutQuotes(word))?.[1];
    const cut = withoutQuotes(word.slice(0, slash < 0 ? undefined : slash));
    // cmd starts all of `C:\bin/tool` when that file exists, and `C:\bin` when not.
    const path = slash >= 0 && builtin === undefined && /[\\:]|^\.*$/u.test(cut);
    const name = builtin ?? (path ? withoutQuotes(word) : cut);
    const rest = withoutQuotes(word).slice(name.length);
    const unclear = /\^(?![\w.-])/u.test(unquoted) || opensName(word, budget.loops);
    const enters = bare ? CMD_ENTERS.exec(text.slice(at, at + MAX_SWITCHES))?.[0] : undefined;
    if (enters !== undefined) edits.push([at, at + enters.length, "cd "]);
    else if (bare && slash > 0 && !path) edits.push([at + slash, at + slash, " "]);
    if (bare && /^"[\w.-]+"$/u.test(word)) edits.push([at, token.end, name]);
    const keyword = /^(?:call|start|if|else|for|do)$/iu.test(name) ? name.toLowerCase() : undefined;
    const behind = at + (path || slash < 0 ? word.length : slash);
    const run = /(?:^|[\\/])cmd(?:\.(?:exe|com))?$/iu.test(name) ? CMD_RUN.exec(text.slice(behind, at + word.length + MAX_SWITCHES)) : null;
    if (run !== null) {
      const from = behind + run[0].length;
      commands.push({ name, args: run[0].trim().split(/\s+/u), targets, unclear });
      targets = [];
      i -= 1;
      let first = tokens[i];
      while (first !== undefined && first.end <= from) first = tokens[++i];
      if (first === undefined) break;
      tokens[i] = { ...first, at: Math.max(first.at, from) };
      const body = (): string => readOnceMore(text.slice(from, tokens[argumentsFrom(i, "").next]?.at)).trim();
      if (escapes) inner(body);
      // cmd may take the first and the last quote off its text.
      if (/^\s*"/u.test(text.slice(from, from + MAX_SWITCHES))) inner(() => withoutOuterQuotes(body()));
      continue;
    }
    const { args, files, next } = argumentsFrom(i, rest, keyword === undefined ? Infinity : MAX_SHOWN_WORDS);
    CMD_SETS.lastIndex = at;
    const sets = bare ? CMD_SETS.exec(text)?.[0] : undefined;
    if (sets !== undefined) edits.push([at, Math.min(at + sets.length, tokens[next]?.at ?? text.length), ": ", true]);
    commands.push({ name, args, targets: [...targets, ...files], unclear });
    targets = [];
    if (path) commands.push({ name: cut, args: [withoutQuotes(word.slice(slash)), ...args], targets: [], unclear });
    if (keyword === undefined) { i = next; continue; }
    if (keyword === "call") { if (bare) edits.push([token.at, token.end, ""]); continue; }
    bare = false;
    if (keyword === "start") {
      // The first word in quotes is the title, in front of the options or behind them.
      let titled = false;
      let before = i;
      for (let option: string | undefined = rest || operand(); option?.startsWith("/") || !titled && option?.startsWith('"'); option = operand()) {
        if (option?.startsWith('"')) titled = true;
        else if (/^\/(?:d|node|affinity|machine)$/iu.test(option)) operand();
        before = i;
      }
      i = before;
    } else if (keyword === "if") {
      let left = operand();
      while (left !== undefined && /^(?:\/i|not)$/iu.test(left)) left = operand();
      if (left === undefined || /^(?:exist|defined|errorlevel|cmdextversion)$/iu.test(left)) operand();
      else if (tokens[i]?.kind === "delimiter" || tokens[i + 1]?.kind === "delimiter") operand();
      else { operand(); operand(); }
    } else if (keyword === "for") {
      let set = i;
      while (set < i + MAX_SHOWN_WORDS * 2 && tokens[set] !== undefined && tokens[set]?.kind !== "open") set++;
      if (tokens[set]?.kind !== "open" || set > lastClose) continue;
      const head = withoutQuotes(text.slice(token.end, tokens[set]?.at));
      // `for /f` also fills the letters behind the one it names.
      budget.loops += /^\s*\/f/iu.test(head) ? "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ" : Array.from(head.matchAll(/%([^%\s])/gu), ([, name]) => name).join("");
      let end = set;
      while (tokens[end]?.kind !== "close") end++;
      const list = text.slice(tokens[set]?.end, tokens[end]?.at).trim();
      // `for /f` runs a text in these quotes.
      if (/^['`]/u.test(list)) inner(() => readOnceMore(list.slice(1, -1)));
      i = end + 1;
    }
  }
  if (targets.length > 0) commands.push({ name: "", args: [], targets, unclear: false });
  // Each side of a pipe runs in a cmd of its own.
  if (escapes && tokens.some((token) => token.kind === "separator" && spelled(token) === "|")) inner(() => readOnceMore(text));
  return commands;
}

/** The readings of the words behind `cmd /c`. PowerShell puts a word with a blank in quotes, and cmd may take the first and the last quote off. */
function readCmdWords(words: readonly string[]): CmdCommand[] {
  const text = words.length === 1 ? words[0] ?? "" : words.map((word) => /\s|^$/u.test(word) && !word.includes('"') ? `"${word}"` : word).join(" ");
  const texts = new Set([text]);
  const wrapped = words.length === 1 && /\s/u.test(text.replace(/"[^"]*"?/gu, ""));
  if (!wrapped && /^\s*"/u.test(text)) texts.add(withoutOuterQuotes(text.trim()));
  if (words.length > 1 && words.some((word) => word.includes('"')) || text.split('"').length % 2 === 0) texts.add(text.replaceAll('"', ""));
  return [...texts].flatMap((reading) => readCmdText(reading));
}

/** For the path check: each command's program and every part of the rest that could name a path; undefined where cmd itself would still change the text. */
export function cmdTextCommands(words: readonly string[]): string[][] | undefined {
  if (words.some((word) => /[%^]/u.test(word))) return undefined;
  const commands = readCmdWords(words);
  if (commands.some(({ unclear }) => unclear)) return undefined;
  return commands.map(({ name, args, targets }) => [name, ...[...args, ...targets].flatMap((word) => word.split(/[\s<>,;=+&|()]+/u))].filter(Boolean)).filter((command) => command.length > 0);
}

/**
 * Whether the command that `source` holds may itself give a `%name%` in the words its value. cmd puts the values in before it looks for commands, so a `set` of the same text
 * comes too late, unless a second cmd reads the words once more. With `/v:on` the same goes for `!name!`.
 */
function setsNamedValue(words: readonly string[], source: string): boolean {
  const text = words.join(" ");
  const names = Array.from(text.matchAll(/v:on/iu.test(source) ? /%([^%]+)(?=%)|!([^!\s]+)(?=!)/giu : /%([^%]+)(?=%)/gu), ([, name, late]) => (name ?? late ?? "").replace(/:.*$/su, "").trim()).filter(Boolean);
  // `%CD%` takes the name of the folder that the command went to.
  const entersNamed = names.some((name) => /^cd$/iu.test(name)) && /\b(?:cd|chdir|pushd|sl|(?:set|push)-location)\b/iu.test(source.replaceAll(text, " "))
    && (source.replaceAll(text, " ").match(/"[^"]*"|'[^']*'/gu) ?? []).some((quoted) => /[&|]/u.test(quoted));
  if (entersNamed) return true;
  const setHere = /\bset\b/iu.test(text) && /\b(?:call|start|cmd|for)\b|(?<!\|)\|(?!\|)/iu.test(text);
  if (names.length === 0 || !setHere && !/env/iu.test(source)) return false;
  if (/env:\{?["']?\$|environmentvariable\W*\(\s*[^'"\s]/iu.test(source)) return true;
  const other = names.reduce((left, name) => left.replaceAll(`%${name}%`, " ").replaceAll(`!${name}!`, " "), source).toLowerCase();
  return names.some((name) => other.split(/[^\w()-]+/u).includes(name.toLowerCase()));
}

/** For the deny rules: the programs that cmd starts, each with its arguments. `exact` is false where another program may start. */
export function cmdTextPrograms(words: readonly string[], source = ""): { commands: string[][]; exact: boolean } {
  const commands = readCmdWords(words);
  return {
    commands: commands.filter(({ name }) => name !== "").map(({ name, args }) => [name, ...CMD_BUILTIN.test(name) ? args.flatMap((word) => word.split(/[,;=]+/u)).filter(Boolean) : args]),
    exact: !commands.some(({ unclear }) => unclear) && !setsNamedValue(words, source),
  };
}

/**
 * For a reader of PowerShell or Bash text: the same text without what cmd skips in front of a name, the quotes around a plain one, the `)` that closes a group and the `/d`
 * of `cd /d`; for Bash also without cmd's `set`.
 */
export function bareCmdText(text: string, bash = false): string {
  const edits: CmdEdit[] = [];
  readCmdText(text, edits);
  return edits.filter(([, , , onlyBash]) => bash || !onlyBash).sort(([left], [right]) => right - left).reduce((changed, [at, end, by]) => changed.slice(0, at) + by + changed.slice(end), text).trim();
}
