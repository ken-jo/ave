import { isAbsolute, sep } from "node:path";
import { SHELL_BUILTINS } from "../../shared/shell-command-names.js";
import { expandShellTildePaths } from "../../shared/home-tilde.js";
import { staticShellWord, type ShellCommand, type ShellStatement } from "../../shared/shell-analysis.js";
import { commandLeaf } from "../../shared/shell-effective-command.js";
import { resolveShellFilesystemPath } from "../../shared/shell-filesystem-path.js";
import { isReadOnlyShellLeaf, selectsExecutionTarget } from "../reviewer/host-risk-inspector.js";
import { createPermissionPathEvidence, createProjectMembership, protectedControlEntryFor, type PermissionPathEvidence } from "../sensitive-paths.js";
import { ENVIRONMENT_SELECTORS } from "./git-readonly-argv.js";
import { canonicalPowerShellName } from "./powershell-command-policy.js";
import { proveStaticArgv } from "./shell-argument-grammar.js";
import { isDestructiveShellArgv, noReusableRuleReason, programName, SHELLS, WRAPPER_SET } from "./shell-prefix-values.js";

/** Where a program takes code from its own arguments. A letter counts inside a cluster and with the code attached. */
interface CodeOptions {
  code: string;
  long?: readonly string[];
  /** Letters that own the rest of the word, or the next one. */
  valued?: string;
  /** Letters known to stand alone. After any other option the next word may be its value, so it does not end the options. */
  flags?: string;
  /** Letter that names the program itself; the program's own arguments follow. */
  names?: string;
}

const PYTHON: CodeOptions = { code: "c", valued: "WXQ", flags: "bBdEhiIOPqRsSuvVx?", names: "m" };
const NODE: CodeOptions = { code: "ep", long: ["eval", "print"], valued: "rC", flags: "cihv" };
const PERL: CodeOptions = { code: "eE", valued: "IMmr", flags: "acnpsStTuUwWXl0123456789" };
const SHELL: CodeOptions = { code: "ce", long: ["command", "encodedcommand"] };
const OTHER: CodeOptions = { code: "ceE", long: ["eval", "command", "execute", "print", "expression"] };
const NO_CODE: CodeOptions = { code: "" };
const CODE_OPTIONS: ReadonlyMap<string, CodeOptions> = new Map([
  ...["python", "python2", "python3", "pypy", "pypy3", "ipython", "py", "pythonw"].map(name => [name, PYTHON] as const),
  ...["node", "nodejs", "tsx", "ts-node", "bun"].map(name => [name, NODE] as const),
  ...["perl", "ruby"].map(name => [name, PERL] as const),
  ["php", { code: "rBRE", valued: "dcfFzSt", flags: "aCehilmnqsvw" }],
  // Their first operand is the program. The owner's rule treats it as an argument (2026-12-31).
  ...["awk", "gawk", "mawk", "nawk"].map(name => [name, NO_CODE] as const),
  ...["deno", "zx", "qjs", "irb", "lua", "luajit", "osascript", "rscript", "r", "julia", "tclsh", "wish", "expect", "jshell", "groovy",
    "scala", "racket", "guile", "elixir", "erl", "escript", "runghc", "swift", "sqlite3", "psql", "mysql", "dc", "gdb", "lldb"].map(name => [name, OTHER] as const),
  ...SHELLS.map(name => [name, SHELL] as const),
]);
const PACKAGE_CALL: CodeOptions = { code: "c", long: ["call"], valued: "p", flags: "qy" };
const URL_WORD = /^(?!file:)[a-z][a-z\d+.-]+:\/\//iu;

/** The program's name without a Windows script extension or a package version: `npx.cmd` and `npm@latest` start what `npx` and `npm` start. */
function plainName(word: string): string {
  // A script named by its path keeps its extension: `./scripts/install.ps1` is not `install`. One outside the project asks for its path.
  const own = /[\\/]/u.test(word) && !/(?:^|[\\/])node_modules[\\/]/iu.test(word);
  const unversioned = word.replace(/(?<=[^\\/])@[^\\/]*$/u, "");
  const program = own ? unversioned : unversioned.replace(/\.(?:cmd|bat|ps1|com)$/iu, "");
  // `programName` reads `bunx` as a version of `bun`; it is a runner of its own.
  return /(?:^|[\\/])bunx(?:\.exe)?$/iu.test(program) ? "bunx" : programName(program);
}

