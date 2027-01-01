import { statSync } from "node:fs";
import { basename, isAbsolute, sep } from "node:path";
import { SHELL_BUILTINS } from "../../shared/shell-command-names.js";
import { expandShellTildePaths } from "../../shared/home-tilde.js";
import { analyzeShell, staticShellWord, type ShellCommand, type ShellRedirect, type ShellStatement } from "../../shared/shell-analysis.js";
import { commandLeaf } from "../../shared/shell-effective-command.js";
import { resolveShellFilesystemPath } from "../../shared/shell-filesystem-path.js";
import { LANGUAGE_PROGRAMS, literalShellBodies } from "../../shared/shell-literal-bodies.js";
import { isReadOnlyShellLeaf, selectsExecutionTarget } from "../reviewer/host-risk-inspector.js";
import { createPermissionPathEvidence, createProjectMembership, protectedControlEntryFor } from "../sensitive-paths.js";
import { isPlainProjectPath } from "../touches.js";
import { ENVIRONMENT_SELECTORS } from "./git-readonly-argv.js";
import { canonicalPowerShellName } from "./powershell-command-policy.js";
import { proveStaticArgv } from "./shell-argument-grammar.js";
import { hasWrapperGrammar, stripGlobalOptions, wrapperCommand } from "./shell-prefix-policy.js";
import { changesServer, isDestructiveShellArgv, noReusableRuleReason, programName, SHELLS, WRAPPER_SET } from "./shell-prefix-values.js";

/** Where a program takes code from its own arguments. A letter counts inside a cluster and with the code attached. */
interface CodeOptions {
  code: string;
  /** The only code letters that may stand together with their code in the next word; empty: the first one always owns the rest of its word. Unset: any may. */
  joined?: string;
  long?: readonly string[];
  /** Letters that own the rest of the word, or the next one. */
  valued?: string;
  /** Letters known to stand alone. After any other option the next word may be its value, so it does not end the options. */
  flags?: string;
  /** Letter that names the program itself; the program's own arguments follow. */
  names?: string;
  /** Its code is shell text, or statements for a server: each one keeps its question. */
  asks?: true;
}

