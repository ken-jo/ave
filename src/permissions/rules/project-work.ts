import { programName, SHELLS } from "./shell-prefix-values.js";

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

/** Whether these arguments hold code, name code elsewhere on the network, or leave the code to standard input. */
function readsCode(words: readonly string[], options: CodeOptions, stdin: boolean): boolean {
  let mayBeValue = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "-") return options.code !== "";
    if (word === "--") return stdin && index + 1 === words.length;
    if (!word.startsWith("-")) {
      if (word === "eval" || URL_WORD.test(word)) return true;
      if (mayBeValue || word === "run") { mayBeValue = false; continue; }
      return false;
    }
    mayBeValue = false;
    if (word.startsWith("--")) {
      const [name = ""] = word.slice(2).split("=", 1);
      if (options.long?.includes(name.toLowerCase())) return true;
      mayBeValue = !word.includes("=");
      continue;
    }
    for (let at = 1; at < word.length; at += 1) {
      const letter = word[at]!;
      if (options.code.includes(letter)) return true;
      if (options.names?.includes(letter)) return false;
      if (options.valued?.includes(letter)) { if (at + 1 === word.length) index += 1; break; }
      if (!options.flags?.includes(letter)) mayBeValue = true;
    }
  }
  return stdin && options.code !== "";
}

/** Code Ave cannot read: given in the arguments, or taken from standard input, by the program or by one it is told to start. */
function runsUnreadCode(argv: readonly string[], stdin: boolean): boolean {
  const [head = "", ...args] = argv;
  const name = programName(head);
  const own = args.slice(0, args.includes("--") ? args.indexOf("--") : undefined);
  if (["npx", "pnpx", "bunx"].includes(name) && readsCode(own, PACKAGE_CALL, false)) return true;
  if (["npm", "pnpm", "yarn", "bun"].includes(name) && own.some(word => ["exec", "x", "dlx"].includes(word)) &&
      own.some(word => /^(?:-[a-z]*c|--call(?:=|$))/u.test(word))) return true;
  if (stdin && args.some((word, index) => /^(?:-f|--(?:make)?file=)-$/u.test(word) || word === "-" && /^(?:-f|--(?:make)?file)$/u.test(args[index - 1] ?? ""))) return true;
  return argv.some((word, index) => {
    const options = CODE_OPTIONS.get(programName(word));
    return options !== undefined && readsCode(argv.slice(index + 1), options, stdin);
  });
}

/** Sends a package out under the owner's name; the person answers for each one. */
function publishes(argv: readonly string[]): boolean {
  const [head = "", ...args] = argv;
  const name = programName(head);
  return args.includes("publish") || name === "npm" && args.some(word => word.length > 2 && "publish".startsWith(word))
    || name === "twine" && args.includes("upload") || ["gem", "nuget", "dotnet"].includes(name) && args.includes("push");
}

// They hand the work to an engine outside this shell's isolation.
const CONTAINER_PROGRAMS = new Set(["docker", "docker-compose", "podman", "nerdctl"]);

/** An unknown program that still asks: isolation does not answer for what it does, or Ave cannot tell what code it runs. */
export function unknownProgramAsks(argv: readonly string[], stdin: boolean): boolean {
  return CONTAINER_PROGRAMS.has(programName(argv[0] ?? "")) || publishes(argv) || runsUnreadCode(argv, stdin);
}