const RUNS_NEXT_WORD = new Set(["npx", "pnpx", "bunx", "uvx", "corepack"]);
// They start an installed program by its bare name, but one of the project's scripts comes first.
const RUNS_BARE_NAME = new Set(["yarn", "pnpm", "bun"]);
const RUNS_MODULE = new Set(["python", "python2", "python3", "py", "pypy", "pypy3"]);
const RUNS_AFTER_VERB: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ...["npm", "pnpm", "yarn", "bun"].map(name => [name, ["exec", "x", "dlx"]] as const),
  ...["uv", "poetry", "pipenv", "pdm", "pipx"].map(name => [name, ["run"]] as const),
  ["bundle", ["exec"]],
]);
// Words of the package managers themselves and usual script names, which also name a program that edits files.
const MANAGER_WORDS = new Set(["install", "unlink", "rm", "env", "exec"]);
const SCRIPT_NAMES = new Set(["install", "format"]);
const RUNNER_FLAGS = new Set(["-y", "--yes", "-q", "--quiet", "--no-install", "--silent", "--frozen", "--locked", "--offline", "--isolated"]);

/** A chain with more starts than this is not read to its end, and asks. */
const MAX_STARTS = 8;

/** Where the word after `from` may be: behind the options. The word after an unknown option may be its value, so both count. */
function wordsAfterOptions(argv: readonly string[], from: number): number[] {
  const found: number[] = [];
  for (let index = from, mayBeValue = false; index < argv.length; index += 1) {
    const word = argv[index] ?? "";
    if (word.startsWith("-")) { mayBeValue = word !== "--" && !word.includes("=") && !RUNNER_FLAGS.has(word); continue; }
    found.push(index);
    if (!mayBeValue) break;
    mayBeValue = false;
  }
  return found;
}

/** The places in `argv` where the runner at `start` starts another program. */
function startsOf(argv: readonly string[], start: number): number[] {
  const name = plainName(argv[start] ?? "");
  const after = (verbs: readonly string[]) => argv.flatMap((word, at) => at > start && verbs.includes(word) ? wordsAfterOptions(argv, at + 1) : []);
  // With nothing behind it, a bare name is one of the project's scripts.
  const program = (index: number, own: ReadonlySet<string>) => !SCRIPT_NAMES.has(argv[index] ?? "") && !own.has(argv[index] ?? "") && argv.slice(index + 1).some(word => !word.startsWith("-"));
  if (name === "corepack") return wordsAfterOptions(argv, start + 1).filter(index => !MANAGER_WORDS.has(argv[index] ?? ""));
  if (RUNS_NEXT_WORD.has(name)) return wordsAfterOptions(argv, start + 1);
  if (RUNS_MODULE.has(name)) {
    const module = argv.indexOf("-m", start + 1);
    // Behind a script's name, `-m` belongs to the script.
    return module > 0 && wordsAfterOptions(argv, start + 1).includes(module + 1) ? [module + 1] : [];
  }
  const verbs = RUNS_AFTER_VERB.get(name);
  if (verbs === undefined) return [];
  if (!RUNS_BARE_NAME.has(name)) return after(verbs);
  return [...after(verbs), ...after(["run"]).filter(index => program(index, new Set())), ...wordsAfterOptions(argv, start + 1).filter(index => program(index, MANAGER_WORDS))];
}

/** The command and, behind each runner in it, the command that it starts, every one under its plain name. */
function startedCommands(argv: readonly string[]): string[][] {
  // `-mpipx` is `-m pipx`.
  const words = argv.some(word => RUNS_MODULE.has(plainName(word))) ? argv.flatMap(word => /^-m\w/u.test(word) ? ["-m", word.slice(2)] : [word]) : argv;
  const starts = new Set([0]);
  for (const start of starts) {
    if (starts.size > MAX_STARTS) break;
    for (const next of startsOf(words, start)) starts.add(next);
  }
  return [...starts].map(start => [plainName(words[start] ?? ""), ...words.slice(start + 1)]);
}