const PYTHON: CodeOptions = { code: "c", joined: "", valued: "WXQ", flags: "bBdEhiIOPqRsSuvVx?", names: "m" };
const NODE: CodeOptions = { code: "ep", joined: "pe", long: ["eval", "print"], valued: "rC", flags: "cihv" };
const PERL: CodeOptions = { code: "eE", joined: "", valued: "IMmr", flags: "acnpsStTuUwWXl0123456789" };
const SHELL: CodeOptions = { code: "ce", long: ["command", "encodedcommand"], asks: true };
const OTHER: CodeOptions = { code: "ceE", long: ["eval", "command", "execute", "print", "expression"] };
const SERVER: CodeOptions = { ...OTHER, asks: true };
const NO_CODE: CodeOptions = { code: "" };
const CODE_OPTIONS: ReadonlyMap<string, CodeOptions> = new Map([
  ...["python", "python2", "python3", "pypy", "pypy3", "ipython", "py", "pythonw"].map(name => [name, PYTHON] as const),
  ...["node", "nodejs", "tsx", "ts-node", "bun"].map(name => [name, NODE] as const),
  ...["perl", "ruby"].map(name => [name, PERL] as const),
  ["php", { code: "rBRE", joined: "", valued: "dcfFzSt", flags: "aCehilmnqsvw" }],
  // Their first operand is the program. The owner's rule treats it as an argument (2026-12-31).
  ...["awk", "gawk", "mawk", "nawk"].map(name => [name, NO_CODE] as const),
  ...["deno", "zx", "qjs", "irb", "lua", "luajit", "osascript", "rscript", "r", "julia", "tclsh", "wish", "expect", "jshell", "groovy",
    "scala", "racket", "guile", "elixir", "erl", "escript", "runghc", "swift", "sqlite3", "dc", "gdb", "lldb"].map(name => [name, OTHER] as const),
  ...["psql", "mysql"].map(name => [name, SERVER] as const),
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

/** Their value is a package or a version, no command. */
const PACKAGE_OPTIONS = new Set(["-p", "--package", "--with", "--from", "--spec", "--python"]);

/** A chain with more starts than this is not read to its end, and asks. */
const MAX_STARTS = 8;

// `arch` starts a program here, `ssh` and `docker exec` start one in another place.
const CARRIERS = new Set(["arch", "ssh", "docker"]);

function carriesCommand(name: string): boolean {
  return WRAPPER_SET.has(name) || SHELLS.includes(name) || CARRIERS.has(name);
}

/** The first place behind the options. `letters`, `names`: the options that take a value. */
function placeBehindOptions(argv: readonly string[], from: number, letters: string, names: readonly string[] = []): number {
  let index = from;
  for (let word = argv[index]; word?.startsWith("-") && word !== "--"; word = argv[index]) {
    const at = word.startsWith("--") ? -1 : [...word].findIndex((letter, place) => place > 0 && letters.includes(letter));
    index += names.includes(word) || at > 0 && at === word.length - 1 ? 2 : 1;
  }
  return argv[index] === "--" ? index + 1 : index;
}

/** The command that `ssh` hands to the shell of the other computer, behind the name of the host. */
function remoteText(args: readonly string[]): string {
  return args.slice(placeBehindOptions(args, 0, "BbcDEeFIiJLlmOoPpQRSWw") + 1).join(" ");
}

/** Where the word after `from` may be: behind the options. The word after an unknown option may be its value, so both count. */
function wordsAfterOptions(argv: readonly string[], from: number, skipped?: RegExp, valued?: ReadonlySet<string>): number[] {
  const found: number[] = [];
  for (let index = from, mayBeValue = false; index < argv.length; index += 1) {
    const word = argv[index] ?? "";
    if (valued?.has(word)) { index += 1; continue; }
    if (word.startsWith("-")) { mayBeValue = word !== "--" && !word.includes("=") && !RUNNER_FLAGS.has(word); continue; }
    if (skipped?.test(word)) continue;
    found.push(index);
    if (!mayBeValue) break;
    mayBeValue = false;
  }
  return found;
}

/** The places in `argv` where the runner at `start` starts another program. */
function startsOf(argv: readonly string[], start: number): number[] {
  const name = plainName(argv[start] ?? "");
  const after = (verbs: readonly string[]) => argv.flatMap((word, at) => at > start && verbs.includes(word) ? wordsAfterOptions(argv, at + 1, undefined, PACKAGE_OPTIONS) : []);
  // With nothing behind it, a bare name is one of the project's scripts.
  const program = (index: number, own: ReadonlySet<string>) => !SCRIPT_NAMES.has(argv[index] ?? "") && !own.has(argv[index] ?? "") && argv.slice(index + 1).some(word => !word.startsWith("-"));
  if (name === "corepack") return wordsAfterOptions(argv, start + 1).filter(index => !MANAGER_WORDS.has(argv[index] ?? ""));
  if (RUNS_NEXT_WORD.has(name)) return wordsAfterOptions(argv, start + 1, undefined, PACKAGE_OPTIONS);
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

const NO_COMMAND = /^(?:[\d.]+[smhd]?$|\w+=|\/{1,2}[A-Za-z]$)/u;

function leavesItsWords(text: Input | "none"): boolean {
  return text === undefined || typeof text === "object" && !text.text.includes("$");
}

/** The place of the command behind a wrapper such as `timeout` or `env`, or behind `find -exec`. */
function wrappedStarts(argv: readonly string[], start: number, parameters: Set<number>): number[] {
  const name = plainName(argv[start] ?? "");
  if (name === "find") return argv.flatMap((word, at) => at > start && /^-(?:exec|ok)(?:dir)?$/u.test(word) ? [at + 1] : []);
  // `command -v git` only looks the program up.
  if (name === "command" && /^-p?[vV]/u.test(argv[start + 1] ?? "")) return [];
  if (name === "docker") {
    const verb = stripGlobalOptions(argv.slice(start))[1] === "exec" ? argv.indexOf("exec", start + 1) : -1;
    return verb < 0 ? [] : [placeBehindOptions(argv, verb + 1, "euw", ["--env", "--env-file", "--user", "--workdir", "--detach-keys"]) + 1].filter(at => at < argv.length);
  }
  if (name === "arch") return [placeBehindOptions(argv, start + 1, "", ["-arch", "-d", "-e"])].filter(at => at < argv.length);
  // The words behind a script file belong to the script. Those behind a text are its parameters, which it can use only through a `$`.
  if (!carriesCommand(name) || name === "ssh") return [];
  if (SHELLS.includes(name) && !OTHER_SHELLS.has(name)) {
    // Among the parameters of a text no word is surely a script file: `sh -c 'ssh h "$@"' sh rm a`.
    const text = textForShell([name, ...argv.slice(start + 1)], "unread");
    if (!parameters.has(start) && leavesItsWords(text)) return [];
    const found = typeof text === "object" && text.parameters ? text.parameters.length > 0 ? [argv.length - text.parameters.length] : []
      : wordsAfterOptions(argv, start + 1, NO_COMMAND);
    for (const at of found) parameters.add(at);
    return found;
  }
  if (!hasWrapperGrammar(name)) return wordsAfterOptions(argv, start + 1, NO_COMMAND);
  const { index, code, candidateRange } = wrapperCommand(argv, 1, start);
  const found = index < argv.length && code === undefined ? [index] : [];
  // Behind an option that Ave does not know every word may be the command, up to one that starts a command itself.
  for (let at = candidateRange?.from ?? argv.length; at < argv.length; at += 1) {
    const word = plainName(argv[at] ?? "");
    if (!word.startsWith("-") && !found.includes(at)) found.push(at);
    if (carriesCommand(word) || word === "find") break;
  }
  return found;
}

/** The command and, behind each runner in it, the command that it starts, every one under its plain name. With `wrappers`, also the command behind a wrapper. */
function startedCommands(argv: readonly string[], wrappers = false): string[][] {
  // `-mpipx` is `-m pipx`.
  const words = argv.some(word => RUNS_MODULE.has(plainName(word))) ? argv.flatMap(word => /^-m\w/u.test(word) ? ["-m", word.slice(2)] : [word]) : argv;
  const starts = new Set([0]), parameters = new Set<number>();
  for (const start of starts) {
    if (starts.size > MAX_STARTS) break;
    for (const next of [...startsOf(words, start), ...(wrappers ? wrappedStarts(words, start, parameters) : [])]) {
      starts.add(next);
      if (parameters.has(start)) parameters.add(next);
    }
  }
  // `find` ends the command it runs with a `;` or `{} +`.
  const find = words.findIndex((word) => plainName(word) === "find");
  const end = (start: number) => find < 0 || start <= find ? -1 : words.findIndex((word, at) => at > start && (word === ";" || word === "+" && words[at - 1] === "{}"));
  return [...starts].map(start => [plainName(words[start] ?? ""), ...words.slice(start + 1, end(start) < 0 ? undefined : end(start))]);
}

/** Code in the arguments or on standard input counts like a script file (owner decision 2026-12-31). `at`: the words that hold it. */
interface CodeRead { asks: boolean; at: readonly number[]; stdin?: boolean }

/** Where these arguments hold code, and whether that code, or code they name elsewhere on the network, asks. */
function readsCode(words: readonly string[], options: CodeOptions, stdin: boolean): CodeRead {
  const at: number[] = [];
  const found = (asks: boolean): CodeRead => ({ asks, at });
  let mayBeValue = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (word === "-") return { ...found(options.asks === true), stdin: true };
    if (word === "--" && index + 1 < words.length) return found(false);
    if (!word.startsWith("-")) {
      // Behind the code the words are the code's own arguments.
      if (at.length > 0) return found(false);
      if (word === "eval") return { asks: options.asks === true, at: [index + 1] };
      if (URL_WORD.test(word)) return found(true);
      if (mayBeValue || word === "run") { mayBeValue = false; continue; }
      return found(false);
    }
    mayBeValue = false;
    if (word.startsWith("--")) {
      const [name = ""] = word.slice(2).split("=", 1);
      if (options.long?.includes(name.toLowerCase())) {
        if (options.asks) return found(true);
        at.push(word.includes("=") ? index : ++index);
        continue;
      }
      mayBeValue = !word.includes("=");
      continue;
    }
    for (let letterAt = 1; letterAt < word.length; letterAt += 1) {
      const letter = word[letterAt] ?? "";
      if (options.code.includes(letter)) {
        if (options.asks) return found(true);
        const rest = word.slice(letterAt + 1);
        const joined = options.joined === undefined ? [...rest].every(next => options.code.includes(next)) : letter + rest === options.joined;
        at.push(rest === "" || joined ? ++index : index);
        break;
      }
      if (options.names?.includes(letter)) return found(false);
      if (options.valued?.includes(letter)) { if (letterAt + 1 === word.length) index += 1; break; }
      if (!options.flags?.includes(letter)) mayBeValue = true;
    }
  }
  return { ...found(options.asks === true && stdin), stdin: stdin && options.code !== "" && at.length === 0 };
}

/** The place of the shell text that a package runner is given (`npx -c`, `npm exec --call`), and the text, empty where there is none to read. */
function packageCall([name = "", ...args]: readonly string[]): { at: number; text: string } | undefined {
  const own = args.slice(0, args.includes("--") ? args.indexOf("--") : undefined);
  const call = ["npx", "pnpx", "bunx"].includes(name) ? readsCode(own, PACKAGE_CALL, false).at[0]
    : ["npm", "pnpm", "yarn", "bun"].includes(name) && own.some(word => ["exec", "x", "dlx"].includes(word))
      ? own.flatMap((word, index) => /^(?:-[a-z]*c|--call)$/u.test(word) ? [index + 1] : word.startsWith("--call=") ? [index] : [])[0] : undefined;
  return call === undefined ? undefined : { at: call, text: args[call]?.replace(/^(?:--call=|-[a-bd-z]*c)/u, "") ?? "" };
}

/** Shell text or code from the network, for the program or for one it is told to start; the words that hold other code; and the shell text of a package runner. */
function codeRead(argv: readonly string[], stdin: boolean): CodeRead & { shell: readonly string[] } {
  const at: number[] = [], shell: string[] = [];
  for (const started of startedCommands(argv)) {
    const call = packageCall(started);
    if (call === undefined) continue;
    if (call.text === "") return { asks: true, at, shell };
    at.push(argv.length - started.length + 1 + call.at);
    shell.push(call.text);
  }
  let fromStdin = false;
  for (let index = 0; index < argv.length; index += 1) {
    const options = CODE_OPTIONS.get(plainName(argv[index] ?? ""));
    if (!options || at.includes(index)) continue;
    const read = readsCode(argv.slice(index + 1), options, stdin);
    if (read.asks) return { ...read, shell };
    at.push(...read.at.map(word => index + 1 + word));
    fromStdin ||= read.stdin === true;
  }
  return { asks: false, at, shell, stdin: fromStdin };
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
    // The letters of the last group also name files: `deno run -c deno.json`, `gdb -e program`.
    if (options === undefined || options === OTHER && (name !== "deno" || argv[start + 1] !== "eval")) continue;
    const words = argv.slice(start + 1);
    const { at } = readsCode(words, options, false);
    for (const holds of at) {
      let place = holds;
      if (options === OTHER) while (/^(?:-p|--print|--[a-z-]+=.*)$/u.test(words[place] ?? "")) place += 1;
      // PowerShell hands over everything behind `--%` as one word, operands included.
      if (place >= words.length || argv.slice(0, start + 1 + place).includes("--%")) break;
      if (options !== OTHER && words.slice(0, place).some((word, index) => word.startsWith("-") ? codeLetterMayBeValue(word, options)
        : !at.includes(index) && !(options.valued ?? "").includes(/^-[a-z]*([a-z])$/iu.exec(words[index - 1] ?? "")?.[1] ?? " "))
        || words[place]?.startsWith("-") && codeLetterMayBeValue(words[place] ?? "", options)) break;
      found.push(start + 1 + place);
    }
  }
  return found;
}

/** Behind a letter or long option not known to stand alone, a letter for code may be that one's value: `ruby -Ke` names a character set. */
function codeLetterMayBeValue(word: string, options: CodeOptions): boolean {
  if (word.startsWith("--")) return options.joined === "" && !word.includes("=");
  const letters = [...word.slice(1)];
  const code = letters.findIndex(letter => options.code.includes(letter) || options.valued?.includes(letter));
  return code > 0 && letters.slice(0, code).some(letter => !options.flags?.includes(letter));
}

/** Whether code names a protected or secret file. */
export function codeNamesKeptFile(code: string, folder: string, project: string): boolean {
  const evidenceFor = createPermissionPathEvidence(project);
  return filesNamedIn(code).some(word => isKept(evidenceFor, word, folder));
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
  return commands.length > MAX_STARTS || codeRead(argv, stdin).asks || commands.some((started, index) => {
    const [name = ""] = started;
    // Rules do not look behind a package runner, so what has rules or a question of its own asks there too.
    return index > 0 && (name === "git" || WRAPPER_SET.has(name) || SHELLS.includes(name)) || CONTAINER_PROGRAMS.has(name) || DESTROYS_FILES.has(name) || publishes(started);
  });
}

// Their irreversible forms reach files here only, so the isolation answers for them.
const LOSES_FILES_ONLY = new Set(["git", "truncate", "unlink", "mv", "cp", "tee", "install", "ln", "xattr", "rsync"]);

/** Acts on a server, publishes, or hands the work to an engine outside the isolation: refused where nobody can answer. */
function actsElsewhere(started: readonly string[]): boolean {
  const [name = "", ...args] = started;
  return CONTAINER_PROGRAMS.has(name) || CODE_OPTIONS.get(name) === SERVER && readsCode(args, SERVER, true).asks || changesServer(started)
    || name === "git" && gitActsElsewhere(started) || !LOSES_FILES_ONLY.has(name) && noReusableRuleReason(started) !== null
    || publishes(started) && namesUnknownProgram(started, "bash") && proveStaticArgv(started, "bash", started).kind !== "static-complete";
}

// Any other word is an alias, a program of its own or a command that sends something out.
const GIT_WORK = new Set(("add am annotate apply archive bisect blame branch cat-file check-attr check-ignore check-ref-format checkout cherry cherry-pick clean clone commit commit-tree config count-objects "
  + "describe diff diff-files diff-index diff-tree difftool fetch filter-branch for-each-ref format-patch fsck gc grep hash-object help init log ls-files ls-remote ls-tree maintenance merge merge-base merge-file "
  + "merge-tree mergetool mktree mv name-rev notes pack-refs prune pull range-diff read-tree rebase reflog remote repack replace rerere reset restore rev-list rev-parse revert rm shortlog show show-branch show-ref "
  + "sparse-checkout stash status stripspace submodule switch symbolic-ref tag update-index update-ref var verify-commit verify-tag version whatchanged worktree write-tree").split(" "));
// Settings that start no program and name no other place. Any other one given for a single command may change what runs.
const GIT_PLAIN_SETTING = /^(?:(?:user|author|committer|color|advice|status|init\.defaultbranch|(?:commit|tag)\.gpgsign|gc\.auto(?:detach)?|merge\.conflictstyle|pull\.(?:rebase|ff)|rebase\.autostash|protocol\.version|safe\.directory|log\.\w+|core\.(?:autocrlf|eol|safecrlf|quotepath|filemode|ignorecase|longpaths|precomposeunicode|abbrev))(?:[.=]|$)|(?:core\.pager=(?:cat)?|pager\.\w+=(?:cat|false)|diff\.(?:renames|renamelimit|algorithm|context|noprefix|mnemonicprefix|colormoved|indentheuristic)=\w*)$)/iu;
const GIT_SETTING_VARIABLE = /^GIT_(?:CONFIG(?!_NOSYSTEM)\w*|EXEC_PATH)$/u;

function gitActsElsewhere(argv: readonly string[]): boolean {
  const [, command, ...rest] = stripGlobalOptions(argv);
  const options = argv.slice(1, argv.length - rest.length - (command === undefined ? 0 : 1));
  if (options.some((word, at) => /^--(?:config-env|exec-path=)/u.test(word) || word === "-c" && !GIT_PLAIN_SETTING.test(options[at + 1] ?? ""))) return true;
  return command === undefined ? !options.some(word => /^(?:--version|--help|-[vh]|--exec-path)$/u.test(word)) : !GIT_WORK.has(command) && !(command === "lfs" && /^(?:pull|fetch|checkout|ls-files|status|track|env)$/u.test(rest[0] ?? ""));
}

/** What stands on a command's standard input: nothing, a text, or something Ave does not read. */
/** `parameters`: the words that the text finds as `$0`, `$1` and so on. */
type Input = { text: string; parameters?: readonly string[] } | "unread" | undefined;

function inputAfter(redirects: readonly ShellRedirect[], input: Input): Input {
  for (const { effect, data, fileDescriptor = 0 } of redirects) {
    if (effect !== "read" || fileDescriptor !== 0) continue;
    const text = data && staticShellWord(data);
    input = text === undefined ? "unread" : { text };
  }
  return input;
}

/** What a statement gives the next one in a pipe, where its words show that: `echo`, `printf` and a plain `cat`. */
function printedBy(statement: ShellStatement, input: Input): Input {
  if (statement.kind === "subshell") return printedBy(statement.body, input);
  if (statement.kind === "sequence") {
    const parts = statement.statements.map(part => printedBy(part, input));
    return parts.every(part => typeof part === "object") ? { text: parts.map(({ text }) => text).join("") } : "unread";
  }
  if (statement.kind !== "command" || statement.redirects.some(({ effect }) => effect !== "read")) return "unread";
  const [name, ...args] = statement.words.map(staticShellWord);
  if (name === undefined || !args.every((word): word is string => word !== undefined)) return "unread";
  if (name === "cat") return args.length === 0 ? inputAfter(statement.redirects, input) ?? "unread" : "unread";
  if (name === "echo") {
    const words = args[0] === "-n" ? args.slice(1) : args;
    return words[0]?.startsWith("-") || words.some(word => word.includes("\\")) ? "unread" : { text: `${words.join(" ")}\n` };
  }
  if (name !== "printf") return "unread";
  const [format = "", ...values] = args;
  const text = /^%s(?:\\n)?$/u.test(format) ? values.join("\n") : values.length === 0 && !format.includes("%") ? format.replaceAll("\\n", "\n") : undefined;
  return text === undefined || text.includes("\\") ? "unread" : { text };
}

/** The input of each part of a pipeline. */
function pipedInputs(parts: readonly ShellStatement[], input: Input): readonly Input[] {
  const inputs = [input];
  for (const part of parts.slice(0, -1)) inputs.push(printedBy(part, inputs.at(-1)));
  return inputs;
}

interface StartedCommand { argv: readonly string[]; input: Input; sets: readonly (readonly [name: string, value: string])[]; /** The parameters of a shell text that may start them. */ parameters?: true }

/** Every command that the statement shows, also in a loop, a subshell or a substitution, and the names of its functions. A word it does not show is empty. */
function commandsIn(node: unknown, input: Input, found: StartedCommand[], functions?: Set<string>): void {
  if (typeof node !== "object" || node === null) return;
  const redirects = "redirects" in node ? node.redirects as readonly ShellRedirect[] : [];
  input = inputAfter(redirects, input);
  if ("kind" in node && node.kind === "command") {
    const { words, assignments } = node as ShellCommand;
    found.push({ input, argv: words.map(word => word.parts.some(part => part.kind === "substitution" && part.process) ? "/dev/fd/63" : staticShellWord(word) ?? ""),
      sets: assignments.map(({ name, value }) => [name, staticShellWord(value) ?? ""] as const) });
  }
  if ("kind" in node && node.kind === "function") functions?.add((node as Extract<ShellStatement, { kind: "function" }>).name);
  // A form without a grammar here, such as `case`, may hold any command.
  if ("kind" in node && node.kind === "unsupported") found.push({ argv: ["bash"], input: "unread", sets: [] });
  if ("kind" in node && node.kind === "pipeline") {
    const { statements } = node as Extract<ShellStatement, { kind: "pipeline" }>;
    const inputs = pipedInputs(statements, input);
    statements.forEach((part, index) => { commandsIn(part, inputs[index], found, functions); });
    return;
  }
  for (const part of Object.values(node)) commandsIn(part, input, found, functions);
}

/** The same for a plan, whose every command is already read. */
function commandsOf(plan: WorkPlan, input: Input, found: StartedCommand[]): void {
  if (plan.kind === "command") found.push({ argv: plan.argv, input, sets: [] });
  else if ("parts" in plan) plan.parts.forEach((part, index) => { commandsOf(part, plan.kind === "pipeline" && index > 0 ? "unread" : input, found); });
  else for (const part of [plan.left, plan.right]) commandsOf(part, input, found);
}

const STANDARD_INPUT = /^(?:\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/u;
const OTHER_SHELLS = new Set(["pwsh", "powershell", "pwsh-preview", "cmd", "busybox"]);

/** The text that a shell is given to run, "unread" where Ave does not see it, "none" where nothing in the call gives it one, or undefined where it runs a script file. */
function textForShell([name = "", ...args]: readonly string[], input: Input): Input | "none" {
  const read = (word: string | undefined) => STANDARD_INPUT.test(word ?? "") ? word === "/dev/stdin" || word === "/dev/fd/0" ? input ?? "none" : "unread" : undefined;
  if (name === "eval" || name === "trap") {
    const words = args[0] === "--" ? args.slice(1) : args;
    if (name === "trap" && (words.length < 2 || words[0] === "-" || /^-[lp]/u.test(words[0] ?? ""))) return undefined;
    const text = name === "trap" ? words.slice(0, 1) : words;
    return text.includes("") ? "unread" : { text: text.join(" ") };
  }
  if (name === "source" || name === ".") return read(args[0]);
  if (!SHELLS.includes(name)) return undefined;
  if (OTHER_SHELLS.has(name)) return input !== undefined && readsCode(args, SHELL, true).asks ? "unread" : undefined;
  let code = false, stdin = false, letters = false, at = 0;
  for (; at < args.length; at += 1) {
    const word = args[at] ?? "";
    if (word === "--" || word === "-") { at += 1; break; }
    if (word.startsWith("--")) {
      // A shell takes its long options in front of the letters only; anywhere else Ave cannot place them.
      if (letters) return "unread";
      if (word === "--version" || word === "--help") return undefined;
      if (["--rcfile", "--init-file"].includes(word)) at += 1;
      else if (word === "--command") code = true;
      else if (word.startsWith("--command=")) return { text: word.slice("--command=".length) };
      continue;
    }
    if (!/^[-+]./u.test(word)) break;
    letters = true;
    if (word.startsWith("-")) { code ||= word.includes("c"); stdin ||= word.includes("s"); }
    at += [...word.slice(1)].filter(letter => letter === "o" || letter === "O").length;
  }
  if (code) return args[at] ? { text: args[at] ?? "", parameters: args.slice(at + 1) } : "unread";
  if (stdin && typeof input === "object") return { text: input.text, parameters: args.slice(at) };
  return stdin || at >= args.length ? input ?? "none" : read(args[at]);
}

/** The standard input that the commands of a shell's text find: what the shell found itself, unless that was the text. */
function inputBehind(text: Input, input: Input): Input {
  return text === input || typeof text === "object" && typeof input === "object" && text.text === input.text ? "unread" : input;
}

/** Shell text that a program other than a shell is told to run. */
function textForRunner([name = "", ...args]: readonly string[]): string | undefined {
  if (name === "git") {
    const [, command, ...rest] = stripGlobalOptions([name, ...args]) as readonly string[];
    if (command === "submodule" && rest.includes("foreach")) return rest.slice(rest.indexOf("foreach") + 1).filter(word => word !== "--recursive").join(" ");
    if (command === "bisect" && rest[0] === "run") return rest.slice(1).join(" ");
    if (command === "rebase") return rest.map((word, at) => /^(?:-x|--exec)$/u.test(word) ? rest[at + 1] ?? "" : /^(?:-x|--exec=)(.+)$/su.exec(word)?.[1] ?? "").filter(Boolean).join("\n") || undefined;
  }
  return undefined;
}

export interface CommandLineText {
  /** Every command the text starts, also behind wrappers and runners and in the shell text it hands on. */
  commands: readonly (readonly string[])[];
  /** The ones that stand in handed-on shell text; words that may only be arguments are not in it. */
  handedOn: readonly (readonly string[])[];
  /** These, and the ones that a runner or another carrier starts: `npx`, `find -exec`, `arch`, `docker exec`. */
  carried: readonly (readonly string[])[];
  /** Acts on a server, publishes, reaches an engine outside the isolation, or hands on shell text that Ave cannot read. */
  actsElsewhere: boolean;
  /** Hands shell text to another shell: `bash -c`, `eval`, `npx -c`, a shell that reads its standard input. */
  handsOnShellText: boolean;
}

/** The commands that a program starts from its own language: `sed` with `e`, `sqlite3` with `.shell`. The path reading knows the same programs. */
function languageTexts(argv: readonly string[]): string[] {
  return LANGUAGE_PROGRAMS.has(argv[0] ?? "") ? literalShellBodies(argv, "bash").map((body) => body.text) : [];
}

/** The reading by the grammar of each runner and shell. */
function readStartedCommands(program: ShellStatement | WorkPlan): CommandLineText {
  const commands: (readonly string[])[] = [], handedOn: (readonly string[])[] = [], carried: (readonly string[])[] = [];
  // `unshown`: the programs and the shell texts that the line does not show.
  let elsewhere = false, handsOn = false, unshown = 0;
  const visit = (statement: ShellStatement | WorkPlan, depth: number, standard: Input, runs: boolean): void => {
    const found: StartedCommand[] = [], functions = new Set<string>();
    if (!("source" in statement)) commandsOf(statement, standard, found);
    else commandsIn(statement, standard, found, functions);
    // A program or a text that the line does not show may be one of the parameters it has: those of a shell text, of `set --` or of a function.
    const shown = unshown;
    const addParameters = (words: readonly string[], input: Input): void => { words.forEach((_, at) => { found.push({ argv: words.slice(at), input, sets: [], parameters: true }); }); };
    const inLine = found.filter(({ argv }) => argv[0] === "set" || functions.has(argv[0] ?? ""));
    // A text that may be none is judged only where it reads as one.
    const visitText = (text: string, certain: boolean, rest: Input, run = certain): void => {
      const analysis = depth < MAX_STARTS ? analyzeShell(text) : undefined;
      if (analysis?.ok) visit(analysis.program, depth + 1, rest, runs && run);
      else if (certain) elsewhere = true;
    };
    for (const { argv, input, sets, parameters } of found) {
      const starts = startedCommands(argv, true);
      if (starts.length > MAX_STARTS || [...sets, ...argv.flatMap(word => { const [, name, value] = /^(\w+)=(.*)$/su.exec(word) ?? []; return name ? [[name, value ?? ""] as const] : []; })]
        .some(([name, value]) => GIT_SETTING_VARIABLE.test(name) && value !== "/dev/null")) elsewhere = true;
      const find = starts.findIndex(([name]) => name === "find");
      for (const [index, started] of starts.entries()) {
        const [name = "", ...args] = started;
        commands.push(started);
        if (parameters && index === 0 && /\s/u.test(argv[0] ?? "")) visitText(argv[0] ?? "", false, input, true);
        if (runs && (depth > 0 || parameters || find >= 0 && index >= find)) handedOn.push(started);
        if (runs && (depth > 0 || parameters || index > 0)) carried.push(started);
        elsewhere ||= actsElsewhere(started);
        const given = textForShell(started, input);
        const text = given === "none" ? undefined : given;
        const own = textForRunner(started), call = packageCall(started)?.text;
        if (call) {
          handsOn = true;
          visitText(call, true, input);
        } else if (call === "") elsewhere = true;
        handsOn ||= name === "eval" || SHELLS.includes(name) && (text !== undefined || OTHER_SHELLS.has(name) && readsCode(args, SHELL, true).asks)
          || textWords(name, args).length > 0;
        if (name === "" && argv.length > 0 || text === "unread") unshown += 1;
        if (text === "unread") elsewhere = true;
        else if (typeof text === "object") {
          const before = unshown;
          visitText(text.text, true, inputBehind(text, input));
          if (!parameters && unshown > before) addParameters(text.parameters ?? [], inputBehind(text, input));
        }
        else if (carriesCommand(name)) {
          const given = wrappedTexts(name, args);
          for (const text of given) visitText(text, false, input, true);
          if (given.length === 0) for (const word of args) if (/\s/u.test(word)) visitText(word, false, input, OTHER_SHELLS.has(name));
        }
        if (own !== undefined) visitText(own, true, input);
        for (const text of languageTexts(started)) visitText(text, true, undefined);
      }
      if (unshown > shown) for (const call of inLine.splice(0)) addParameters(call.argv.slice(call.argv[1] === "--" ? 2 : 1), call.input);
    }
  };
  visit(program, 0, undefined, true);
  return { commands, handedOn, carried, actsElsewhere: elsewhere, handsOnShellText: handsOn };
}

// The reading by the words alone. It guesses more, so it also finds the command behind a runner that the grammar above does not know. It changes only to find more.
function heldCarriesCommand(name: string): boolean {
  return WRAPPER_SET.has(name) || SHELLS.includes(name);
}

function heldWordsAfterOptions(argv: readonly string[], from: number, skipped?: RegExp): number[] {
  const found: number[] = [];
  for (let index = from, mayBeValue = false; index < argv.length; index += 1) {
    const word = argv[index] ?? "";
    if (word.startsWith("-")) { mayBeValue = word !== "--" && !word.includes("=") && !RUNNER_FLAGS.has(word); continue; }
    if (skipped?.test(word)) continue;
    found.push(index);
    if (!mayBeValue) break;
    mayBeValue = false;
  }
  return found;
}

function heldStartsOf(argv: readonly string[], start: number): number[] {
  const name = plainName(argv[start] ?? "");
  const after = (verbs: readonly string[]) => argv.flatMap((word, at) => at > start && verbs.includes(word) ? heldWordsAfterOptions(argv, at + 1) : []);
  // With nothing behind it, a bare name is one of the project's scripts.
  const program = (index: number, own: ReadonlySet<string>) => !SCRIPT_NAMES.has(argv[index] ?? "") && !own.has(argv[index] ?? "") && argv.slice(index + 1).some(word => !word.startsWith("-"));
  if (name === "corepack") return heldWordsAfterOptions(argv, start + 1).filter(index => !MANAGER_WORDS.has(argv[index] ?? ""));
  if (RUNS_NEXT_WORD.has(name)) return heldWordsAfterOptions(argv, start + 1);
  if (RUNS_MODULE.has(name)) {
    const module = argv.indexOf("-m", start + 1);
    // Behind a script's name, `-m` belongs to the script.
    return module > 0 && heldWordsAfterOptions(argv, start + 1).includes(module + 1) ? [module + 1] : [];
  }
  const verbs = RUNS_AFTER_VERB.get(name);
  if (verbs === undefined) return [];
  if (!RUNS_BARE_NAME.has(name)) return after(verbs);
  return [...after(verbs), ...after(["run"]).filter(index => program(index, new Set())), ...heldWordsAfterOptions(argv, start + 1).filter(index => program(index, MANAGER_WORDS))];
}

function heldWrappedStarts(argv: readonly string[], start: number): number[] {
  const name = plainName(argv[start] ?? "");
  if (name === "find") return argv.flatMap((word, at) => at > start && /^-(?:exec|ok)(?:dir)?$/u.test(word) ? [at + 1] : []);
  // `command -v git` only looks the program up.
  if (name === "command" && /^-p?[vV]/u.test(argv[start + 1] ?? "")) return [];
  return heldCarriesCommand(name) ? heldWordsAfterOptions(argv, start + 1, /^(?:[\d.]+[smhd]?$|\w+=)/u) : [];
}

function heldStartedCommands(argv: readonly string[], wrappers = false): string[][] {
  // `-mpipx` is `-m pipx`.
  const words = argv.some(word => RUNS_MODULE.has(plainName(word))) ? argv.flatMap(word => /^-m\w/u.test(word) ? ["-m", word.slice(2)] : [word]) : argv;
  const starts = new Set([0]);
  for (const start of starts) {
    if (starts.size > MAX_STARTS) break;
    for (const next of [...heldStartsOf(words, start), ...(wrappers ? heldWrappedStarts(words, start) : [])]) starts.add(next);
  }
  return [...starts].map(start => [plainName(words[start] ?? ""), ...words.slice(start + 1)]);
}

function heldCodeRead(argv: readonly string[], stdin: boolean): CodeRead & { shell: readonly string[] } {
  const at: number[] = [], shell: string[] = [];
  for (const [name = "", ...args] of heldStartedCommands(argv)) {
    const own = args.slice(0, args.includes("--") ? args.indexOf("--") : undefined);
    const call = ["npx", "pnpx", "bunx"].includes(name) ? readsCode(own, PACKAGE_CALL, false).at[0]
      : ["npm", "pnpm", "yarn", "bun"].includes(name) && own.some(word => ["exec", "x", "dlx"].includes(word))
        ? own.flatMap((word, index) => /^(?:-[a-z]*c|--call)$/u.test(word) ? [index + 1] : word.startsWith("--call=") ? [index] : [])[0] : undefined;
    if (call === undefined) continue;
    const text = args[call]?.replace(/^(?:--call=|-[a-bd-z]*c)/u, "");
    if (!text) return { asks: true, at, shell };
    at.push(argv.length - args.length + call);
    shell.push(text);
  }
  let fromStdin = false;
  for (let index = 0; index < argv.length; index += 1) {
    const options = CODE_OPTIONS.get(plainName(argv[index] ?? ""));
    if (!options || at.includes(index)) continue;
    const read = readsCode(argv.slice(index + 1), options, stdin);
    if (read.asks) return { ...read, shell };
    at.push(...read.at.map(word => index + 1 + word));
    fromStdin ||= read.stdin === true;
  }
  return { asks: false, at, shell, stdin: fromStdin };
}

type HeldInput = { text: string } | "unread" | undefined;

function heldInputAfter(redirects: readonly ShellRedirect[], input: HeldInput): HeldInput {
  for (const { effect, data, fileDescriptor = 0 } of redirects) {
    if (effect !== "read" || fileDescriptor !== 0) continue;
    const text = data && staticShellWord(data);
    input = text === undefined ? "unread" : { text };
  }
  return input;
}

function heldPrintedBy(statement: ShellStatement, input: HeldInput): HeldInput {
  if (statement.kind === "subshell") return heldPrintedBy(statement.body, input);
  if (statement.kind === "sequence") {
    const parts = statement.statements.map(part => heldPrintedBy(part, input));
    return parts.every(part => typeof part === "object") ? { text: parts.map(({ text }) => text).join("") } : "unread";
  }
  if (statement.kind !== "command" || statement.redirects.some(({ effect }) => effect !== "read")) return "unread";
  const [name, ...args] = statement.words.map(staticShellWord);
  if (name === undefined || !args.every((word): word is string => word !== undefined)) return "unread";
  if (name === "cat") return args.length === 0 ? heldInputAfter(statement.redirects, input) ?? "unread" : "unread";
  if (name === "echo") {
    const words = args[0] === "-n" ? args.slice(1) : args;
    return words[0]?.startsWith("-") || words.some(word => word.includes("\\")) ? "unread" : { text: `${words.join(" ")}\n` };
  }
  if (name !== "printf") return "unread";
  const [format = "", ...values] = args;
  const text = /^%s(?:\\n)?$/u.test(format) ? values.join("\n") : values.length === 0 && !format.includes("%") ? format.replaceAll("\\n", "\n") : undefined;
  return text === undefined || text.includes("\\") ? "unread" : { text };
}

function heldPipedInputs(parts: readonly ShellStatement[], input: HeldInput): readonly HeldInput[] {
  const inputs = [input];
  for (const part of parts.slice(0, -1)) inputs.push(heldPrintedBy(part, inputs.at(-1)));
  return inputs;
}

interface HeldStartedCommand { argv: readonly string[]; input: HeldInput; sets: readonly (readonly [name: string, value: string])[] }

function heldCommandsIn(node: unknown, input: HeldInput, found: HeldStartedCommand[]): void {
  if (typeof node !== "object" || node === null) return;
  const redirects = "redirects" in node ? node.redirects as readonly ShellRedirect[] : [];
  input = heldInputAfter(redirects, input);
  if ("kind" in node && node.kind === "command") {
    const { words, assignments } = node as ShellCommand;
    found.push({ input, argv: words.map(word => word.parts.some(part => part.kind === "substitution" && part.process) ? "/dev/fd/63" : staticShellWord(word) ?? ""),
      sets: assignments.map(({ name, value }) => [name, staticShellWord(value) ?? ""] as const) });
  }
  // A form without a grammar here, such as `case`, may hold any command.
  if ("kind" in node && node.kind === "unsupported") found.push({ argv: ["bash"], input: "unread", sets: [] });
  if ("kind" in node && node.kind === "pipeline") {
    const { statements } = node as Extract<ShellStatement, { kind: "pipeline" }>;
    const inputs = heldPipedInputs(statements, input);
    statements.forEach((part, index) => { heldCommandsIn(part, inputs[index], found); });
    return;
  }
  for (const part of Object.values(node)) heldCommandsIn(part, input, found);
}

function heldCommandsOf(plan: WorkPlan, input: HeldInput, found: HeldStartedCommand[]): void {
  if (plan.kind === "command") found.push({ argv: plan.argv, input, sets: [] });
  else if ("parts" in plan) plan.parts.forEach((part, index) => { heldCommandsOf(part, plan.kind === "pipeline" && index > 0 ? "unread" : input, found); });
  else for (const part of [plan.left, plan.right]) heldCommandsOf(part, input, found);
}

function heldTextForShell([name = "", ...args]: readonly string[], input: HeldInput): HeldInput | "none" {
  const read = (word: string | undefined) => STANDARD_INPUT.test(word ?? "") ? word === "/dev/stdin" || word === "/dev/fd/0" ? input ?? "none" : "unread" : undefined;
  if (name === "eval" || name === "trap") {
    const words = args[0] === "--" ? args.slice(1) : args;
    if (name === "trap" && (words.length < 2 || words[0] === "-" || /^-[lp]/u.test(words[0] ?? ""))) return undefined;
    const text = name === "trap" ? words.slice(0, 1) : words;
    return text.includes("") ? "unread" : { text: text.join(" ") };
  }
  if (name === "source" || name === ".") return read(args[0]);
  if (!SHELLS.includes(name)) return undefined;
  if (OTHER_SHELLS.has(name)) return input !== undefined && readsCode(args, SHELL, true).asks ? "unread" : undefined;
  let code = false, stdin = false, letters = false, at = 0;
  for (; at < args.length; at += 1) {
    const word = args[at] ?? "";
    if (word === "--" || word === "-") { at += 1; break; }
    if (word.startsWith("--")) {
      // A shell takes its long options in front of the letters only; anywhere else Ave cannot place them.
      if (letters) return "unread";
      if (word === "--version" || word === "--help") return undefined;
      if (["--rcfile", "--init-file"].includes(word)) at += 1;
      else if (word === "--command") code = true;
      else if (word.startsWith("--command=")) return { text: word.slice("--command=".length) };
      continue;
    }
    if (!/^[-+]./u.test(word)) break;
    letters = true;
    if (word.startsWith("-")) { code ||= word.includes("c"); stdin ||= word.includes("s"); }
    at += [...word.slice(1)].filter(letter => letter === "o" || letter === "O").length;
  }
  if (code) return args[at] ? { text: args[at] ?? "" } : "unread";
  return stdin || at >= args.length ? input ?? "none" : read(args[at]);
}

function heldInputBehind(text: HeldInput, input: HeldInput): HeldInput {
  return text === input ? "unread" : input;
}

interface HeldCommandLineText {
  /** Every command the text starts, also behind wrappers and runners and in the shell text it hands on. */
  commands: readonly (readonly string[])[];
  /** The ones that stand in handed-on shell text; words that may only be arguments are not in it. */
  handedOn: readonly (readonly string[])[];
  /** Acts on a server, publishes, reaches an engine outside the isolation, or hands on shell text that Ave cannot read. */
  actsElsewhere: boolean;
  /** Hands shell text to another shell: `bash -c`, `eval`, `npx -c`, a shell that reads its standard input. */
  handsOnShellText: boolean;
}

function heldReadCommandLineText(program: ShellStatement | WorkPlan): HeldCommandLineText {
  const commands: (readonly string[])[] = [], handedOn: (readonly string[])[] = [];
  let elsewhere = false, handsOn = false;
  const visit = (statement: ShellStatement | WorkPlan, depth: number, standard: HeldInput, runs: boolean): void => {
    const found: HeldStartedCommand[] = [];
    if (!("source" in statement)) heldCommandsOf(statement, standard, found);
    else heldCommandsIn(statement, standard, found);
    // A text that may be none is judged only where it reads as one.
    const visitText = (text: string, certain: boolean, rest: HeldInput, run = certain): void => {
      const analysis = depth < MAX_STARTS ? analyzeShell(text) : undefined;
      if (analysis?.ok) visit(analysis.program, depth + 1, rest, runs && run);
      else if (certain) elsewhere = true;
    };
    for (const { argv, input, sets } of found) {
      const starts = heldStartedCommands(argv, true);
      const packageText = heldCodeRead(argv, false).shell;
      if (starts.length > MAX_STARTS || [...sets, ...argv.flatMap(word => { const [, name, value] = /^(\w+)=(.*)$/su.exec(word) ?? []; return name ? [[name, value ?? ""] as const] : []; })]
        .some(([name, value]) => GIT_SETTING_VARIABLE.test(name) && value !== "/dev/null")) elsewhere = true;
      handsOn ||= packageText.length > 0;
      for (const text of packageText) visitText(text, true, input);
      for (const started of starts) {
        const [name = "", ...args] = started;
        commands.push(started);
        if (runs && (depth > 0 || argv[0] === "find" && started !== argv)) handedOn.push(started);
        elsewhere ||= actsElsewhere(started);
        const given = heldTextForShell(started, input);
        const text = given === "none" ? undefined : given;
        const own = textForRunner(started);
        handsOn ||= name === "eval" || SHELLS.includes(name) && (text !== undefined || OTHER_SHELLS.has(name) && readsCode(args, SHELL, true).asks)
          || TEXT_WRAPPERS.has(name) && args.some(word => word === "" || /\s/u.test(word));
        if (text === "unread") elsewhere = true;
        else if (typeof text === "object") visitText(text.text, true, heldInputBehind(text, input));
        else if (heldCarriesCommand(name)) {
          const given = heldWrappedTexts(name, args);
          for (const text of given) visitText(text, false, input, true);
          if (given.length === 0) for (const word of args) if (/\s/u.test(word)) visitText(word, false, input);
        }
        if (own !== undefined) visitText(own, true, input);
      }
    }
  };
  visit(program, 0, undefined, true);
  return { commands, handedOn, actsElsewhere: elsewhere, handsOnShellText: handsOn };
}

function heldWrappedTexts(name: string, args: readonly string[]): string[] {
  if (name === "env") {
    const at = args.findIndex(word => /^(?:-[A-Za-z]*S|--split-string(?:=|$))/u.test(word));
    if (at < 0) return [];
    const own = (args[at] ?? "").replace(/^(?:-[A-Za-z]*?S|--split-string=?)/u, "");
    return [[...own ? [own] : [], ...args.slice(at + 1)].join(" ")];
  }
  return TEXT_WRAPPERS.has(name) ? args.filter(word => /\s/u.test(word)).map(word => word.replace(/^(?:--(?:session-)?command=|-[A-Za-z]*?c(?=\S))/u, "")) : [];
}

const DATA_RUNNERS = new Set(["flock", "runuser", "timeout", "nice", "nohup", "stdbuf", "setsid", "time", "caffeinate"]);
const FILE_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh"]);

/** For a whole line that is one command of fixed words, whether it keeps them as data: a message for `git commit`, a pattern for a search,
 * printed text, or the words of a script file. Every other line, also one that only looks harmless, is read in both ways below. */
function keepsItsWords(program: ShellStatement | WorkPlan): boolean {
  let node = "source" in program ? program : undefined;
  while (node?.kind === "sequence" && node.statements.length === 1) node = node.statements[0];
  if (node?.kind !== "command" || node.assignments.length > 0 || node.redirects.length > 0) return false;
  const argv = node.words.flatMap((word) => staticShellWord(word) ?? []), spaced = (word: string) => /\s/u.test(word);
  if (argv.length !== node.words.length) return false;
  let start = 0;
  while (DATA_RUNNERS.has(plainName(argv[start] ?? ""))) {
    const { index, code, ordinaryAsk, candidateRange } = wrapperCommand(argv, 1, start);
    const own = argv.slice(start, index);
    // `runuser` without `-u` gives the words to a shell.
    if (index >= argv.length || code || ordinaryAsk || candidateRange || own.some(spaced) || plainName(own[0] ?? "") === "runuser" && !own.includes("-u")) return false;
    start = index;
  }
  const name = plainName(argv[start] ?? ""), args = argv.slice(start + 1);
  if (name === "echo" || name === "printf") return true;
  if (SEARCHES_TEXT.has(name)) {
    const first = args.findIndex((word) => !/^-[EFPivwxclLnshHoqRr]+$/u.test(word)), pattern = args[first] === "-e" ? first + 1 : first;
    return first >= 0 && (pattern > first || !args[first]?.startsWith("-")) && args.every((word, at) => at === pattern || !spaced(word) && !word.startsWith("--"));
  }
  if (name === "git") return args[0] === "commit" && args.every((word, at) => /^(?:-[aqsnv]*[mF]|--message|--file)$/u.test(args[at - 1] ?? "") || /^--(?:message|file)=/u.test(word)
    || !spaced(word) && (!word.startsWith("-") || /^(?:-[aqsnv]*[mF]?|--message|--file|--amend|--no-edit|--signoff|--allow-empty|--all|--quiet)$/u.test(word)));
  if (!FILE_SHELLS.has(name)) return false;
  const file = args.find((word) => !/^-[euvx]+$/u.test(word)) ?? "";
  return /^[\w.~/][\w.~/-]*$/u.test(file) && /[./]/u.test(file) && !/^\/(?:dev|proc)\//u.test(file) && !carriesCommand(plainName(file));
}

/** What a command shows of the work it starts, for a run where nobody can answer: Bash text, or the plan of a PowerShell text that Ave reads completely.
 * Two readings together, so that whatever either of them finds is judged. Neither replaces the other. */
export function readCommandLineText(program: ShellStatement | WorkPlan): CommandLineText {
  const read = readStartedCommands(program);
  if (keepsItsWords(program)) return read;
  const held = heldReadCommandLineText(program);
  return { commands: [...read.commands, ...held.commands], handedOn: [...read.handedOn, ...held.handedOn], carried: [...read.carried, ...held.handedOn],
    actsElsewhere: read.actsElsewhere || held.actsElsewhere, handsOnShellText: read.handsOnShellText || held.handsOnShellText };
}

/** Print names or their own words, never what a file holds. */
const PRINTS_NAMES = new Set(["ls", "pwd", "cd", "echo", "printf", "true", "false", ":", "find", "basename", "dirname", "stat"]);
/** Read the files they name or a pipe, and no folder. */
const READS_FILES = new Set(["cat", "head", "tail", "wc", "nl", "cut", "sort", "uniq", "tr", "sed"]);
const SEARCHES_TEXT = new Set(["grep", "egrep", "fgrep", "rg"]);

/**
 * Whether every command surely reads nothing but the files it names: what is not certain is not. A search counts where each place it
 * searches is a file of `paths`, or a pipe; with a folder, or with nothing named, it may read files that nobody saw.
 */
export function readsOnlyNamedFiles(command: string, paths: readonly { canonical: string; runtimePath?: string }[]): boolean {
  const isFile = (word: string): boolean => {
    const named = paths.map((path) => path.runtimePath ?? path.canonical).filter((path) => basename(path) === basename(word));
    return word !== "" && named.length > 0 && named.every((path) => { try { return statSync(path).isFile(); } catch { return false; } });
  };
  const analysis = analyzeShell(command);
  return analysis.ok && readCommandLineText(analysis.program).commands.every(([name = "", ...args]) => {
    if (PRINTS_NAMES.has(name) || READS_FILES.has(name)) return true;
    if (name === "git") return args.length > 0 && ["status", "ls-files", "rev-parse"].includes(args[0] ?? "");
    if (!SEARCHES_TEXT.has(name)) return false;
    // Only letters that take no value: after any other option the pattern and the files cannot be told apart.
    const options = args.filter((word) => word.startsWith("-")), [, ...places] = args.filter((word) => !word.startsWith("-"));
    if (!options.every((word) => (name === "rg" ? /^-[FHchilnoqsvwx]+$/u : /^-[EFHchilnoqrRsvwx]+$/u).test(word))) return false;
    return places.length > 0 ? places.every(isFile) : name !== "rg" && !options.some((word) => /r/iu.test(word));
  });
}

const GIT_WITH_SERVER_OR_SETTINGS = new Set(["clone", "config", "fetch", "ls-remote", "pull", "push", "remote", "submodule"]);

/** The git commands of the text neither speak to a server nor change the repository's settings. */
export function isLocalGit(program: ShellStatement | WorkPlan): boolean {
  return readCommandLineText(program).commands.every(argv => argv[0] !== "git" || !GIT_WITH_SERVER_OR_SETTINGS.has(stripGlobalOptions(argv)[1] ?? ""));
}

// They take a command as one text.
const TEXT_WRAPPERS = new Set(["su", "script", "sg", "runuser", "parallel", "flock", "watch"]);

/** The words that the wrapper gives a shell as text: as its options say or, where they do not settle it, every word that may be one. An empty word is one that Ave cannot read. */
function textWords(name: string, args: readonly string[]): string[] {
  const words = [name, ...args], mayBeText = (word: string) => word === "" || /\s/u.test(word);
  const found = hasWrapperGrammar(name) ? wrapperCommand(words, 1) : undefined;
  if (found?.code !== undefined) return [words.slice(found.code.range.from, found.code.range.to).join(" ")];
  // `watch` joins all its words to one text, `script` those behind `--`, and `su` gives a shell the words behind the user.
  const joins = name === "watch" || name === "script" && args.includes("--") || name === "su" || name === "runuser" && !args.some(word => /^(?:-[a-z]*u|--user)/u.test(word));
  const settled = found !== undefined && found.candidateRange === undefined && !joins && !mayBeText(words[found.index] ?? "");
  return !settled && TEXT_WRAPPERS.has(name) ? args.filter(mayBeText) : [];
}

/** The texts that the wrapper itself splits and runs: `flock f -c 'text'`, `env -S 'text' word`. */
function wrappedTexts(name: string, args: readonly string[]): string[] {
  if (name === "ssh") return [remoteText(args)].filter(Boolean);
  if (name === "env") {
    const at = args.findIndex(word => /^(?:-[A-Za-z]*S|--split-string(?:=|$))/u.test(word));
    if (at < 0) return [];
    const own = (args[at] ?? "").replace(/^(?:-[A-Za-z]*?S|--split-string=?)/u, "");
    return [[...own ? [own] : [], ...args.slice(at + 1)].join(" ")];
  }
  return textWords(name, args).filter(Boolean).map(word => word.replace(/^(?:--(?:session-)?command=|-[A-Za-z]*?c(?=\S))/u, ""));
}

/** Deletes or overwrites files, or discards work, as the command itself says. */
export function discardsFiles(argv: readonly string[]): boolean {
  return ["rm", "rmdir", "unlink"].includes(argv[0] ?? "") || isDestructiveShellArgv(argv) || noReusableRuleReason(argv) !== null && !isPlainTransfer(argv, "bash");
}

type WorkDialect = "bash" | "powershell";
interface WorkCommand {
  kind: "command";
  argv: readonly string[];
  /** Ave has no grammar for the program, so each argument may name a path. */
  unknown: boolean;
  /** The arguments of an unknown program without the code among them, and that code: text, as in a script file, but for the files it names. */
  operands?: readonly string[];
  code?: readonly string[];
  /** The commands in the shell text of a package runner (`npx -c`). */
  shell?: readonly WorkPlan[];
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
  return plainName(argv[0] ?? "") !== "git" && namesProgram(argv, dialect);
}

/** The first word can only be a program, no command of the shell, and the program gets the words as they are written. */
function namesProgram(argv: readonly string[], dialect: WorkDialect): boolean {
  const [head = "", ...args] = argv;
  const name = plainName(head);
  if (!/^[\w.@]/u.test(head) && !isAbsolute(head) || SHELL_BUILTINS.has(name) || WRAPPER_SET.has(name) || SHELLS.includes(name)) return false;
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
  targets: readonly string[] = [], assignments: readonly (readonly [name: string, value: string])[] = [], reads = false, input: readonly string[] = [],
  standard: Input = stdin ? "unread" : undefined,
): WorkCommand | undefined {
  if (assignments.some(([name, value]) => STARTUP_VARIABLE.test(name) || ENVIRONMENT_SELECTORS.test(name) || selectsExecutionTarget(`${name}=${value}`))) return undefined;
  const command: WorkCommand = { kind: "command", argv, unknown: false, targets, values: assignments.map(([, value]) => value) };
  if (argv.length === 0) return command;
  if (SHELLS.includes(plainName(argv[0] ?? ""))) return planShellCommand(argv, command, standard);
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
  if (proof.kind !== "unproven" || !proof.unregisteredProgram || !namesUnknownProgram(argv, dialect) || unknownProgramAsks(argv, stdin)) return undefined;
  const read = codeRead(argv, stdin);
  const shell = read.shell.map(planShellText);
  if (!shell.every((plan): plan is WorkPlan => plan !== undefined)) return undefined;
  return { ...command, unknown: true, shell, operands: argv.filter((_word, index) => index > 0 && !read.at.includes(index)),
    code: [...argv.filter((_word, index) => shell.length === 0 && read.at.includes(index)), ...(read.stdin ? input : [])] };
}

/**
 * A PowerShell command of literal words that `planWorkCommand` leaves out because of what the program does: a program with a grammar of its own,
 * a form with a question of its own. `readCommandLineText` answers for that, as for the commands of a Bash text. Another shell, an alias, `Remove-Item`
 * and a cmdlet that Ave does not read completely stay out.
 */
export function planShownCommand(argv: readonly string[], raw: readonly string[]): WorkCommand | undefined {
  const planned = planWorkCommand(argv, raw, "powershell", false);
  if (planned) return planned;
  const [head = ""] = argv;
  const command: WorkCommand = { kind: "command", argv, unknown: false, targets: [], values: [] };
  if (!/[\\/]/u.test(head) && canonicalPowerShellName(head) !== head.toLowerCase() || !namesProgram(argv, "powershell")) return undefined;
  const read = codeRead(argv, false);
  const shell = read.shell.map(planShellText);
  if (!shell.every((plan): plan is WorkPlan => plan !== undefined)) return undefined;
  return { ...command, unknown: true, shell, operands: argv.filter((_word, index) => index > 0 && !read.at.includes(index)),
    code: argv.filter((_word, index) => shell.length === 0 && read.at.includes(index)) };
}

// Ave reads Bash text, which these run alike.
const SCRIPT_SHELLS = new Set(["sh", "bash", "dash"]);

/** A script run through a shell counts like the script itself, and shell text like the commands in it (owner answer 2027-01-01). */
function planShellCommand(argv: readonly string[], command: WorkCommand, input: Input): WorkCommand | undefined {
  const [head = "", ...args] = argv;
  const name = plainName(head);
  if (!SCRIPT_SHELLS.has(name)) return undefined;
  const text = textForShell([name, ...args], input);
  if (text === undefined) return { ...command, unknown: true };
  // Neither a script nor a text that Ave can read: the card stays.
  if (text === "unread" || text === "none") return undefined;
  const analysis = analyzeShell(text.text);
  const plan = analysis.ok ? planBashWork(analysis.program, inputBehind(text, input)) : undefined;
  const place = text === input ? -1 : args.indexOf(text.text);
  return plan && { ...command, unknown: true, shell: [plan], operands: args.filter((_word, index) => index !== place) };
}

/** A command that has a path grammar was judged only where it stands in the call itself, so inside a text it asks. */
function planShellText(text: string): WorkPlan | undefined {
  const analysis = analyzeShell(text);
  const plan = analysis.ok ? planBashWork(analysis.program) : undefined;
  return plan && every(plan, ({ unknown, prints, enters, argv }) => unknown || prints === true || enters !== undefined || argv.length === 0) ? plan : undefined;
}

function planBashCommand(command: ShellCommand, before: Input): WorkCommand | undefined {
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
  const targets: string[] = [], input: string[] = typeof before === "object" ? [before.text] : [];
  let stdin = before !== undefined;
  for (const { effect, target, data, descriptor } of command.redirects) {
    if (effect === "read") stdin = true;
    const text = data && staticShellWord(data);
    if (data && text === undefined) return undefined;
    if (text) input.push(text);
    if (!target || descriptor) continue;
    const file = staticShellWord(target);
    if (file === undefined) return undefined;
    targets.push(file);
  }
  // A read this shell runs without a card alone (`tail -20`), though its options have no grammar here.
  const reads = isReadOnlyShellLeaf(commandLeaf(command), { ignoreRedirects: true });
  return planWorkCommand(argv, command.words.map(word => word.source.raw), "bash", stdin, targets, assignments, reads, input, inputAfter(command.redirects, before));
}

/** Undefined when any part asks by itself or was not read. Subshells, loops and functions are not planned. */
export function planBashWork(statement: ShellStatement, input?: Input): WorkPlan | undefined {
  switch (statement.kind) {
    case "command": return planBashCommand(statement, input);
    case "sequence": case "pipeline": {
      const inputs = statement.kind === "pipeline" ? pipedInputs(statement.statements, input) : [];
      const parts = statement.statements.map((part, index) => planBashWork(part, statement.kind === "pipeline" ? inputs[index] : input));
      return parts.every((part): part is WorkPlan => part !== undefined) ? { kind: statement.kind, parts } : undefined;
    }
    case "and": case "or": {
      const left = planBashWork(statement.left, input), right = left && planBashWork(statement.right, input);
      return left && right ? { kind: statement.kind, left, right } : undefined;
    }
    case "background": {
      // Like a pipeline of one: a `cd` in it changes no folder for what follows.
      const body = planBashWork(statement.body, input);
      return body && { kind: "pipeline", parts: [body] };
    }
    default: return undefined;
  }
}

/** Every command of the plan passes `test`. */
function every(plan: WorkPlan, test: (command: WorkCommand) => boolean): boolean {
  if (plan.kind === "command") return test(plan) && (plan.shell ?? []).every(text => every(text, test));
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

function isKept(evidenceFor: ReturnType<typeof createPermissionPathEvidence>, word: string, folder: string): boolean {
  const path = isAbsolute(word) ? word : `${folder}/${word}`;
  const { secret, protectedControl } = evidenceFor({ lexical: path, canonical: path, effect: "read" });
  return secret !== null || !!protectedControl || protectedControlEntryFor(path) !== undefined;
}

/** A word of handed-on shell text names a secret or protected file; the command's own path reading does not look into every such text. */
export function namesKeptFile(commands: readonly (readonly string[])[], folder: string | undefined): boolean {
  if (commands.length === 0) return false;
  if (folder === undefined) return true;
  const evidenceFor = createPermissionPathEvidence(folder);
  return commands.some(argv => argv.slice(1).some(word => possiblePaths(word).flatMap(expandShellTildePaths).some(path => isKept(evidenceFor, path, folder))));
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
  // Inside handed-on text no other reading judged the paths, so each end of a group of option letters may start one.
  const joined = (word: string): string[] => /^-[^-]/u.test(word) ? [...word.slice(2)].map((_letter, at) => word.slice(at + 2)) : [];
  const command = ({ argv, unknown, operands = argv.slice(1), code = [], shell = [], enters, prints, targets, values }: WorkCommand, folders: readonly string[], text: boolean): After | undefined => {
    const [head = ""] = argv;
    // The command's own path reading judged a known command from one folder; judge it again where there may be another.
    const own = unknown ? [...(/[\\/]/u.test(head) ? [head] : []), ...operands] : prints || enters !== undefined || folders.length === 1 && !text ? [] : operands;
    const words = text ? [...own, ...own.flatMap(joined)] : own;
    const stays = folders.every(folder => [...words, ...values].every(word => possiblePaths(word).every(path => locate(path, folder) !== undefined))
      && targets.every(target => target === "/dev/null" || locate(target, folder, "write") !== undefined));
    if (!stays || code.some(text => filesNamedIn(text).some(word => folders.some(folder => isKept(evidenceFor, word, folder))))) return undefined;
    if (!shell.every(part => visit(part, folders, true) !== undefined)) return undefined;
    if (enters === undefined) return { done: folders, any: folders };
    const entered = folders.map(folder => locate(enters, folder));
    if (!entered.every((folder): folder is string => folder !== undefined)) return undefined;
    return { done: [...new Set(entered)], any: union(folders, entered) };
  };
  const visit = (node: WorkPlan, folders: readonly string[], text = false): After | undefined => {
    if (node.kind === "command") return command(node, folders, text);
    if (node.kind === "pipeline") return node.parts.every(part => visit(part, folders, text) !== undefined) ? { done: folders, any: folders } : undefined;
    if (node.kind === "sequence") {
      let after: After = { done: folders, any: folders };
      for (const part of node.parts) {
        const next = visit(part, after.any, text);
        if (next === undefined || next.any.length > 8) return undefined;
        after = next;
      }
      return after;
    }
    const left = visit(node.left, folders, text);
    const right = left && visit(node.right, node.kind === "and" ? left.done : left.any, text);
    return left && right && { done: node.kind === "and" ? right.done : union(left.done, right.done), any: union(left.any, right.any) };
  };
  return contains(start) && visit(plan, [start]) !== undefined;
}
