import { isAbsolute } from "node:path";
import { SHELL_BUILTINS } from "../../shared/shell-command-names.js";
import { analyzeShell, staticShellWord, type ShellCommand, type ShellRedirect, type ShellStatement } from "../../shared/shell-analysis.js";
import { proveStaticArgv } from "./shell-argument-grammar.js";
import { stripGlobalOptions } from "./shell-prefix-policy.js";
import { changesServer, noReusableRuleReason, programName, SHELLS, WRAPPER_SET } from "./shell-prefix-values.js";

/**
 * The floor of `readCommandLineText`: the reading of started commands by the words alone. It guesses more than the reading by the
 * grammar of each runner, so it still finds the command behind a runner that the grammar does not know.
 *
 * It stands alone on purpose. It shares no helper with the reading in `project-work.ts`, so a change there cannot let go of a
 * command that is found here. Only `readCommandLineText` may call it. Do not extend it: new forms belong to the other reading.
 * It may go once that reading alone refuses everything that this one refuses, over all the line sets that compare the two.
 */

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

/** A chain with more starts than this is not read to its end, and asks. */
const MAX_STARTS = 8;

function carriesCommand(name: string): boolean {
  return WRAPPER_SET.has(name) || SHELLS.includes(name);
}

/** Where the word after `from` may be: behind the options. The word after an unknown option may be its value, so both count. */
function wordsAfterOptions(argv: readonly string[], from: number, skipped?: RegExp): number[] {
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

/** The place of the command behind a wrapper such as `timeout` or `env`, or behind `find -exec`. */
function wrappedStarts(argv: readonly string[], start: number): number[] {
  const name = plainName(argv[start] ?? "");
  if (name === "find") return argv.flatMap((word, at) => at > start && /^-(?:exec|ok)(?:dir)?$/u.test(word) ? [at + 1] : []);
  // `command -v git` only looks the program up.
  if (name === "command" && /^-p?[vV]/u.test(argv[start + 1] ?? "")) return [];
  return carriesCommand(name) ? wordsAfterOptions(argv, start + 1, /^(?:[\d.]+[smhd]?$|\w+=)/u) : [];
}

/** The command and, behind each runner in it, the command that it starts, every one under its plain name. With `wrappers`, also the command behind a wrapper. */
function startedCommands(argv: readonly string[], wrappers = false): string[][] {
  // `-mpipx` is `-m pipx`.
  const words = argv.some(word => RUNS_MODULE.has(plainName(word))) ? argv.flatMap(word => /^-m\w/u.test(word) ? ["-m", word.slice(2)] : [word]) : argv;
  const starts = new Set([0]);
  for (const start of starts) {
    if (starts.size > MAX_STARTS) break;
    for (const next of [...startsOf(words, start), ...(wrappers ? wrappedStarts(words, start) : [])]) starts.add(next);
  }
  return [...starts].map(start => [plainName(words[start] ?? ""), ...words.slice(start + 1)]);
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

/** Shell text or code from the network, for the program or for one it is told to start; the words that hold other code; and the shell text of a package runner. */
function codeRead(argv: readonly string[], stdin: boolean): CodeRead & { shell: readonly string[] } {
  const at: number[] = [], shell: string[] = [];
  for (const [name = "", ...args] of startedCommands(argv)) {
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

/** Sends a package out under the owner's name; the person answers for each one. */
function publishes(argv: readonly string[]): boolean {
  const [head = "", ...args] = argv;
  const name = plainName(head);
  return args.includes("publish") || name === "npm" && args.some(word => word.length > 2 && "publish".startsWith(word))
    || args.includes("upload") && argv.some(word => plainName(word) === "twine") || ["gem", "nuget", "dotnet"].includes(name) && args.includes("push");
}

// They hand the work to an engine outside this shell's isolation.
const CONTAINER_PROGRAMS = new Set(["docker", "docker-compose", "podman", "nerdctl"]);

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
type Input = { text: string } | "unread" | undefined;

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

interface StartedCommand { argv: readonly string[]; input: Input; sets: readonly (readonly [name: string, value: string])[] }

/** Every command that the statement shows, also in a loop, a subshell or a substitution. A word it does not show is empty. */
function commandsIn(node: unknown, input: Input, found: StartedCommand[]): void {
  if (typeof node !== "object" || node === null) return;
  const redirects = "redirects" in node ? node.redirects as readonly ShellRedirect[] : [];
  input = inputAfter(redirects, input);
  if ("kind" in node && node.kind === "command") {
    const { words, assignments } = node as ShellCommand;
    found.push({ input, argv: words.map(word => word.parts.some(part => part.kind === "substitution" && part.process) ? "/dev/fd/63" : staticShellWord(word) ?? ""),
      sets: assignments.map(({ name, value }) => [name, staticShellWord(value) ?? ""] as const) });
  }
  // A form without a grammar here, such as `case`, may hold any command.
  if ("kind" in node && node.kind === "unsupported") found.push({ argv: ["bash"], input: "unread", sets: [] });
  if ("kind" in node && node.kind === "pipeline") {
    const { statements } = node as Extract<ShellStatement, { kind: "pipeline" }>;
    const inputs = pipedInputs(statements, input);
    statements.forEach((part, index) => { commandsIn(part, inputs[index], found); });
    return;
  }
  for (const part of Object.values(node)) commandsIn(part, input, found);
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
  if (code) return args[at] ? { text: args[at] ?? "" } : "unread";
  return stdin || at >= args.length ? input ?? "none" : read(args[at]);
}

/** The standard input that the commands of a shell's text find: what the shell found itself, unless that was the text. */
function inputBehind(text: Input, input: Input): Input {
  return text === input ? "unread" : input;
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

interface CommandLineText {
  /** Every command the text starts, also behind wrappers and runners and in the shell text it hands on. */
  commands: readonly (readonly string[])[];
  /** The ones that stand in handed-on shell text; words that may only be arguments are not in it. */
  handedOn: readonly (readonly string[])[];
  /** Acts on a server, publishes, reaches an engine outside the isolation, or hands on shell text that Ave cannot read. */
  actsElsewhere: boolean;
  /** Hands shell text to another shell: `bash -c`, `eval`, `npx -c`, a shell that reads its standard input. */
  handsOnShellText: boolean;
}

/** What a command shows of the work it starts, for a run where nobody can answer: Bash text, or the plan of a PowerShell text that Ave reads completely. */
export function readCommandLineFloor(program: ShellStatement | WorkPlan): CommandLineText {
  const commands: (readonly string[])[] = [], handedOn: (readonly string[])[] = [];
  let elsewhere = false, handsOn = false;
  const visit = (statement: ShellStatement | WorkPlan, depth: number, standard: Input, runs: boolean): void => {
    const found: StartedCommand[] = [];
    if (!("source" in statement)) commandsOf(statement, standard, found);
    else commandsIn(statement, standard, found);
    // A text that may be none is judged only where it reads as one.
    const visitText = (text: string, certain: boolean, rest: Input, run = certain): void => {
      const analysis = depth < MAX_STARTS ? analyzeShell(text) : undefined;
      if (analysis?.ok) visit(analysis.program, depth + 1, rest, runs && run);
      else if (certain) elsewhere = true;
    };
    for (const { argv, input, sets } of found) {
      const starts = startedCommands(argv, true);
      const packageText = codeRead(argv, false).shell;
      if (starts.length > MAX_STARTS || [...sets, ...argv.flatMap(word => { const [, name, value] = /^(\w+)=(.*)$/su.exec(word) ?? []; return name ? [[name, value ?? ""] as const] : []; })]
        .some(([name, value]) => GIT_SETTING_VARIABLE.test(name) && value !== "/dev/null")) elsewhere = true;
      handsOn ||= packageText.length > 0;
      for (const text of packageText) visitText(text, true, input);
      for (const started of starts) {
        const [name = "", ...args] = started;
        commands.push(started);
        if (runs && (depth > 0 || argv[0] === "find" && started !== argv)) handedOn.push(started);
        elsewhere ||= actsElsewhere(started);
        const given = textForShell(started, input);
        const text = given === "none" ? undefined : given;
        const own = textForRunner(started);
        handsOn ||= name === "eval" || SHELLS.includes(name) && (text !== undefined || OTHER_SHELLS.has(name) && readsCode(args, SHELL, true).asks)
          || TEXT_WRAPPERS.has(name) && args.some(word => word === "" || /\s/u.test(word));
        if (text === "unread") elsewhere = true;
        else if (typeof text === "object") visitText(text.text, true, inputBehind(text, input));
        else if (carriesCommand(name)) {
          const given = wrappedTexts(name, args);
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

// They take a command as one text.
const TEXT_WRAPPERS = new Set(["su", "script", "sg", "runuser", "parallel", "flock", "watch"]);

/** The texts that the wrapper itself splits and runs: `flock f -c 'text'`, `env -S 'text' word`. */
function wrappedTexts(name: string, args: readonly string[]): string[] {
  if (name === "env") {
    const at = args.findIndex(word => /^(?:-[A-Za-z]*S|--split-string(?:=|$))/u.test(word));
    if (at < 0) return [];
    const own = (args[at] ?? "").replace(/^(?:-[A-Za-z]*?S|--split-string=?)/u, "");
    return [[...own ? [own] : [], ...args.slice(at + 1)].join(" ")];
  }
  return TEXT_WRAPPERS.has(name) ? args.filter(word => /\s/u.test(word)).map(word => word.replace(/^(?:--(?:session-)?command=|-[A-Za-z]*?c(?=\S))/u, "")) : [];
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
type WorkPlan = WorkCommand
  | { kind: "sequence"; parts: readonly WorkPlan[] }
  | { kind: "pipeline"; parts: readonly WorkPlan[] }
  | { kind: "and" | "or"; left: WorkPlan; right: WorkPlan };

// Keywords, and the built-in functions and aliases of Windows PowerShell 5.1 that have no policy: the shell's own commands, no programs.
const POWERSHELL_OWN_NAMES = new Set(("begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for function if in param process return switch throw trap try until using while workflow "
  + "cd.. help more oss pause prompt tabexpansion tabexpansion2 "
  + "asnp cfs clear clhy clp cls cnsn compare cpp cvpa dbp diff dnsn ebp exsn gal gbp gcm gcs gdr ghy gjb gl gm gmo gps gsn gsnp gsv gu gwmi h history ihy ipmo ipsn ise iwmi kill man mount mp "
  + "ndr nmo npssc ogv oh ps pwd r rbp rcjb rcsn rdr rjb rmo rnp rp rsn rsnp rujb rvpa rwmi sasv sbp shcm sleep spjb spps spsv sujb swmi trcm wjb").split(" "));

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