/** Whether these arguments hold code, name code elsewhere on the network, or leave the code to standard input. `places` takes the place of the first code. */
function readsCode(words: readonly string[], options: CodeOptions, stdin: boolean, places: number[] = []): boolean {
  let mayBeValue = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (word === "-") return options.code !== "";
    if (word === "--") return stdin && index + 1 === words.length;
    if (!word.startsWith("-")) {
      if (word === "eval") places.push(index + 1);
      if (word === "eval" || URL_WORD.test(word)) return true;
      if (mayBeValue || word === "run") { mayBeValue = false; continue; }
      return false;
    }
    mayBeValue = false;
    if (word.startsWith("--")) {
      const [name = ""] = word.slice(2).split("=", 1);
      if (options.long?.includes(name.toLowerCase())) { places.push(word.includes("=") ? index : index + 1); return true; }
      mayBeValue = !word.includes("=");
      continue;
    }
    for (let at = 1; at < word.length; at += 1) {
      const letter = word[at] ?? "";
      if (options.code.includes(letter)) {
        const rest = [...word.slice(at + 1)];
        // Behind a letter not known to stand alone it may be that letter's value: `ruby -Ke` names a character set.
        if (!mayBeValue) places.push(rest.length > 0 && !rest.every(next => options.code.includes(next)) ? index : index + 1);
        return true;
      }
      if (options.names?.includes(letter)) return false;
      if (options.valued?.includes(letter)) { if (at + 1 === word.length) index += 1; break; }
      if (!options.flags?.includes(letter)) mayBeValue = true;
    }
  }
  return stdin && options.code !== "";
}

/** The places in `argv` that hold code for an interpreter, or for one a runner starts. Where an option or a script's own argument could stand instead, none. */
export function codeArgumentPlaces(argv: readonly string[]): number[] {
  const found: number[] = [];
  const starts = new Set([0]);
  for (const start of starts) {
    if (starts.size > MAX_STARTS) return [];
    for (const next of startsOf(argv, start)) starts.add(next);
    const name = plainName(argv[start] ?? "");
    const options = CODE_OPTIONS.get(name);
    if (options === undefined || options === SHELL) continue;
    for (let from = start + 1; from < argv.length;) {
      const places: number[] = [];
      const words = argv.slice(from);
      if (!readsCode(words, options, false, places) || places[0] === undefined) break;
      let place = places[0];
      const before = words.slice(0, place);
      // PowerShell hands over everything behind `--%` as one word, operands included.
      if (argv.slice(0, from + place).includes("--%")) break;
      if (options === OTHER) {
        // The letters of this group also name files: `deno run -c deno.json`, `gdb -e program`.
        if (name !== "deno" || before[0] !== "eval") break;
        while (/^(?:-p|--print|--[a-z-]+=.*)$/u.test(words[place] ?? "")) place += 1;
      } else if (before.some((word, index) => !word.startsWith("-") && !(options.valued ?? "").includes(/^-[a-z]*([a-z])$/iu.exec(before[index - 1] ?? "")?.[1] ?? " "))) break;
      if (place >= words.length) break;
      found.push(from + place);
      from += place + 1;
    }
  }
  return found;
}

/** Whether code names a protected or secret file. */
export function codeNamesKeptFile(code: string, folder: string, project: string): boolean {
  const evidenceFor = createPermissionPathEvidence(project);
  return filesNamedIn(code).some(word => {
    const path = isAbsolute(word) ? word : `${folder}/${word}`;
    const { secret, protectedControl } = evidenceFor({ lexical: path, canonical: path, runtimePath: path, effect: "read" });
    return secret !== null || !!protectedControl || protectedControlEntryFor(path) !== undefined;
  });
}

/** Code Ave cannot read: given in the arguments, or taken from standard input, by the program or by one it is told to start. */
function runsUnreadCode(argv: readonly string[], stdin: boolean): boolean {
  const [head = "", ...args] = argv;
  const name = plainName(head);
  const own = args.slice(0, args.includes("--") ? args.indexOf("--") : undefined);
  if (["npx", "pnpx", "bunx"].includes(name) && readsCode(own, PACKAGE_CALL, false)) return true;
  if (["npm", "pnpm", "yarn", "bun"].includes(name) && own.some(word => ["exec", "x", "dlx"].includes(word)) &&
      own.some(word => /^(?:-[a-z]*c|--call(?:=|$))/u.test(word))) return true;
  if (stdin && args.some((word, index) => /^(?:-f|--(?:make)?file=)-$/u.test(word) || word === "-" && /^(?:-f|--(?:make)?file)$/u.test(args[index - 1] ?? ""))) return true;
  return argv.some((word, index) => {
    const options = CODE_OPTIONS.get(plainName(word));
    return options !== undefined && readsCode(argv.slice(index + 1), options, stdin);
  });
}

/** Sends a package out under the owner's name; the person answers for each one. */
function publishes(argv: readonly string[]): boolean {
  const [head = "", ...args] = argv;
  const name = plainName(head);
  return args.includes("publish") || name === "npm" && args.some(word => word.length > 2 && "publish".startsWith(word))
    || args.includes("upload") && argv.some(word => plainName(word) === "twine") || ["gem", "nuget", "dotnet"].includes(name) && args.includes("push");
}

// They hand the work to an engine outside this shell's isolation.
const CONTAINER_PROGRAMS = new Set(["docker", "docker-compose", "podman", "nerdctl"]);

const DESTROYS_FILES = new Set(["truncate", "unlink", "shred", "dd"]);

/** An unknown program that still asks: isolation does not answer for what it does, or Ave cannot tell what code it runs. */
function unknownProgramAsks(argv: readonly string[], stdin: boolean): boolean {
  const commands = startedCommands(argv);
  return commands.length > MAX_STARTS || commands.some((started, index) => {
    const [name = ""] = started;
    // Rules do not look behind a package runner, so what has rules or a question of its own asks there too.
    return index > 0 && (name === "git" || WRAPPER_SET.has(name) || SHELLS.includes(name)) || CONTAINER_PROGRAMS.has(name) || DESTROYS_FILES.has(name)
      || publishes(started) || runsUnreadCode(started, stdin);
  });
}

type WorkDialect = "bash" | "powershell";
interface WorkCommand {
  kind: "command";
  argv: readonly string[];
  /** Ave has no grammar for the program, so each argument may name a path. */
  unknown: boolean;
  /** The folder a `cd` names. */
  enters?: string;
  /** The words are only printed. */
  prints?: true;
  /** Redirect targets and assigned values. */
  targets: readonly string[];
  values: readonly string[];
}
/** A command whose every part Ave read and none of which asks by itself, apart from where its paths lead. */
export type WorkPlan = WorkCommand
  | { kind: "sequence"; parts: readonly WorkPlan[] }
  | { kind: "pipeline"; parts: readonly WorkPlan[] }
  | { kind: "and" | "or"; left: WorkPlan; right: WorkPlan };

// Names that decide which program starts, what it loads first, or where its connections go.
const STARTUP_VARIABLE = /^(?:PATH|PATHEXT|COMSPEC|SHELL|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PWD|PSMODULEPATH|BASH_.*|.*_PROXY|(?:GNU)?MAKEFLAGS|MAKEFILES|NPM_CONFIG_.*|(?:JAVA_TOOL|_JAVA|JDK_JAVA)_OPTIONS|RUSTC.*|CARGO_(?:HOME|BUILD_RUSTC.*|TARGET_.*_(?:RUNNER|LINKER))|RUSTFLAGS|GOFLAGS|CLASSPATH|CC|CXX|EDITOR|VISUAL|BROWSER|.*_OPTS|DOTNET_STARTUP_HOOKS)$/i;

// Keywords, and the built-in functions and aliases of Windows PowerShell 5.1 that have no policy: the shell's own commands, no programs.
const POWERSHELL_OWN_NAMES = new Set(("begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for function if in param process return switch throw trap try until using while workflow "
  + "cd.. help more oss pause prompt tabexpansion tabexpansion2 "
  + "asnp cfs clear clhy clp cls cnsn compare cpp cvpa dbp diff dnsn ebp exsn gal gbp gcm gcs gdr ghy gjb gl gm gmo gps gsn gsnp gsv gu gwmi h history ihy ipmo ipsn ise iwmi kill man mount mp "
  + "ndr nmo npssc ogv oh ps pwd r rbp rcjb rcsn rdr rjb rmo rnp rp rsn rsnp rujb rvpa rwmi sasv sbp shcm sleep spjb spps spsv sujb swmi trcm wjb").split(" "));

function commandName([head = ""]: readonly string[], dialect: WorkDialect): string {
  return dialect === "bash" ? head : canonicalPowerShellName(head);
}

function isTransfer(argv: readonly string[], dialect: WorkDialect): boolean {
  const name = commandName(argv, dialect);
  return ["cp", "mv"].includes(name) || dialect === "powershell" && ["copy-item", "move-item"].includes(name);
}

/** Two or more plain operands after at most one of `-n` and `-f`: nothing deleted, linked or copied by an option. */
export function isPlainTransfer(argv: readonly string[], dialect: WorkDialect): boolean {
  if (!isTransfer(argv, dialect)) return false;
  let operands = argv.slice(1);
  if (["-n", "-f"].includes(operands[0] ?? "")) operands = operands.slice(1);
  if (operands[0] === "--") operands = operands.slice(1);
  return operands.length >= 2 && operands.every(word => word !== "" && !/^[-~]/u.test(word));
}

function namesUnknownProgram(argv: readonly string[], dialect: WorkDialect): boolean {
  const [head = "", ...args] = argv;
  const name = plainName(head);
  if (!/^[\w.@]/u.test(head) && !isAbsolute(head) || SHELL_BUILTINS.has(name) || WRAPPER_SET.has(name) || SHELLS.includes(name) || name === "git") return false;
  if (name === "find" && args.some(word => /^-(?:exec|ok|delete|fprint|fls)/u.test(word))) return false;
  if (dialect === "bash") return true;
  // Windows PowerShell passes an inner quote on unescaped, so the program may read other words than these.
  if (args.some(word => word === "--%" || word.includes('"'))) return false;
  if (/[\\/]/u.test(head)) return /^\.{1,2}[\\/]|^[a-z]:[\\/]|^[^\\]*\//iu.test(head);
  // A bare name with a hyphen may be a cmdlet, and a drive name changes the folder.
  return !head.endsWith(":") && !(head.includes("-") && !/\.(?:exe|cmd|bat|com|ps1)$/iu.test(head)) && !POWERSHELL_OWN_NAMES.has(head.toLowerCase());
}

/** The forms that ask for each call everywhere else keep their question here, also behind a package runner. */
function losesWork(argv: readonly string[]): boolean {
  return startedCommands(argv).some(started => isDestructiveShellArgv(started) || noReusableRuleReason(started) !== null);
}

export function planWorkCommand(
  argv: readonly string[], raw: readonly string[], dialect: WorkDialect, stdin: boolean,
  targets: readonly string[] = [], assignments: readonly (readonly [name: string, value: string])[] = [], reads = false,
): WorkCommand | undefined {
  if (assignments.some(([name, value]) => STARTUP_VARIABLE.test(name) || ENVIRONMENT_SELECTORS.test(name) || selectsExecutionTarget(`${name}=${value}`))) return undefined;
  const command: WorkCommand = { kind: "command", argv, unknown: false, targets, values: assignments.map(([, value]) => value) };
  if (argv.length === 0) return command;
  if (losesWork(argv) && !isPlainTransfer(argv, dialect)) return undefined;
  const proof = proveStaticArgv(argv, dialect, raw);
  if (proof.kind === "static-complete") {
    const name = commandName(argv, dialect);
    if (name === "remove-item") return undefined;
    if (name !== "cd" && name !== "set-location") return { ...command, ...(proof.dataOnly ? { prints: true as const } : {}) };
    const folder = argv[1];
    return argv.length === 2 && folder !== undefined && !folder.startsWith("-") ? { ...command, enters: folder } : undefined;
  }
  if (reads) return command;
  return proof.kind === "unproven" && proof.unregisteredProgram && namesUnknownProgram(argv, dialect) && !unknownProgramAsks(argv, stdin)
    ? { ...command, unknown: true } : undefined;
}

function planBashCommand(command: ShellCommand, piped: boolean): WorkCommand | undefined {
  const argv = command.words.map(staticShellWord);
  if (command.testForm || !argv.every((word): word is string => word !== undefined)) return undefined;
  // The owner keeps the question for a transfer that names its files by a pattern; `{a,b}` reads as separate words here.
  if (argv.length > 0 && isTransfer(argv, "bash") && command.source.raw.includes("{")) return undefined;
  const assignments: [string, string][] = [];
  for (const { name, value, elements, append } of command.assignments) {
    const text = staticShellWord(value);
    if (text === undefined || elements || append) return undefined;
    assignments.push([name, text]);
  }
  const targets: string[] = [];
  let stdin = piped;
  for (const { effect, target, data, descriptor } of command.redirects) {
    if (effect === "read") stdin = true;
    if (data && staticShellWord(data) === undefined) return undefined;
    if (!target || descriptor) continue;
    const text = staticShellWord(target);
    if (text === undefined) return undefined;
    targets.push(text);
  }
  // A read this shell runs without a card alone (`tail -20`), though its options have no grammar here.
  const reads = isReadOnlyShellLeaf(commandLeaf(command), { ignoreRedirects: true });
  return planWorkCommand(argv, command.words.map(word => word.source.raw), "bash", stdin, targets, assignments, reads);
}

/** Undefined when any part asks by itself or was not read. Subshells, loops, background starts and functions are not planned. */
export function planBashWork(statement: ShellStatement, piped = false): WorkPlan | undefined {
  switch (statement.kind) {
    case "command": return planBashCommand(statement, piped);
    case "sequence": case "pipeline": {
      const parts = statement.statements.map((part, index) => planBashWork(part, piped || statement.kind === "pipeline" && index > 0));
      return parts.every((part): part is WorkPlan => part !== undefined) ? { kind: statement.kind, parts } : undefined;
    }
    case "and": case "or": {
      const left = planBashWork(statement.left, piped), right = left && planBashWork(statement.right, piped);
      return left && right ? { kind: statement.kind, left, right } : undefined;
    }
    default: return undefined;
  }
}

/** Every command of the plan passes `test`. */
function every(plan: WorkPlan, test: (command: WorkCommand) => boolean): boolean {
  if (plan.kind === "command") return test(plan);
  return "parts" in plan ? plan.parts.every(part => every(part, test)) : every(plan.left, test) && every(plan.right, test);
}

/** Beyond unknown programs and transfers the plan only reads, prints or changes folder. */
export function onlyRunsAndTransfers(plan: WorkPlan, dialect: WorkDialect): boolean {
  return every(plan, command => {
    if (command.targets.some(target => target !== "/dev/null")) return false;
    if (command.unknown || command.enters !== undefined || command.argv.length === 0 || isTransfer(command.argv, dialect)) return true;
    const proof = proveStaticArgv(command.argv, dialect);
    return proof.kind !== "static-complete" || !proof.changesState;
  });
}

export function hasTransfer(plan: WorkPlan, dialect: WorkDialect): boolean {
  return !every(plan, command => command.unknown || command.argv.length === 0 || !isTransfer(command.argv, dialect));
}

/** An operand inside the project that is neither secret nor protected, by every spelling it resolved to. */
export function isPlainProjectPath(path: PermissionPathEvidence, contains: (path: string) => boolean): boolean {
  return path.secret === null && !path.protectedControl && !path.projectEscape &&
    [path.lexical, path.canonical, path.runtimePath ?? path.canonical].every(spelling =>
      contains(spelling) && protectedControlEntryFor(spelling) === undefined);
}

/** Every place in an argument where a path may start: after `=`, `:`, `,`, `;`, `@` or `file:`. The command's own path reading covers option letters. Web addresses hold none. */
function possiblePaths(word: string): string[] {
  let text = word.replace(/file:(?:\/\/(?:localhost(?=\/))?)?/giu, "=").replace(/(^|[=,;@])[a-z][a-z\d+.-]+:\/\/[^\s,;]*/giu, "$1");
  const whole = text === word ? [word] : [];
  if (text.includes("%") && /file:/iu.test(word)) { try { text = decodeURIComponent(text); } catch { return ["~"]; } }
  const paths = [...whole, text.slice(text.indexOf("=") + 1), ...text.split(/[=,;@]|(?<!(?:^|[=,;@:])[a-z]):|:(?![\\/])/iu)];
  return paths.filter(path => path !== "" && path !== "/dev/null");
}

/** The words of code that read as a file name: with a folder, a leading dot or an opening quote. `item.key` is none. */
function filesNamedIn(code: string): string[] {
  return [...code.matchAll(/([)\]]?)(["'`]?)([\w.~/\\@+-]+)/gu)]
    .filter(([, before, quote, word = ""]) => quote || /[\\/]/u.test(word) || /^[.~]/u.test(word) && !before)
    .flatMap(([, , , word = ""]) => expandShellTildePaths(word));
}

/**
 * Whether no operand of the plan can lead outside the project or to a protected or secret file. A `cd` that may have failed
 * leaves two folders to judge the later operands from.
 */
export function workStaysInProject(plan: WorkPlan, start: string, project: string, dialect: WorkDialect): boolean {
  const contains = createProjectMembership(project);
  const evidenceFor = createPermissionPathEvidence(project);
  const locate = (word: string, folder: string, effect: "read" | "write" = "read"): string | undefined => {
    // `C:name` is relative to a folder of that drive nobody knows here.
    if (word.startsWith("~") || sep === "\\" && /^[a-z]:[^\\/]/iu.test(word)) return undefined;
    let canonical: string;
    try { canonical = resolveShellFilesystemPath(word, folder, { dialect }); } catch { return undefined; }
    const lexical = isAbsolute(word) ? word : `${folder}/${word}`;
    return isPlainProjectPath(evidenceFor({ lexical, canonical, runtimePath: canonical, effect }), contains) ? canonical : undefined;
  };
  interface After { done: readonly string[]; any: readonly string[] }
  const union = (left: readonly string[], right: readonly string[]) => [...new Set([...left, ...right])];
  const command = ({ argv, unknown, enters, prints, targets, values }: WorkCommand, folders: readonly string[]): After | undefined => {
    const [head = "", ...args] = argv;
    // The command's own path reading judged a known command from one folder; judge it again where there may be another.
    const words = unknown ? [...(/[\\/]/u.test(head) ? [head] : []), ...args] : prints || enters !== undefined || folders.length === 1 ? [] : args;
    const stays = folders.every(folder => [...words, ...values].every(word => possiblePaths(word).every(path => locate(path, folder) !== undefined))
      && targets.every(target => target === "/dev/null" || locate(target, folder, "write") !== undefined));
    if (!stays) return undefined;
    if (enters === undefined) return { done: folders, any: folders };
    const entered = folders.map(folder => locate(enters, folder));
    if (!entered.every((folder): folder is string => folder !== undefined)) return undefined;
    return { done: [...new Set(entered)], any: union(folders, entered) };
  };
  const visit = (node: WorkPlan, folders: readonly string[]): After | undefined => {
    if (node.kind === "command") return command(node, folders);
    if (node.kind === "pipeline") return node.parts.every(part => visit(part, folders) !== undefined) ? { done: folders, any: folders } : undefined;
    if (node.kind === "sequence") {
      let after: After = { done: folders, any: folders };
      for (const part of node.parts) {
        const next = visit(part, after.any);
        if (next === undefined || next.any.length > 8) return undefined;
        after = next;
      }
      return after;
    }
    const left = visit(node.left, folders);
    const right = left && visit(node.right, node.kind === "and" ? left.done : left.any);
    return left && right && { done: node.kind === "and" ? right.done : union(left.done, right.done), any: union(left.any, right.any) };
  };
  return contains(start) && visit(plan, [start]) !== undefined;
}
